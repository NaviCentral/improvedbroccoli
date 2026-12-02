/**
 * How the core wires the perps side in (step 5e-2, decision 46): the shared error alarm, `init`'s margin group, the margin order client with its
 * own writer, the perps reads and the perps side (a real run only), the margin feed's events, main's `margin-group-saved` and `margin-group-known`,
 * the keys, and the side's stop; and the side on the data channel (step 5e-3): the channel's `perpsSide`, and the side's alerts to the attached
 * page. Every part is a stand-in here: `perps/side.ts`, `perps/reads.ts` and `kalshi/orders-margin.ts` have their own tests,
 * and no test reaches Kalshi. The account keys and the perps writer are the real ones (neither does I/O).
 */
import { generateKeyPairSync } from 'node:crypto';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCore, type CoreDeps } from './core-control';
import type { DataChannel, DataChannelOptions } from './data-channel';
import type { ClockOffset } from './kalshi/clock-offset';
import type { MarginOrderClientOptions } from './kalshi/orders-margin';
import type { PriorityWriter } from './kalshi/priority-writer';
import type { LiveWiring } from './live-wiring';
import type { PerpsSide, PerpsSideOptions } from './perps/side';
import { PERPS_WRITE_TOKENS_PER_SECOND } from './rest-wiring';
import { attachPort, coreDeps, FakeControl, initMessage, ledgerStub, standInLive, standInParts, standInStorage, until, type FakePort } from './test-support/core-control-harness';
import { useTempDir } from './test-support/temp-dir';

// The live module is a stand-in (see `start`): the real one must never run here.
vi.mock('./live-wiring', () => ({ startLive: () => { throw new Error('the real startLive must not run in these tests'); } }));

// The data channel is the real one, recorded as the core builds it (with the options it was given): the seam that reads its `perpsSide` getter
// where no request can (the channel is closed in the shutdown's synchronous step), and that makes one channel's `perpsAlert` throw.
const channels = vi.hoisted(() => [] as Array<{ channel: DataChannel; opts: DataChannelOptions }>);
vi.mock('./data-channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./data-channel')>();
  class RecordedChannel extends actual.DataChannel {
    constructor(opts: DataChannelOptions) {
      super(opts);
      channels.push({ channel: this, opts });
    }
  }
  return { ...actual, DataChannel: RecordedChannel };
});

/** What the perps side's stand-in was given and asked, in order. */
interface FakeSide {
  builds: PerpsSideOptions[];
  /** The sides it built. */
  sides: PerpsSide[];
  /** The side's own calls, as `'name'`, with the argument each was given. */
  calls: Array<{ call: string; arg?: unknown }>;
  stops: number;
  /** Makes the builder throw (with an ID in its message), or `onFill` throw. */
  throwOnBuild: boolean;
  throwOnFill: boolean;
  create: NonNullable<CoreDeps['createPerpsSide']>;
}

function makeFakeSide(order: string[]): FakeSide {
  const f: FakeSide = {
    builds: [],
    sides: [],
    calls: [],
    stops: 0,
    throwOnBuild: false,
    throwOnFill: false,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no side for group GROUP-SECRET-9');
      f.builds.push(o);
      const call = (name: string, arg?: unknown): void => void f.calls.push(arg === undefined ? { call: name } : { call: name, arg });
      const side: PerpsSide = {
        place: async () => ({ kind: 'refused', reason: 'failed' }) as never,
        close: async () => ({ kind: 'stopped' }) as never,
        positionsIn: async (ticker) => {
          call('positionsIn', ticker);
          return [{ position: 3, subaccountType: 'isolated' }] as never;
        },
        onFill: (fill) => {
          call('onFill', fill);
          if (f.throwOnFill) throw new Error('fill failed for GROUP-SECRET-9');
        },
        onOrderUpdate: (update) => call('onOrderUpdate', update),
        onGroupUpdate: (update) => call('onGroupUpdate', update),
        onFeedState: (live) => call('onFeedState', live),
        onSaved: (id) => call('onSaved', id),
        onHeldKnown: (id) => call('onHeldKnown', id),
        onKeysChanged: () => call('onKeysChanged'),
        stop: () => {
          order.push('side stop');
          f.stops += 1;
        },
      };
      f.sides.push(side);
      return side;
    },
  };
  return f;
}

