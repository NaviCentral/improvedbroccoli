/**
 * The event service in the core: the grid's live events, built by a good `init` right after the live module and given to the data channel
 * (`startEventService` in core-control.ts). The live module, the REST client and the catalog are stand-ins (the hub is the event tests' fake,
 * the pricing client answers with the event tests' synthetic event); the event service, its account reads, the value settings and the data
 * channel are the real ones. Synthetic data only.
 */
import { generateKeyPairSync } from 'node:crypto';
import { DEFAULT_SETTINGS, type CoreToMain, type CoreToUi, type EventLiveView } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCore, type ControlPort, type CoreDeps, type DataPort } from './core-control';
import { EVENT, fakeClient, fakeHub } from './events/fixtures';
import { Priority } from './kalshi/rate-limiter';
import type { LiveWiring } from './live-wiring';
import { useTempDir } from './test-support/temp-dir';
import { settle, until } from './test-support/wait';

// The event service, the account reads and the settings store are wrapped so a test can see the order of the stops (a note into one list), make
// the event service's build fail, make the account reads' `keyChanged` throw, and make the start-up read of the settings fail. Without a switch each is the real one.
const probe = vi.hoisted(() => ({ failBuild: false, settingsFailures: 0, throwKeyChanged: false, order: [] as string[] }));
vi.mock('./events/event-live', async (importOriginal) => {
  const real = await importOriginal<typeof import('./events/event-live')>();
  class ProbedEventLive extends real.EventLive {
    constructor(o: ConstructorParameters<typeof real.EventLive>[0]) {
      if (probe.failBuild) throw new Error('KXSECRET-1 could not be built');
      super(o);
    }
    override stop(): void {
      probe.order.push('events stop');
      super.stop();
    }
  }
  return { ...real, EventLive: ProbedEventLive };
});
vi.mock('./value/account-reads', async (importOriginal) => {
  const real = await importOriginal<typeof import('./value/account-reads')>();
  return {
    ...real,
    createAccountReads: (d: Parameters<typeof real.createAccountReads>[0]) => {
      const reads = real.createAccountReads(d);
      return {
        ...reads,
        keyChanged: () => {
          if (probe.throwKeyChanged) throw new Error('KXSECRET-3 could not be told');
          reads.keyChanged();
        },
        stop: () => {
          probe.order.push('account stop');
          reads.stop();
        },
      };
    },
  };
});
vi.mock('./settings-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('./settings-store')>();
  class ProbedSettingsStore extends real.SettingsStore {
    override get(): ReturnType<InstanceType<typeof real.SettingsStore>['get']> {
      if (probe.settingsFailures > 0) {
        probe.settingsFailures -= 1;
        return Promise.reject(new Error('C:\\secret\\settings.json is locked'));
      }
      return super.get();
    }
  }
  return { ...real, SettingsStore: ProbedSettingsStore };
});

const tmp = useTempDir('improvedbroccoli-core-events-');

const READ = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-0001', pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
/** A second read key with another key ID, for a swap. */
const READ2 = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-0002', pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
/** The portfolio values the stand-in balance read answers with, by key: the old key's answer must never stand under the new key. */
const OLD_KEY_VALUE = 99_000_000;
const NEW_KEY_VALUE = 12_000_000;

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

class FakePort implements DataPort {
  posted: CoreToUi[] = [];
  private message: ((e: { data: unknown }) => void) | undefined;
  postMessage(message: CoreToUi): void {
    this.posted.push(message);
  }
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.message = listener as (e: { data: unknown }) => void;
  }
  start(): void {}
  close(): void {}
  send(data: unknown): void {
    this.message!({ data });
  }
  async reply(id: number): Promise<CoreToUi> {
    await until(() => this.posted.some((m) => 'id' in m && m.id === id), `a reply for ${id}`);
    return this.posted.find((m) => 'id' in m && m.id === id)!;
  }
}

