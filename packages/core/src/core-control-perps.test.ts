/**
 * How the core wires the perps side in (step 5e-2, decision 46): the shared error alarm, `init`'s margin group, the margin order client with its
 * own writer, the perps reads and the perps side (a real run only), the margin feed's events, main's `margin-group-saved` and `margin-group-known`,
 * the keys, and the side's stop. Every part is a stand-in here: `perps/side.ts`, `perps/reads.ts` and `kalshi/orders-margin.ts` have their own tests,
 * and no test reaches Kalshi. The account keys and the perps writer are the real ones (neither does I/O).
 */
import { generateKeyPairSync } from 'node:crypto';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import type { CoreToMain } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCore, type ControlPort, type CoreDeps, type DataPort, type LedgerServiceLike } from './core-control';
import type { Gateway } from './gateway/gateway';
import type { ClockOffset } from './kalshi/clock-offset';
import type { MarginOrderClientOptions } from './kalshi/orders-margin';
import type { PriorityWriter } from './kalshi/priority-writer';
import type { LiveWiring } from './live-wiring';
import type { PerpsSide, PerpsSideOptions } from './perps/side';
import { PERPS_WRITE_TOKENS_PER_SECOND } from './rest-wiring';
import { useTempDir } from './test-support/temp-dir';
import { until } from './test-support/wait';

// The live module is a stand-in (see `start`): the real one must never run here.
vi.mock('./live-wiring', () => ({ startLive: () => { throw new Error('the real startLive must not run in these tests'); } }));

class FakeControl implements ControlPort {
  posted: CoreToMain[] = [];
  private handler: ((e: { data: unknown; ports: DataPort[] }) => void) | undefined;
  postMessage(message: CoreToMain): void {
    this.posted.push(message);
  }
  on(_event: 'message', listener: (e: { data: unknown; ports: DataPort[] }) => void): void {
    this.handler = listener;
  }
  deliver(data: unknown, ports: DataPort[] = []): void {
    this.handler!({ data, ports });
  }
  count(type: CoreToMain['type']): number {
    return this.posted.filter((m) => m.type === type).length;
  }
}

/** A page's port, attached before `init` so the channel is built again at `init` (where a hub that throws fails the `init`). */
class FakePort implements DataPort {
  postMessage(): void {}
  on(): void {}
  start(): void {}
  close(): void {}
}