/** The margin feed's stand-in: the options it was built with, whether it says live, its stops and its resumes. */
interface FakeFeed {
  options: Record<string, any> | undefined;
  live: boolean;
  stops: number;
  resumes: number;
  /** Makes `resume` throw (with an ID in its message). */
  throwOnResume: boolean;
  create: NonNullable<CoreDeps['createMarginFeed']>;
}

function makeFakeFeed(order: string[]): FakeFeed {
  const f: FakeFeed = {
    options: undefined,
    live: false,
    stops: 0,
    resumes: 0,
    throwOnResume: false,
    create: ((o: Record<string, any>) => {
      f.options = o;
      return {
        setKey: () => undefined,
        isLive: () => f.live,
        resume: () => {
          order.push('feed resume');
          f.resumes += 1;
          if (f.throwOnResume) throw new Error('resume failed for GROUP-SECRET-9');
        },
        stop: () => {
          order.push('feed stop');
          f.stops += 1;
        },
      };
    }) as never,
  };
  return f;
}

const MARGIN_ORDERS = { sentinel: 'the margin order client' };
const PERPS_READS = { sentinel: 'the perps reads' };
const PERPS_REST_CLIENT = { get: () => new Promise(() => undefined) }; // the perps' list read never answers: no test reads Kalshi
const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0001';
const TRADING_ID = 'a1b2c3d4-0000-4000-8000-tradingkeyid-002';
const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const READ = { keyId: READ_ID, pem: pem() };
const TRADING = { keyId: TRADING_ID, pem: pem() };

const tmp = useTempDir('improvedbroccoli-core-perps-');
let control: FakeControl;
let logs: string[];
let order: string[];
let fakeSide: FakeSide;
let fakeFeed: FakeFeed;
let orderClients: MarginOrderClientOptions[];
let readsBuilt: Array<Record<string, unknown>>;
let gatewayBuilds: Array<Record<string, unknown>>;
/** The options each call of the perps REST client's builder was given. */
let perpsRests: Array<Record<string, unknown>>;
let liveResumes: number;
let throwOnFeedListen: boolean;
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;

beforeEach(() => {
  channels.length = 0;
  control = new FakeControl();
  logs = [];
  order = [];
  fakeSide = makeFakeSide(order);
  fakeFeed = makeFakeFeed(order);
  orderClients = [];
  readsBuilt = [];
  gatewayBuilds = [];
  perpsRests = [];
  liveResumes = 0;
  throwOnFeedListen = false;
  exit = vi.fn<(code: number) => void>();
});
// Registered after the temp folder's, so it runs first: the core's files are flushed before the folder goes.
afterEach(async () => {
  const before = control.count('shutdown-complete');
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > before, 'the shutdown');
});

/** The harness's inert live module, except that it records its resumes and can throw when the core listens for the feed's state. */
const liveStandIn = (): LiveWiring =>
  ({
    ...standInLive(),
    hub: {
      subscribe: () => () => undefined,
      onFeedState: () => {
        if (throwOnFeedListen) throw new Error('listen failed');
        return () => undefined;
      },
    },
    resume: () => {
      order.push('live resume');
      liveResumes += 1;
    },
  }) as unknown as LiveWiring;

function start(over: Partial<CoreDeps> = {}): void {
  // The harness's inert stand-ins, with this file's recording fakes over them.
  startCore(
    coreDeps(
      { control, exit, logs },
      {
        startLive: liveStandIn,
        // The storage, the ledger, the tracker, the reconciler and the keepers are stand-ins, so the event gateway's stand-in is built (it shares the alarm).
        ...standInStorage(),
        startLedger: ledgerStub,
        startCatalog: () => ({
          services: () => ({ store: { catalogCategories: async () => [] }, candles: {} }) as never,
          marketReads: () => ({}) as never,
          status: { subscribe: () => () => undefined },
          storageReady: () => undefined,
          stopSync: () => undefined,
          stop: async () => undefined,
        }),
        createPerpsRest: (o) => {
          perpsRests.push(o as never);
          return { client: PERPS_REST_CLIENT as never, limiter: {} as never };
        },
        createMarginFeed: fakeFeed.create,
        createMarginOrderClient: (o) => {
          orderClients.push(o);
          return MARGIN_ORDERS as never;
        },
        createPerpsReads: (o) => {
          readsBuilt.push(o as never);
          return PERPS_READS as never;
        },
        createPerpsSide: fakeSide.create,
        // The harness's inert gateway, which records what it was built with (its alarm and the core's Kalshi clock).
        createGateway: (o) => {
          gatewayBuilds.push(o as never);
          return standInParts().createGateway!(o);
        },
        ...over,
      },
    ),
  );
}