/** One signed read the stand-in REST client was asked for. */
interface SignedRead {
  what: 'balance' | 'positions';
  keyId: string;
  eventTicker?: string;
  /** The subaccount the positions read named; undefined when it named none. */
  subaccount?: number;
  /** Whether the positions read named a subaccount at all. */
  named?: boolean;
  priority: Priority | undefined;
}

let control: FakeControl;
let logs: string[];
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;
let hub: ReturnType<typeof fakeHub>;
let pricing: ReturnType<typeof fakeClient>;
let signedReads: SignedRead[];
let failPositions: boolean;
/** While set, the balance read of `READ` (the old key) is held until `releaseOldBalance` is called. */
let holdOldBalance: boolean;
let releaseOldBalance: (() => void) | undefined;
let nextId: number;

beforeEach(() => {
  control = new FakeControl();
  logs = [];
  exit = vi.fn<(code: number) => void>();
  hub = fakeHub();
  pricing = fakeClient();
  signedReads = [];
  failPositions = false;
  holdOldBalance = false;
  releaseOldBalance = undefined;
  nextId = 1;
  probe.failBuild = false;
  probe.throwKeyChanged = false;
  probe.settingsFailures = 0;
  probe.order = [];
});
// Registered after the temp folder's, so it runs first: the core's files are flushed before the folder goes.
afterEach(async () => {
  if (control.count('shutdown-complete') > 0) return;
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
});

/** The REST client the core is given: the pricing's reads answer with the synthetic event, and the two signed reads are recorded. */
function restClient(): unknown {
  return {
    ...pricing.client,
    balance: (auth: { keyId: string }, priority?: Priority) => {
      signedReads.push({ what: 'balance', keyId: auth.keyId, priority });
      if (auth.keyId !== READ.keyId) return Promise.resolve({ portfolioValue: NEW_KEY_VALUE });
      if (!holdOldBalance) return Promise.resolve({ portfolioValue: OLD_KEY_VALUE });
      return new Promise((resolve) => {
        releaseOldBalance = () => resolve({ portfolioValue: OLD_KEY_VALUE });
      });
    },
    positions: (auth: { keyId: string }, q: { eventTicker: string; subaccount?: number }, priority?: Priority) => {
      signedReads.push({ what: 'positions', keyId: auth.keyId, eventTicker: q.eventTicker, subaccount: q.subaccount, named: 'subaccount' in q, priority });
      return failPositions ? Promise.reject(new Error('KXSECRET-9 positions failed')) : Promise.resolve({ markets: [], events: [] });
    },
    exchangeStatus: () => Promise.reject(new Error('no exchange status in these tests')),
  };
}