/** What the perps side's stand-in was given and asked, in order. */
interface FakeSide {
  builds: PerpsSideOptions[];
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

const ledgerStub = (): LedgerServiceLike => ({
  begin: () => undefined,
  record: () => undefined,
  isReady: () => true,
  pending: () => 0,
  addRecord: () => undefined as never,
  latestRecordTimeMs: () => undefined as never,
  fillSubaccounts: () => undefined as never,
  getRecordVersions: () => undefined as never,
  fillsSince: () => undefined as never,
  marketFills: () => undefined as never,
  backUpDaily: () => undefined as never,
  addAudit: async () => 'added' as const,
  addOrderStep: () => undefined as never,
  orderKeyFor: () => undefined as never,
  getOrder: (() => Promise.resolve(undefined)) as never,
  commitOrder: () => undefined as never,
  openOrders: () => undefined as never,
  dayCost: () => undefined as never,
  latestLocalDate: () => undefined as never,
  endedOrdersSince: () => undefined as never,
  earliestHeldMs: async () => undefined,
  fillMarkMs: async () => undefined,
  setFillMarkMs: async () => undefined,
  getFill: async () => undefined,
  stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
  stop: async () => undefined,
});

const liveStandIn = (): LiveWiring =>
  ({
    hub: {
      subscribe: () => () => undefined,
      onFeedState: () => {
        if (throwOnFeedListen) throw new Error('listen failed');
        return () => undefined;
      },
    },
    setReadKey: () => undefined,
    resume: () => {
      order.push('live resume');
      liveResumes += 1;
    },
    stopSync: () => undefined,
    stop: async () => undefined,
    storageReady: () => undefined,
    onSettings: () => undefined,
    onRecorded: () => undefined,
    stopRecorder: async () => undefined,
    simulatedRest: async () => undefined,
    privateLive: () => false,
    privateSilentMs: () => undefined,
    recordRest: () => undefined,
    recordPage: () => undefined,
    watchBook: () => () => undefined,
    bookForOrders: () => undefined,
    onPrivate: () => () => undefined,
  }) as unknown as LiveWiring;

function start(over: Partial<CoreDeps> = {}): void {
  startCore({
    control,
    parentPid: 4242,
    exit,
    heartbeat: false,
    log: (line) => logs.push(line),
    pid: 777,
    parentProbe: () => undefined, // the parent is there
    parentWatchMs: 60_000,
    startLive: liveStandIn,
    // The storage, the ledger, the tracker, the reconciler and the keepers are stand-ins, so the event gateway's stand-in is built (it shares the alarm).
    storageWorkerPath: 'storage-worker.cjs',
    startStorage: () => ({ service: { api: {} } as never, stop: async () => undefined }),
    startLedger: () => ledgerStub(),
    createKalshiRest: () => ({ client: { sentinel: 'the REST client' } as never, limiter: {} as never }),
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
    createOrderClient: () => ({ getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }) }) as never,
    createPriorityWriter: () => ({ stop: () => undefined }) as never,
    createGroupKeepers: () => ({
      orderGroupId: () => undefined,
      orderGroupIds: () => [],
      isTripped: () => false,
      onSaved: () => undefined,
      onUpdate: () => undefined,
      onOrderRefused: () => undefined,
      keysChanged: () => undefined,
      capsChanged: () => undefined,
      stop: () => undefined,
    }),
    createGateway: (o) => {
      gatewayBuilds.push(o as never);
      const g: Gateway = {
        place: async () => ({ kind: 'refused', reason: 'stopped' }) as never,
        cancel: async () => ({ kind: 'refused', reason: 'stopped' }) as never,
        amend: async () => ({ kind: 'refused', reason: 'stopped' }),
        lookUpOpen: async () => undefined,
        lookUp: () => undefined,
        stop: () => undefined,
      };
      return g;
    },
    createFlipGuard: () => ({ afterFill: () => undefined, recheckAll: () => undefined, stop: () => undefined }),
    createOneActionClose: () => ({ close: async () => ({ kind: 'flat', fractionLeft: false }), putBack: async () => ({ kind: 'none' }), offered: () => 0, stop: () => undefined }),
    createTicketService: () => ({
      preview: async () => ({ kind: 'unavailable', reason: 'stand-in' }),
      place: async () => ({ kind: 'unknown' }),
      take: async () => ({ kind: 'unknown' }),
      cancel: async () => ({ kind: 'not-confirmed' }),
      amend: async () => ({ kind: 'unknown' }),
      close: async () => ({ kind: 'blocked' }),
      putBack: async () => ({ kind: 'none' }),
      subscribe: () => () => undefined,
      stop: () => undefined,
    }),
    createAccountView: () => ({ subscribe: () => () => undefined, stop: () => undefined }),
    createFunding: () => ({
      assess: async () => ({ kind: 'skip' as const }),
      moveFor: async () => ({ kind: 'moved' as const }),
      start: () => undefined,
      onFill: () => undefined,
      onStopsChanged: () => undefined,
      status: () => ({ state: 'off' }) as never,
      onChange: () => () => undefined,
      stop: () => undefined,
    }),
    createSweep: () => ({ start: () => undefined, nudge: () => undefined, halt: () => undefined, sweeping: () => false, current: () => undefined, stop: () => undefined }),
    startAccountRecords: () => ({ start: () => undefined, stop: () => undefined }),
    startYearEnd: () => ({ start: () => undefined, stop: () => undefined }),
    startLedgerBackups: () => ({ start: () => undefined, stop: () => undefined }),
    startOrderTracker: () => ({ onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => undefined }),
    startOrderReconciler: () => ({ start: () => undefined, stop: () => undefined, onLacked: () => undefined, onUpdate: () => undefined, recheck: () => undefined, ready: () => false }),
    startFillCatchUp: () => ({ start: () => undefined, recheck: () => undefined, stop: () => undefined, stats: () => ({ rounds: 0, failed: 0, read: 0, lastOkMs: undefined }) }),
    ...over,
  });
}

const init = (over: Record<string, unknown> = {}) => control.deliver({ type: 'init', environment: 'production', dataDir: tmp.dir, synthetic: false, ...over });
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
    control.deliver({ type: 'attach-data-port' }, [new FakePort()]); // its channel is built again at init, with the hub, and that throws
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