const init = (over: Record<string, unknown> = {}) => control.deliver(initMessage(tmp.dir, over));
const diagnostics = (): string[] => control.posted.flatMap((m) => (m.type === 'diagnostic' ? [m.detail] : []));
const side = (): PerpsSideOptions => fakeSide.builds[0]!;
const calls = (name: string): unknown[] => fakeSide.calls.filter((c) => c.call === name).map((c) => c.arg);
/** No line, to main's terminal or the core's log, carries an ID or a raw value. */
const noIdInLines = (): void => {
  const all = JSON.stringify([logs, diagnostics()]);
  expect(all).not.toContain('SECRET');
  expect(all).not.toContain(READ_ID);
  expect(all).not.toContain(TRADING_ID);
};
const writerOf = (): PriorityWriter => orderClients[0]!.writer;
/** The core's one Kalshi clock: the one the event gateway's stand-in was given. */
const kalshiClockOf = (): ClockOffset => gatewayBuilds[0]!.clock as ClockOffset;
/** Puts Kalshi's clock an hour ahead of the PC's, as one answer's `Date` header would. */
const hourAhead = (clock: ClockOffset): void => {
  const pc = Date.now();
  clock.observe(new Date(pc + 3_600_000).toUTCString(), pc, pc);
};
/** Whether the writer still takes a write: a stopped one rejects at once with 'the writer is stopped'. */
const writerTakes = async (w: PriorityWriter): Promise<boolean> =>
  w.run('order', 1, async () => 'ran').then(
    () => true,
    (e: Error) => (e.message === 'the writer is stopped' ? false : Promise.reject(e)),
  );