/** The live module as a stand-in: the event tests' hub, and a note into `probe.order` when the hub stops (with what it still held then). */
function standInLive(): LiveWiring {
  return {
    hub: hub.hub as never,
    setReadKey: () => undefined,
    resume: () => undefined,
    stopSync: () => {
      probe.order.push(`hub stop (${hub.active().subs} subscriptions)`);
    },
    stop: async () => undefined,
    storageReady: () => undefined,
    onSettings: () => undefined,
    onRecorded: () => undefined,
    stopRecorder: async () => undefined,
    simulatedRest: async () => undefined,
    privateLive: () => false,
    privateSilentMs: () => undefined,
    recordRest: () => undefined,
    watchBook: () => () => undefined,
    bookForOrders: () => undefined,
    onPrivate: () => () => undefined,
  } as unknown as LiveWiring;
}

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
    startLive: standInLive,
    // A storage that starts (so the REST client is built, as the core builds it in a real run), the stand-in client, and no real catalog or order client.
    storageWorkerPath: 'storage-worker.cjs',
    startStorage: () => ({ service: { api: {} } as never, stop: async () => undefined }),
    createKalshiRest: () => ({ client: restClient() as never, limiter: {} as never }),
    createPerpsRest: () => ({ client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }), // the perps' list read never answers: no test reads Kalshi
    createMarginFeed: () => ({ setKey: () => undefined, isLive: () => false, stop: () => undefined }) as never, // no test connects to Kalshi's margin feed
    // Nor the perps side's real parts (step 5e-2): the real margin order client would send to Kalshi's production address with the global `fetch`. These
    // stand-ins do no I/O; core-control-perps.test.ts checks the wiring.
    createMarginOrderClient: () => ({}) as never,
    createPerpsReads: () => ({}) as never,
    createPerpsSide: () => ({
      place: async () => ({ kind: 'refused', reason: 'failed' }),
      close: async () => ({ kind: 'stopped' }),
      onFill: () => undefined,
      onOrderUpdate: () => undefined,
      onGroupUpdate: () => undefined,
      onFeedState: () => undefined,
      onSaved: () => undefined,
      onHeldKnown: () => undefined,
      onKeysChanged: () => undefined,
      stop: () => undefined,
    }),
    startCatalog: () => ({ services: () => undefined, marketReads: () => undefined, status: { subscribe: () => () => undefined }, storageReady: () => undefined, stopSync: () => undefined, stop: async () => undefined }) as never,
    createOrderClient: () => {
      throw new Error('no order client in these tests');
    },
    // The start-up read of the settings that failed is tried again only after a long pause.
    startupRetryDelayMs: () => 60_000,
    ...over,
  });
}

/** A good `init`, then a turn for the simulated run's REST client to be built (a simulated run builds it when the live module's fake arrives). */
const init = async (over: Record<string, unknown> = {}): Promise<void> => {
  control.deliver({ type: 'init', environment: 'production', dataDir: tmp.dir, synthetic: true, ...over });
  await settle();
};

function attach(): FakePort {
  const port = new FakePort();
  control.deliver({ type: 'attach-data-port' }, [port]);
  return port;
}

const views = (port: FakePort, id: number): EventLiveView[] => port.posted.flatMap((m) => (m.type === 'event-live' && m.id === id ? [m.view] : []));
const lastView = (port: FakePort, id: number): EventLiveView => {
  const v = views(port, id).at(-1);
  if (v === undefined) throw new Error('nothing pushed yet');
  return v;
};

/** Subscribes to the synthetic event and waits for its first view read. */
async function subscribeReady(port: FakePort, id: number = nextId++): Promise<number> {
  port.send({ type: 'event-subscribe', id, eventTicker: EVENT, record: false });
  await until(() => views(port, id).some((v) => v.state === 'ready'), 'a ready event view');
  return id;
}

async function call(port: FakePort, message: Record<string, unknown>): Promise<CoreToUi> {
  const id = nextId++;
  port.send({ ...message, id });
  return port.reply(id);
}