describe('the perps side: building it', () => {
  it('builds the margin order client, the perps reads and the side once, in a real run, right after the margin feed', () => {
    start();
    init();
    expect(exit).not.toHaveBeenCalled();
    expect(orderClients).toHaveLength(1);
    expect(readsBuilt).toHaveLength(1);
    expect(fakeSide.builds).toHaveLength(1);
    expect(fakeFeed.options).toBeDefined();
    init(); // a second init is ignored
    expect(fakeSide.builds).toHaveLength(1);
    expect(orderClients).toHaveLength(1);
    noIdInLines();
  });

  it("gives the side the run's environment, a real run, the margin order client, the perps reads, and init's margin group as received", () => {
    start();
    init({ marginGroup: 'GROUP-SECRET-1' });
    const o = side();
    expect(o.environment).toBe('production');
    expect(o.synthetic).toBe(false);
    expect(o.orders).toBe(MARGIN_ORDERS);
    expect(o.reads).toBe(PERPS_READS);
    expect(o.heldGroup).toBe('GROUP-SECRET-1');
    expect(o.heldUnknown).toBeUndefined();
    expect(o.stopping.isStopping()).toBe(false);
    noIdInLines();
  });

  it("gives the side init's unknown margin group, as received, with no group", () => {
    start();
    init({ marginGroupUnknown: true });
    expect(side().heldGroup).toBeUndefined();
    expect(side().heldUnknown).toBe(true);
  });

  it('gives the side the same error alarm the event gateway got', () => {
    start();
    init();
    expect(gatewayBuilds).toHaveLength(1);
    const alarm = gatewayBuilds[0]!.alarm;
    expect(alarm).toBeDefined();
    expect(side().alarm).toBe(alarm);
    expect(side().alarm.on()).toBe(false);
  });

  it('gives the side feedLive, which reads the margin feed at each call', () => {
    start();
    init();
    expect(side().feedLive()).toBe(false);
    fakeFeed.live = true;
    expect(side().feedLive()).toBe(true);
    fakeFeed.live = false;
    expect(side().feedLive()).toBe(false);
  });

  it('gives the side ordersKeyAllows, true only with a trading key that may place orders, and a trading lock that is set until main says otherwise', () => {
    start();
    init();
    expect(side().ordersKeyAllows()).toBe(false);
    expect(side().tradingLocked()).toBe(true);
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    expect(side().ordersKeyAllows()).toBe(true);
    control.deliver({ type: 'keys', read: READ, trading: TRADING, cancelsOnly: true });
    expect(side().ordersKeyAllows()).toBe(false);
    // The lock is read at each call: main's unlock lifts it, and its lock sets it again.
    control.deliver({ type: 'trading-lock', locked: false });
    expect(side().tradingLocked()).toBe(false);
    control.deliver({ type: 'trading-lock', locked: true });
    expect(side().tradingLocked()).toBe(true);
    noIdInLines();
  });

  it("sends the side's report to main as margin-group, with replaces only when given", () => {
    start();
    init();
    side().report('GROUP-SECRET-2');
    side().report('GROUP-SECRET-3', 'GROUP-SECRET-2');
    expect(control.posted.filter((m) => m.type === 'margin-group')).toEqual([
      { type: 'margin-group', id: 'GROUP-SECRET-2' },
      { type: 'margin-group', id: 'GROUP-SECRET-3', replaces: 'GROUP-SECRET-2' },
    ]);
    noIdInLines();
  });

  it("gives the side's alerts and lines to main's terminal as fixed lines", () => {
    start();
    init();
    side().alert('not-isolated');
    side().alert('close-not-filling');
    side().alert('surprise' as never);
    side().log('perps side: a fixed line');
    expect(diagnostics().filter((d) => d.startsWith('perps:'))).toEqual([
      'perps: alert: a position is not isolated',
      'perps: alert: a close is not filling',
      'perps: alert',
      'perps: perps side: a fixed line',
    ]);
  });

  it('builds no side, no margin order client and no perps reads in a simulated run', async () => {
    let perpRests = 0;
    start({ createPerpsRest: () => ((perpRests += 1), { client: PERPS_REST_CLIENT as never, limiter: {} as never }) });
    init({ synthetic: true });
    await until(() => perpRests === 1, 'the perp reads, built on the simulated Kalshi');
    await new Promise((r) => setTimeout(r, 20));
    expect(fakeSide.builds).toEqual([]);
    expect(orderClients).toEqual([]);
    expect(readsBuilt).toEqual([]);
    expect(fakeFeed.options).toBeUndefined();
    control.deliver({ type: 'margin-group-saved', id: 'GROUP-SECRET-1' });
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    expect(diagnostics().filter((d) => d.startsWith('perps:'))).toEqual([]);
  });

  it('builds nothing of the side after a refused init', () => {
    start();
    init({ environment: 'demo' });
    expect(exit).toHaveBeenCalledWith(1);
    expect(fakeSide.builds).toEqual([]);
    expect(orderClients).toEqual([]);
  });
});

describe('the margin order client and the perps reads', () => {
  it('builds the margin order client for production, not simulated, at Kalshi\'s production address, with its own writer at the perps write budget', async () => {
    start();
    init();
    const o = orderClients[0]!;
    expect(o.environment).toBe('production');
    expect(o.synthetic).toBe(false);
    expect(o.baseUrl).toBe(KALSHI_BASE_URLS.production);
    expect(typeof o.fetch).toBe('function');
    expect(PERPS_WRITE_TOKENS_PER_SECOND).toBe(200);
    expect(o.writer.capacity()).toBe(PERPS_WRITE_TOKENS_PER_SECOND);
    expect(await writerTakes(o.writer)).toBe(true);
  });

  it("signs the margin order client's requests with the core's Kalshi clock, asked at each request, not the PC's", () => {
    start();
    init();
    const o = orderClients[0]!;
    const clock = kalshiClockOf();
    expect(clock).toBeDefined();
    hourAhead(clock);
    const now = o.now!();
    expect(Math.abs(now - clock.signNow())).toBeLessThan(50);
    expect(now - Date.now()).toBeGreaterThan(3_000_000); // Kalshi's time, an hour on, not the PC's
    const signNow = vi.spyOn(clock, 'signNow').mockReturnValue(1_234_567);
    expect(o.now!()).toBe(1_234_567);
    expect(signNow).toHaveBeenCalledTimes(1);
    signNow.mockRestore();
  });

  it("signs the perps REST client's account reads with the same clock in a real run, asked at each read, not the PC's", () => {
    start();
    init();
    expect(perpsRests).toHaveLength(1);
    const signNowGiven = perpsRests[0]!.signNow as () => number;
    expect(typeof signNowGiven).toBe('function');
    const clock = kalshiClockOf();
    hourAhead(clock);
    expect(Math.abs(signNowGiven() - clock.signNow())).toBeLessThan(50);
    expect(signNowGiven() - Date.now()).toBeGreaterThan(3_000_000);
    const signNow = vi.spyOn(clock, 'signNow').mockReturnValue(7_654_321);
    expect(signNowGiven()).toBe(7_654_321);
    signNow.mockRestore();
  });

  it('gives the perps REST client no signing clock in a simulated run', async () => {
    start();
    init({ synthetic: true });
    await until(() => perpsRests.length === 1, 'the perp reads, built on the simulated Kalshi');
    expect(perpsRests[0]!.synthetic).toBe(true);
    expect('signNow' in perpsRests[0]!).toBe(false);
  });

  it('gives the margin order client the keys held at each call, and lets it place only with a trading key that is not for cancels only', () => {
    start();
    init();
    const o = orderClients[0]!;
    expect(o.tradingKey()).toBeUndefined();
    expect(o.readKey()).toBeUndefined();
    expect(o.ordersAllowed!()).toBe(false);
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    expect(o.tradingKey()?.keyId).toBe(TRADING_ID);
    expect(o.readKey()?.keyId).toBe(READ_ID);
    expect(o.ordersAllowed!()).toBe(true);
    control.deliver({ type: 'keys', read: READ, trading: TRADING, cancelsOnly: true });
    expect(o.tradingKey()?.keyId).toBe(TRADING_ID); // a key for cancels only still cancels
    expect(o.ordersAllowed!()).toBe(false);
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(o.tradingKey()).toBeUndefined();
    expect(o.readKey()).toBeUndefined();
    noIdInLines();
  });

  it("prefixes the margin order client's lines for main's terminal", () => {
    start();
    init();
    orderClients[0]!.log('perps order create: refused locally (no-trading-key)');
    expect(diagnostics()).toContain('perps orders: perps order create: refused locally (no-trading-key)');
  });

  it('gives the perps reads the margin order client, and the read key held at each read', () => {
    start();
    init();
    const r = readsBuilt[0]! as { orders: unknown; market: unknown; account: unknown; auth: () => { keyId: string } | undefined };
    expect(r.orders).toBe(MARGIN_ORDERS);
    expect(r.market).toBeDefined();
    expect(r.account).toBeDefined();
    expect(r.auth()).toBeUndefined();
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    expect(r.auth()?.keyId).toBe(READ_ID);
  });
});

describe("the margin feed's events", () => {
  it('hands the side each fill, order update and group update, as received, and each state as live or not', () => {
    start();
    init();
    const feed = fakeFeed.options!;
    const fill = { ticker: 'KXSECRETPERP', count: 1 };
    const update = { order_id: 'ORDER-SECRET-1' };
    const group = { order_group_id: 'GROUP-SECRET-1' };
    feed.onFill(fill, 'SECRET raw');
    feed.onOrder(update);
    feed.onGroup(group);
    fakeFeed.live = true;
    feed.onState('live', 'connected, the account channels are subscribed');
    fakeFeed.live = false;
    feed.onState('reconnecting', 'the connection dropped');
    expect(fakeSide.calls).toEqual([
      { call: 'onFill', arg: fill },
      { call: 'onOrderUpdate', arg: update },
      { call: 'onGroupUpdate', arg: group },
      { call: 'onFeedState', arg: true },
      { call: 'onFeedState', arg: false },
    ]);
    expect(calls('onFill')[0]).toBe(fill);
    expect(logs).toContain('perps feed: a fill');
    expect(logs).toContain('perps feed: an order update');
    expect(logs).toContain('perps feed: an order group update');
    noIdInLines();
  });

  it('says one fixed line when the side throws on an event, and goes on with the next', () => {
    start();
    init();
    fakeSide.throwOnFill = true;
    fakeFeed.options!.onFill({ ticker: 'KXSECRETPERP' });
    fakeFeed.options!.onOrder({ order_id: 'ORDER-SECRET-1' });
    expect(diagnostics().filter((d) => d.startsWith('perps:'))).toEqual(['perps: a fill could not be handed on']);
    expect(calls('onOrderUpdate')).toHaveLength(1);
    noIdInLines();
  });

  it('hands the side nothing once it is stopped', async () => {
    start();
    init();
    const feed = fakeFeed.options!;
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
    feed.onFill({ ticker: 'KXSECRETPERP' });
    feed.onState('live', 'connected');
    expect(fakeSide.calls).toEqual([]);
  });
});