describe('the event service in the core', () => {
  it('answers event-subscribe with event-live pushes after a good init, reading through the core\'s REST client', async () => {
    start();
    await init();
    const port = attach();
    const id = await subscribeReady(port);
    expect(port.posted.filter((m) => m.type === 'error')).toEqual([]);
    expect(lastView(port, id)).toMatchObject({ eventTicker: EVENT, state: 'ready' });
    expect(pricing.count('eventWithMarkets')).toBeGreaterThan(0);
    // The event is watched on the hub through the service, not by a page's own subscription.
    expect(hub.active().subs).toBeGreaterThan(0);
  });

  it('says live data is not available before init, and serves events on a port that came before it, once init was good', async () => {
    start();
    const port = attach();
    port.send({ type: 'event-subscribe', id: 1, eventTicker: EVENT, record: false });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'live data is not available' });
    await init();
    port.send({ type: 'event-subscribe', id: 2, eventTicker: EVENT, record: false });
    await until(() => views(port, 2).some((v) => v.state === 'ready'), 'a ready event view');
  });

  it('prefixes its log lines `events: ` and logs nothing a failed read said', async () => {
    failPositions = true;
    start();
    await init();
    control.deliver({ type: 'keys', read: READ });
    const port = attach();
    await subscribeReady(port);
    await until(() => logs.some((l) => l.startsWith('events: ')), 'an events line');
    const eventLines = logs.filter((l) => l.startsWith('events: '));
    expect(eventLines).toContain('events: account reads: the positions read failed');
    expect(logs.join('\n')).not.toContain('KXSECRET');
    // No `events: ` line names the event or a market (the synthetic tickers all start with the series' prefix).
    expect(eventLines.join('\n')).not.toContain(EVENT);
    expect(eventLines.join('\n')).not.toMatch(/KX/);
  });

  describe('the account reads', () => {
    it('answers a value-refresh with how each read ended, reading with the read key at the background priority', async () => {
      start();
      await init();
      control.deliver({ type: 'keys', read: READ });
      const port = attach();
      await subscribeReady(port);
      expect(await call(port, { type: 'value-refresh', eventTicker: EVENT })).toMatchObject({ type: 'value-refreshed', portfolio: 'read', positions: 'read' });
      expect(signedReads.length).toBeGreaterThan(0);
      for (const r of signedReads) {
        expect(r.keyId).toBe(READ.keyId);
        expect(r.priority).toBe(Priority.Background);
      }
      expect(signedReads.some((r) => r.what === 'balance')).toBe(true);
      expect(signedReads.some((r) => r.what === 'positions' && r.eventTicker === EVENT)).toBe(true);
      await until(() => lastView(port, 1).account.portfolio.state === 'read' && lastView(port, 1).account.positions.state === 'read', 'the views to show both reads');
    });

    it('reads nothing without a read key, and says so', async () => {
      start();
      await init();
      const port = attach();
      await subscribeReady(port);
      expect(await call(port, { type: 'value-refresh', eventTicker: EVENT })).toMatchObject({ type: 'value-refreshed', portfolio: 'no-key', positions: 'no-key' });
      expect(signedReads).toEqual([]);
      await until(() => lastView(port, 1).account.portfolio.state === 'no-key' && lastView(port, 1).account.positions.state === 'no-key', 'the views to show no key');
    });

    it('asks the read key at each read: a removed key stops the reads at once, a new one starts them again', async () => {
      start();
      await init();
      control.deliver({ type: 'keys', read: READ });
      const port = attach();
      await subscribeReady(port);
      await until(() => signedReads.some((r) => r.what === 'balance'), 'the first balance read');
      control.deliver({ type: 'keys', read: null });
      const before = signedReads.length;
      expect(await call(port, { type: 'value-refresh', eventTicker: EVENT })).toMatchObject({ portfolio: 'no-key', positions: 'no-key' });
      expect(signedReads).toHaveLength(before);
      control.deliver({ type: 'keys', read: READ });
      await until(() => signedReads.length > before, 'reads under the new key');
    });

    it('reads the positions in the trading account: the subaccount main names, the primary account (0) when it names none, and none named when the account is invalid', async () => {
      start();
      await init();
      const port = attach();
      control.deliver({ type: 'keys', read: READ, trading: null, subaccount: 3 });
      await subscribeReady(port);
      await until(() => signedReads.some((r) => r.what === 'positions'), 'a positions read');
      expect(signedReads.filter((r) => r.what === 'positions').map((r) => r.subaccount)).toEqual([3]);
      // The account is asked at each read: a new subaccount moves the next reads to it.
      signedReads.length = 0;
      control.deliver({ type: 'keys', read: READ, trading: null, subaccount: 5 });
      await until(() => signedReads.some((r) => r.what === 'positions'), 'a positions read in the new account');
      expect(signedReads.filter((r) => r.what === 'positions').map((r) => r.subaccount)).toEqual([5]);
      // None named: the primary account, named as 0.
      signedReads.length = 0;
      control.deliver({ type: 'keys', read: READ, trading: null });
      await until(() => signedReads.some((r) => r.what === 'positions'), 'a positions read in the primary account');
      expect(signedReads.filter((r) => r.what === 'positions').map((r) => r.subaccount)).toEqual([0]);
      // An invalid subaccount leaves the core with no trading account: the read names none (as before), and is still made.
      signedReads.length = 0;
      control.deliver({ type: 'keys', read: READ, trading: null, subaccount: 99 });
      await until(() => signedReads.some((r) => r.what === 'positions'), 'a positions read with no account');
      const positions = signedReads.filter((r) => r.what === 'positions');
      expect(positions).toHaveLength(1);
      expect(positions[0]!.named).toBe(false);
      expect(positions[0]!.subaccount).toBeUndefined();
    });

    it('a key swap moves the reads to the new key at once, and an answer from the old key\'s read still in flight is not used', async () => {
      holdOldBalance = true;
      start();
      await init();
      control.deliver({ type: 'keys', read: READ });
      const port = attach();
      const id = await subscribeReady(port);
      await until(() => signedReads.some((r) => r.what === 'balance' && r.keyId === READ.keyId) && releaseOldBalance !== undefined, 'the old key\'s balance read to be held');
      const swapAt = signedReads.length;
      control.deliver({ type: 'keys', read: READ2 });
      await until(() => lastView(port, id).account.portfolio.state === 'read' && lastView(port, id).account.portfolio.value === NEW_KEY_VALUE, 'the new key\'s balance');
      // Every read after the swap is signed with the new key.
      expect(signedReads.slice(swapAt).length).toBeGreaterThan(0);
      for (const r of signedReads.slice(swapAt)) expect(r.keyId).toBe(READ2.keyId);
      // The old read answers now, late: its value (a different one) is dropped.
      releaseOldBalance!();
      await settle();
      await settle();
      expect(lastView(port, id).account.portfolio).toMatchObject({ state: 'read', value: NEW_KEY_VALUE });
      expect(views(port, id).some((v) => v.account.portfolio.value === OLD_KEY_VALUE)).toBe(false);
    });

    it('a throwing keyChanged is logged once and harms nothing: the order group\'s keeper is still told the keys changed', async () => {
      probe.throwKeyChanged = true;
      const keeperCalls: string[] = [];
      start({
        // The keeper is built only when an order client exists, so the stand-ins give it one (a simulated run's transport needs the live module's simulated Kalshi).
        startLive: () => ({ ...standInLive(), simulatedRest: async () => ({ environment: 'production', fetch: async () => new Response('{}') }) }) as never,
        createOrderClient: () => ({}) as never,
        createPriorityWriter: () => ({ stop: () => undefined }) as never,
        createGroupKeepers: () =>
          ({
            orderGroupId: () => undefined,
            orderGroupIds: () => [],
            isTripped: () => false,
            onSaved: () => undefined,
            onUpdate: () => undefined,
            onOrderRefused: () => undefined,
            keysChanged: () => void keeperCalls.push('keysChanged'),
            capsChanged: () => undefined,
            stop: () => undefined,
          }) as never,
      });
      await init();
      expect(keeperCalls).toEqual([]);
      control.deliver({ type: 'keys', read: READ });
      expect(keeperCalls).toEqual(['keysChanged']);
      expect(logs.filter((l) => l === 'events: the account reads could not be told the keys changed')).toHaveLength(1);
      expect(logs.join('\n')).not.toContain('KXSECRET');
      // A next message is handled too, and the core answers.
      control.deliver({ type: 'keys', read: READ2 });
      expect(keeperCalls).toEqual(['keysChanged', 'keysChanged']);
      control.deliver({ type: 'ping', id: 9 });
      expect(control.posted.at(-1)).toEqual({ type: 'pong', id: 9 });
    });

    it('answers a value-refresh with an error until the event service exists', async () => {
      probe.failBuild = true;
      start();
      await init();
      const port = attach();
      expect(await call(port, { type: 'value-refresh', eventTicker: EVENT })).toMatchObject({ type: 'error', message: 'the account reads are not available yet' });
    });
  });

  describe('the value settings', () => {
    it('are read once the saved settings have come, with no request from the page', async () => {
      start();
      await init();
      const port = attach();
      const id = await subscribeReady(port);
      await until(() => lastView(port, id).account.settings === 'read', 'the settings to be read');
    });

    it('are not read while the start-up read fails, and follow the first save', async () => {
      probe.settingsFailures = 1000;
      start();
      await init();
      const port = attach();
      const id = await subscribeReady(port);
      expect(lastView(port, id).account).toMatchObject({ settings: 'reading', bankroll: null });
      expect(await call(port, { type: 'settings-save', settings: { ...DEFAULT_SETTINGS, bankroll: 5_000_000 } })).toMatchObject({ type: 'settings' });
      await until(() => lastView(port, id).account.settings === 'read', 'the settings to be read');
      await until(() => lastView(port, id).account.bankroll?.value === 5_000_000, 'the typed bankroll');
      expect(lastView(port, id).account.bankroll).toEqual({ source: 'typed', value: 5_000_000 });
      // A later save moves the open view again.
      expect(await call(port, { type: 'settings-save', settings: { ...DEFAULT_SETTINGS, bankroll: 7_000_000 } })).toMatchObject({ type: 'settings' });
      await until(() => lastView(port, id).account.bankroll?.value === 7_000_000, 'the new bankroll');
    });
  });

  it('stops in the shutdown\'s synchronous step, the event service first, its account reads next, and the hub last, with nothing left held on it', async () => {
    start();
    await init();
    control.deliver({ type: 'keys', read: READ });
    const port = attach();
    await subscribeReady(port);
    expect(hub.active().subs).toBeGreaterThan(0);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
    expect(probe.order).toEqual(['events stop', 'account stop', 'hub stop (0 subscriptions)']);
  });

  it('a failed init stops the event service and its account reads in the backstop, ahead of the hub, and ends the core', async () => {
    start();
    // A port that came before `init`: its channel is built again inside `init`'s try, after the event service started, and the hub fails to take its listener there.
    attach();
    hub.hub.onFeedState = () => {
      throw new Error('the hub failed to take a feed listener');
    };
    await init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(control.posted.filter((m) => m.type === 'diagnostic' && /init failed/.test(m.detail))).toHaveLength(1);
    expect(probe.order).toEqual(['events stop', 'account stop', 'hub stop (0 subscriptions)']);
  });

  describe('a failure to build it', () => {
    it('is logged once, stops the account reads built so far, and leaves the channel answering "live data is not available" and the core standing', async () => {
      probe.failBuild = true;
      start();
      await init();
      const port = attach();
      const id = nextId++;
      port.send({ type: 'event-subscribe', id, eventTicker: EVENT, record: false });
      expect(await port.reply(id)).toEqual({ type: 'error', id, message: 'live data is not available' });
      expect(logs.filter((l) => l === 'events: the event service could not be started')).toHaveLength(1);
      expect(logs.join('\n')).not.toContain('KXSECRET');
      expect(probe.order).toContain('account stop');
      expect(exit).not.toHaveBeenCalled();
      expect(control.posted.filter((m) => m.type === 'diagnostic' && /init failed/.test(m.detail))).toEqual([]);
      // The rest of the core stands: a ping is answered, and the data channel's other services answer.
      control.deliver({ type: 'ping', id: 5 });
      expect(control.posted.at(-1)).toEqual({ type: 'pong', id: 5 });
      expect(await call(port, { type: 'settings-save', settings: DEFAULT_SETTINGS })).toMatchObject({ type: 'settings' });
    });
  });
});