describe("main's margin-group-saved and margin-group-known", () => {
  it('hands the side a saved group', () => {
    start();
    init();
    control.deliver({ type: 'margin-group-saved', id: 'GROUP-SECRET-1' });
    expect(calls('onSaved')).toEqual(['GROUP-SECRET-1']);
    noIdInLines();
  });

  it('ignores a saved group that came before init', () => {
    start();
    control.deliver({ type: 'margin-group-saved', id: 'GROUP-SECRET-1' });
    init();
    expect(calls('onSaved')).toEqual([]);
  });

  it('ignores a saved group and a known group after a refused init, and says nothing of them', () => {
    start();
    init({ environment: 'demo', marginGroupUnknown: true });
    expect(exit).toHaveBeenCalledWith(1);
    control.deliver({ type: 'margin-group-saved', id: 'GROUP-SECRET-1' });
    control.deliver({ type: 'margin-group-known', id: 'GROUP-SECRET-1' });
    expect(fakeSide.builds).toEqual([]);
    expect(fakeSide.calls).toEqual([]);
    expect(diagnostics().filter((d) => d.startsWith('perps:'))).toEqual([]);
    noIdInLines();
  });

  it('hands the side the known group after an init that said it was unknown, each one as it comes', () => {
    start();
    init({ marginGroupUnknown: true });
    control.deliver({ type: 'margin-group-known', id: 'GROUP-SECRET-1' });
    control.deliver({ type: 'margin-group-known' }); // none held
    expect(calls('onHeldKnown')).toEqual(['GROUP-SECRET-1', undefined]);
    expect(fakeSide.calls.filter((c) => c.call === 'onHeldKnown')).toHaveLength(2);
    noIdInLines();
  });

  it('ignores a known group when init did not say the group was unknown', () => {
    start();
    init({ marginGroup: 'GROUP-SECRET-1' });
    control.deliver({ type: 'margin-group-known', id: 'GROUP-SECRET-2' });
    expect(fakeSide.calls.filter((c) => c.call === 'onHeldKnown')).toEqual([]);
  });

  it('ignores a known group before init', () => {
    start();
    control.deliver({ type: 'margin-group-known', id: 'GROUP-SECRET-2' });
    init({ marginGroupUnknown: true });
    expect(side().heldUnknown).toBe(true);
    expect(side().heldGroup).toBeUndefined();
    expect(fakeSide.calls.filter((c) => c.call === 'onHeldKnown')).toEqual([]);
  });

  it('ignores both once the shutdown has begun', async () => {
    start();
    init({ marginGroupUnknown: true });
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'margin-group-saved', id: 'GROUP-SECRET-1' });
    control.deliver({ type: 'margin-group-known', id: 'GROUP-SECRET-1' });
    await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
    expect(fakeSide.calls).toEqual([]);
  });
});

describe('the keys', () => {
  it('tells the side at each keys message after a good init', () => {
    start();
    init();
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeSide.calls.filter((c) => c.call === 'onKeysChanged')).toHaveLength(2);
    noIdInLines();
  });

  it('does not tell the side of keys before init', () => {
    start();
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    init();
    expect(fakeSide.calls.filter((c) => c.call === 'onKeysChanged')).toEqual([]);
  });
});

describe("main's resume (the machine woke)", () => {
  it('reconnects the margin feed after the live feeds, at each resume after a good init', () => {
    start();
    init();
    control.deliver({ type: 'resume' });
    expect(order).toEqual(['live resume', 'feed resume']);
    control.deliver({ type: 'resume' });
    expect([liveResumes, fakeFeed.resumes]).toEqual([2, 2]);
  });

  it('resumes neither before init, and neither once the shutdown has begun', async () => {
    start();
    control.deliver({ type: 'resume' });
    init();
    expect([liveResumes, fakeFeed.resumes]).toEqual([0, 0]);
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'resume' });
    await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
    expect([liveResumes, fakeFeed.resumes]).toEqual([0, 0]);
  });

  it('says one fixed line when the margin feed throws, and the next resume still reaches both', () => {
    start();
    init();
    fakeFeed.throwOnResume = true;
    control.deliver({ type: 'resume' });
    expect(logs).toContain('perps feed: it could not resume');
    fakeFeed.throwOnResume = false;
    control.deliver({ type: 'resume' });
    expect([liveResumes, fakeFeed.resumes]).toEqual([2, 2]);
    noIdInLines();
  });

  it('has no margin feed to resume in a simulated run, and the live feeds still resume', async () => {
    start();
    init({ synthetic: true });
    await until(() => perpsRests.length === 1, 'the perp reads, built on the simulated Kalshi');
    control.deliver({ type: 'resume' });
    expect([liveResumes, fakeFeed.resumes]).toEqual([1, 0]);
  });
});

describe('stopping the side', () => {
  it('stops it once at the shutdown, before the margin feed, and stops the perps writer', async () => {
    start();
    init();
    const writer = writerOf();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
    expect(fakeSide.stops).toBe(1);
    expect(order).toEqual(['side stop', 'feed stop']);
    expect(await writerTakes(writer)).toBe(false);
    noIdInLines();
  });

  it('stops it at once, and once, when init fails after the side was built, with the perps writer', async () => {
    start();
    attachPort(control); // its channel is built again at init, with the hub, and that throws
    throwOnFeedListen = true;
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(fakeSide.builds).toHaveLength(1);
    expect(fakeSide.stops).toBe(1); // at once, not left to a shutdown that may never come
    expect(await writerTakes(writerOf())).toBe(false);
    control.deliver({ type: 'margin-group-saved', id: 'GROUP-SECRET-1' });
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    fakeFeed.options!.onFill({ ticker: 'KXSECRETPERP' });
    expect(fakeSide.calls).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
    expect(fakeSide.stops).toBe(1);
    expect(diagnostics()).toEqual(['init failed: the saved files could not be set up']);
    noIdInLines();
  });
});

describe('a side that cannot be built', () => {
  it('leaves no side, says one fixed line, stops the writer made for it, and the rest of the core goes on', async () => {
    fakeSide.throwOnBuild = true;
    start();
    init({ marginGroupUnknown: true });
    expect(exit).not.toHaveBeenCalled();
    expect(logs).toContain('init: production');
    expect(diagnostics().filter((d) => d.startsWith('perps:'))).toEqual(['perps: the perps side could not be set up']);
    expect(fakeSide.builds).toEqual([]);
    expect(gatewayBuilds).toHaveLength(1); // the event gateway is built as before
    expect(await writerTakes(writerOf())).toBe(false);
    // Nothing reaches a side, and nothing says more.
    fakeFeed.options!.onFill({ ticker: 'KXSECRETPERP' });
    fakeFeed.options!.onState('live', 'connected');
    control.deliver({ type: 'margin-group-saved', id: 'GROUP-SECRET-1' });
    control.deliver({ type: 'margin-group-known', id: 'GROUP-SECRET-1' });
    control.deliver({ type: 'keys', read: READ, trading: TRADING });
    expect(diagnostics().filter((d) => d.startsWith('perps:'))).toEqual(['perps: the perps side could not be set up']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
    expect(diagnostics().filter((d) => d.startsWith('perps:'))).toEqual(['perps: the perps side could not be set up']);
    noIdInLines();
  });
});

describe('the side on the data channel (step 5e-3)', () => {
  const BTC = 'KXBTCPERP';
  /** The options of the channel the core built last (the one attached now). */
  const lastOpts = (): DataChannelOptions => channels.at(-1)!.opts;
  /** The page's positions read, answered through the channel's `perpsSide`. */
  const askPositions = async (port: FakePort, id: number): Promise<unknown> => {
    port.send({ type: 'ticket-perps-position', id, ticker: BTC });
    return port.reply(id);
  };
  const unavailable = (id: number) => ({ type: 'ticket-perps-position-result', id, positions: null, error: 'unavailable' });
  const alertsOn = (port: FakePort): unknown[] => port.posted.filter((m) => m.type === 'perps-alert');
  const alertLines = (): string[] => diagnostics().filter((d) => d.startsWith('perps: alert'));

  it('gives the channel the running side through perpsSide, read at each request: none before init, the side after', async () => {
    start();
    const port = attachPort(control);
    expect(lastOpts().perpsSide).toBeUndefined();
    expect(await askPositions(port, 1)).toEqual(unavailable(1));
    init(); // the channel is built again on the same port, with the hub
    expect(lastOpts().perpsSide).toBe(fakeSide.sides[0]);
    expect(await askPositions(port, 2)).toEqual({ type: 'ticket-perps-position-result', id: 2, positions: [{ position: 3, subaccountType: 'isolated' }], error: null });
    expect(calls('positionsIn')).toEqual([BTC]);
  });

  it('gives none once the side is stopped (an init that failed after it was built), to a channel attached after', async () => {
    start();
    attachPort(control); // its channel is built again at init, with the hub, and that throws
    throwOnFeedListen = true;
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(fakeSide.stops).toBe(1);
    throwOnFeedListen = false;
    const port = attachPort(control);
    expect(lastOpts().perpsSide).toBeUndefined();
    expect(await askPositions(port, 1)).toEqual(unavailable(1));
    expect(calls('positionsIn')).toEqual([]);
  });

  it('gives none from the shutdown on', async () => {
    start();
    init();
    attachPort(control);
    const opts = lastOpts();
    expect(opts.perpsSide).toBe(fakeSide.sides[0]);
    control.deliver({ type: 'shutdown' });
    expect(opts.perpsSide).toBeUndefined();
    await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
    expect(opts.perpsSide).toBeUndefined();
  });

  it('gives none in a simulated run, where the side is never built', async () => {
    let perpRests = 0;
    start({ createPerpsRest: () => ((perpRests += 1), { client: PERPS_REST_CLIENT as never, limiter: {} as never }) });
    const port = attachPort(control);
    init({ synthetic: true });
    await until(() => perpRests === 1, 'the perp reads, built on the simulated Kalshi');
    expect(fakeSide.builds).toEqual([]);
    expect(lastOpts().perpsSide).toBeUndefined();
    expect(await askPositions(port, 1)).toEqual(unavailable(1));
  });

  it("sends the side's alert to the page attached now with its word, and keeps its line to main", () => {
    start();
    const before = attachPort(control); // attached before init: its channel is built again at init, on the same port
    init();
    side().alert('not-isolated');
    expect(alertsOn(before)).toEqual([{ type: 'perps-alert', what: 'not-isolated' }]);
    const port = attachPort(control); // the page reloaded: only the new port hears
    side().alert('close-not-filling');
    expect(alertsOn(before)).toHaveLength(1);
    expect(alertsOn(port)).toEqual([{ type: 'perps-alert', what: 'close-not-filling' }]);
    expect(alertLines()).toEqual(['perps: alert: a position is not isolated', 'perps: alert: a close is not filling']);
  });

  it('sends only the line with no channel attached, before a port and after it closed', () => {
    start();
    init();
    expect(() => side().alert('not-isolated')).not.toThrow();
    const port = attachPort(control);
    port.closed();
    expect(() => side().alert('close-not-filling')).not.toThrow();
    expect(alertsOn(port)).toEqual([]);
    expect(alertLines()).toEqual(['perps: alert: a position is not isolated', 'perps: alert: a close is not filling']);
  });

  it('is harmed by nothing when the channel throws: the line still goes, and the next alert reaches the page', () => {
    start();
    init();
    const port = attachPort(control);
    const throwing = vi.spyOn(channels.at(-1)!.channel, 'perpsAlert').mockImplementation(() => {
      throw new Error('push failed for GROUP-SECRET-9');
    });
    expect(() => side().alert('not-isolated')).not.toThrow();
    expect(throwing).toHaveBeenCalledWith('not-isolated');
    expect(alertLines()).toEqual(['perps: alert: a position is not isolated']);
    throwing.mockRestore();
    side().alert('close-not-filling');
    expect(alertsOn(port)).toEqual([{ type: 'perps-alert', what: 'close-not-filling' }]);
    noIdInLines();
  });
});
