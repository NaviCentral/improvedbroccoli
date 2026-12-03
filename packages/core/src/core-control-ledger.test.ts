// The core's control channel: the trade ledger's wiring (docs/ledger.md). The ledger is built at a good `init` before the live module, hears the private
// feed's fills, answers the page's fills read, and stops in the shutdown's timed step after the feed's synchronous stop. Built with it: the daily backup
// schedule, the hourly account-records reader, the year-end recorder and the fill catch-up, each stopped ahead of the ledger. Each part is a stand-in here
// (its own tests are under `ledger/`); this file checks only how the core wires them. The behaviour tests of decision 53's cut, carried without the order path.
// The module mocks and their probes: first, so they register before the core's modules load (see the module).
import { probabilitiesProbe, shutdownProbe, storeProbe } from './test-support/core-control-mocks';
import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCore, type CoreDeps, type LedgerServiceLike } from './core-control';
import type { SyntheticKalshi } from './kalshi/synthetic';
import type { PrivateEvent } from './live-wiring';
import { attachPort, CATCH_UP_STATS, coreDeps, FakeControl, FakePort, initMessage, settle, until } from './test-support/core-control-harness';
import { useTempDir } from './test-support/temp-dir';
import { makeFakeCatalog, makeFakeLive, REST_CLIENT, type FakeCatalog, type FakeLive } from './test-support/core-control-fakes';

const tmp = useTempDir('improvedbroccoli-core-ledger-');
let fakeLive: FakeLive;
let fakeCatalog: FakeCatalog;
let control: FakeControl;
let logs: string[];
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;

/** The ledger's stand-in: what the core gave it and asked of it, in order, with switches a test sets to make a call throw, reject or hang. */
interface FakeLedger {
  starts: Parameters<NonNullable<CoreDeps['startLedger']>>[0][];
  /** Events across the ledger, the live stand-in and the parts built with the ledger, in order. */
  order: string[];
  records: Parameters<LedgerServiceLike['record']>[0][];
  /** The arguments of each `marketFills` call, in order. */
  marketFillsCalls: unknown[][];
  /** The `nowMs` of each `backUpDaily` call, in order, and what the call does. */
  backUps: number[];
  backUpImpl: () => Promise<'made' | 'made-kept' | 'not-due'>;
  /** What `stop` does; a test makes it slow, never-ending or failing. */
  stopImpl: () => Promise<void>;
  throwOnStart: boolean;
  throwOnBegin: boolean;
  /** What `isReady` answers (default true). */
  ready: boolean;
  seam: NonNullable<CoreDeps['startLedger']>;
}

function makeFakeLedger(): FakeLedger {
  const f: FakeLedger = {
    starts: [],
    order: [],
    records: [],
    marketFillsCalls: [],
    backUps: [],
    backUpImpl: async () => 'made',
    stopImpl: async () => undefined,
    throwOnStart: false,
    throwOnBegin: false,
    ready: true,
    seam: (o) => {
      if (f.throwOnStart) throw new Error('C:\\secret\\ledger.db is locked');
      f.starts.push(o);
      return {
        begin: () => {
          f.order.push('ledger begin');
          if (f.throwOnBegin) throw new Error('C:\\secret\\ledger.db is locked');
        },
        record: (input) => {
          f.records.push(input);
        },
        isReady: () => f.ready,
        pending: () => 0,
        addRecord: () => undefined as never,
        latestRecordTimeMs: () => undefined as never,
        fillSubaccounts: () => undefined as never,
        getRecordVersions: () => undefined as never,
        fillsSince: () => undefined as never,
        marketFills: async (...args) => {
          f.marketFillsCalls.push(args);
          return [];
        },
        backUpDaily: (nowMs) => {
          f.backUps.push(nowMs);
          return f.backUpImpl();
        },
        earliestHeldMs: async () => undefined,
        fillMarkMs: async () => undefined,
        setFillMarkMs: async () => undefined,
        getFill: async () => undefined,
        stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
        stop: () => {
          f.order.push('ledger stop');
          return f.stopImpl();
        },
      };
    },
  };
  return f;
}

let fakeLedger: FakeLedger;

beforeEach(() => {
  control = new FakeControl();
  fakeLive = makeFakeLive();
  fakeCatalog = makeFakeCatalog();
  fakeLedger = makeFakeLedger();
  logs = [];
  exit = vi.fn<(code: number) => void>();
  shutdownProbe.stops = 0;
  shutdownProbe.hang = false;
  shutdownProbe.timeoutMs = undefined;
  probabilitiesProbe.failSetup = false;
  probabilitiesProbe.throwOnStart = false;
  probabilitiesProbe.throwOnStop = false;
  storeProbe.watchlistFailures = 0;
  storeProbe.watchlistGets = 0;
  storeProbe.settingsFailures = 0;
  storeProbe.settingsGets = 0;
});
// Registered after the temp folder's, so it runs first: the core's files are flushed before the folder goes.
afterEach(async () => {
  vi.useRealTimers();
  if (shutdownProbe.hang) return;
  const before = control.count('shutdown-complete');
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > before, 'the shutdown');
});

function start(over: Partial<CoreDeps> = {}): void {
  // The harness's inert stand-ins, with this file's recording fakes over them.
  startCore(
    coreDeps(
      { control, exit, logs },
      {
        startLive: fakeLive.start,
        createKalshiRest: fakeCatalog.createRest,
        startCatalog: fakeCatalog.start,
        ...over,
      },
    ),
  );
}

/** Starts the core with the ledger stand-in, and the live stand-in noting its start and its synchronous stop in the same list. */
function startWithLedger(over: Partial<CoreDeps> = {}): void {
  start({
    startLedger: fakeLedger.seam,
    startLive: (o) => {
      fakeLedger.order.push('live start');
      const wiring = fakeLive.start(o);
      const stopSync = wiring.stopSync.bind(wiring);
      wiring.stopSync = () => {
        fakeLedger.order.push('live stopSync');
        stopSync();
      };
      return wiring;
    },
    ...over,
  });
}

const init = (over: Record<string, unknown> = {}) => control.deliver(initMessage(tmp.dir, over));
const attach = (): FakePort => attachPort(control);
const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);
/** What the private feed hears, delivered to the ledger's listener (the first one registered: before the account reads'). */
const emit = (e: unknown): void => void fakeLive.privateListeners[0]!(e as PrivateEvent);
const FILL = { tradeId: 'T-1', ticker: 'KXE-1-A' } as never;
const READ = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-0001', pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };

describe('the trade ledger in the core', () => {
  it("builds the ledger at a good init with the environment's file, begins it, and starts the live module after it; none before init", () => {
    startWithLedger();
    expect(fakeLedger.starts).toEqual([]);
    init();
    expect(fakeLedger.starts).toHaveLength(1);
    expect(fakeLedger.starts[0]).toMatchObject({ environment: 'production', file: path.join(tmp.dir, 'production', 'ledger.db') });
    expect(fakeLedger.order.slice(0, 2)).toEqual(['ledger begin', 'live start']);
    init(); // a second init is ignored
    expect(fakeLedger.starts).toHaveLength(1);
  });

  it('builds none without a seam or a worker path, and none when init is refused', () => {
    start();
    init();
    expect(fakeLive.privateListeners).toHaveLength(1); // the account reads' listener only: no ledger's
    startWithLedger();
    init({ environment: 'staging' });
    expect(fakeLedger.starts).toEqual([]);
  });

  it("gives each fill the private feed hears to the ledger once: source 'feed', Kalshi's text as received, and the core's time", () => {
    startWithLedger();
    init();
    expect(fakeLive.privateListeners).toHaveLength(2); // the ledger's, then the account reads'
    const before = Date.now();
    emit({ kind: 'fill', fill: FILL, raw: '{"type":"fill","raw":"as received"}' });
    const after = Date.now();
    expect(fakeLedger.records).toHaveLength(1);
    const rec = fakeLedger.records[0]!;
    expect(rec.source).toBe('feed');
    expect(rec.raw).toBe('{"type":"fill","raw":"as received"}');
    expect(rec.fill).toBe(FILL);
    expect(rec.receivedAtMs).toBeGreaterThanOrEqual(before);
    expect(rec.receivedAtMs).toBeLessThanOrEqual(after);
    // A second fill is a second record: the core hands every fill on (the ledger's store tells a repeat apart by its trade id).
    emit({ kind: 'fill', fill: { tradeId: 'T-2', ticker: 'KXE-1-A' }, raw: '{"type":"fill"}' });
    expect(fakeLedger.records).toHaveLength(2);
  });

  it('gives the ledger no other private event', () => {
    startWithLedger();
    init();
    for (const e of [
      { kind: 'order', order: {} },
      { kind: 'group', update: {} },
      { kind: 'stream-start', channel: 'fill' },
      { kind: 'missed', channel: undefined, why: 'unreadable' },
      { kind: 'state', state: 'live' },
    ])
      emit(e);
    expect(fakeLedger.records).toEqual([]);
  });

  it("registers the ledger's listener before any keys message can give the feed a key", () => {
    startWithLedger();
    init();
    expect(fakeLive.readKeysAtPrivateListen).toEqual([0, 0]);
    expect(fakeLive.readKeys).toEqual([]);
    control.deliver({ type: 'keys', read: null });
    expect(fakeLive.readKeys).toHaveLength(1);
  });

  it("answers the page's fills from the ledger's market read of the primary account, and says they are not available while the ledger is not ready", async () => {
    startWithLedger();
    init();
    const port = attach();
    fakeLedger.ready = false;
    port.send({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the fills are not available' });
    expect(fakeLedger.marketFillsCalls).toEqual([]);
    fakeLedger.ready = true;
    port.send({ type: 'fills', id: 2, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(2)).toEqual({ type: 'fills-result', id: 2, ticker: 'KXE-1-A', fills: [] });
    expect(fakeLedger.marketFillsCalls).toEqual([['KXE-1-A', 1_799_000_000_000, expect.any(Number), 0]]); // seconds to ms; the primary account
  });

  it("tells main one fixed line and goes on when the ledger cannot be built: the live module starts, the page's fills are not available, and the keys are still taken", async () => {
    fakeLedger.throwOnStart = true;
    startWithLedger();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: could not be started')).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLive.privateListeners).toHaveLength(1); // no ledger's listener
    const port = attach();
    port.send({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the fills are not available' });
    control.deliver({ type: 'keys', read: null });
    expect(fakeLive.readKeys).toHaveLength(1); // the core answers its messages
  });

  it('says the same, and gives it no fill, when the ledger cannot begin; the shutdown has nothing of it to stop', async () => {
    fakeLedger.throwOnBegin = true;
    startWithLedger();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: could not be started')).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1);
    for (const l of fakeLive.privateListeners) void l({ kind: 'fill', fill: FILL, raw: '{}' } as unknown as PrivateEvent);
    expect(fakeLedger.records).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(0); // it was dropped: nothing to stop
  });

  it("tells main the ledger's lines, each starting `ledger: `", () => {
    startWithLedger();
    init();
    fakeLedger.starts[0]!.log('ledger: ready');
    fakeLedger.starts[0]!.log('worker started');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: ready', 'ledger: worker started']));
    expect(diagnostics()).not.toContain('ledger: ledger: ready');
  });

  it('keeps going, with a fixed phrase, when the private feed cannot be listened to, and stops the ledger at once so none is left looking ready', async () => {
    fakeLive.throwOnPrivateListen = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLedger.order).toEqual(['ledger begin', 'live start', 'ledger stop']); // stopped at once, not left to the shutdown
    const port = attach();
    port.send({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the fills are not available' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1); // and the shutdown does not stop it again
  });

  describe('the stop at shutdown', () => {
    it("stops the ledger after the live module's synchronous stop, and answers only once it has stopped", async () => {
      let release!: () => void;
      fakeLedger.stopImpl = () => new Promise<void>((r) => (release = r));
      startWithLedger();
      init();
      const post = control.postMessage.bind(control);
      control.postMessage = (m) => {
        if (m.type === 'shutdown-complete') fakeLedger.order.push('answer');
        post(m);
      };
      control.deliver({ type: 'shutdown' });
      await until(() => fakeLedger.order.includes('ledger stop'), 'the ledger stop');
      expect(fakeLedger.order.indexOf('live stopSync')).toBeGreaterThan(fakeLedger.order.indexOf('live start'));
      expect(fakeLedger.order.indexOf('ledger stop')).toBeGreaterThan(fakeLedger.order.indexOf('live stopSync')); // after the feed's synchronous stop: no fill arrives after it
      await new Promise<void>((r) => setTimeout(r, 100));
      expect(control.count('shutdown-complete')).toBe(0); // the answer waits for the ledger
      release();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLedger.order.slice(-2)).toEqual(['ledger stop', 'answer']);
    });

    it('stops the ledger once however often the shutdown is asked, in the same timed step as the storage', async () => {
      let storageStops = 0;
      startWithLedger({
        storageWorkerPath: 'storage-worker.cjs',
        startStorage: () => ({
          service: { api: {} } as never,
          stop: () => {
            storageStops += 1;
            return Promise.resolve();
          },
        }),
      });
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'both answers');
      expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
      expect(storageStops).toBe(1);
    });

    it('does not let a ledger stop that never settles hold the shutdown past its bound', async () => {
      shutdownProbe.timeoutMs = 300;
      fakeLedger.stopImpl = () => new Promise<void>(() => undefined);
      startWithLedger();
      init();
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
      expect(Date.now() - t0).toBeLessThan(2000);
    });

    it('answers within the bound, with a fixed line and nothing the error said, when the ledger stop rejects', async () => {
      fakeLedger.stopImpl = () => Promise.reject(new Error('C:\\secret\\ledger.db is locked'));
      startWithLedger();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the ledger could not be stopped cleanly');
      expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    });

    it("stops the ledger once, after the live module's synchronous stop, when init fails after the ledger started", async () => {
      fakeLive.throwOnFeedListen = true;
      startWithLedger();
      attach(); // its channel is built again at init, with the hub, and that throws: the ledger and the live module had started
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeLedger.order).toEqual(['ledger begin', 'live start', 'live stopSync', 'ledger stop']); // at once, not left to a shutdown that may never come
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('listen failed');
    });

    it('stops nothing when init never came', async () => {
      startWithLedger();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLedger.order).toEqual([]);
    });
  });
});

// The daily backup schedule (step 6c): built right after the ledger begins, stopped ahead of its stop. The real schedule runs here on fake timers, so the
// wiring is seen end to end: its timer asks the ledger for the backup and the result's fixed phrase reaches main.
describe('the ledger backups in the core', () => {
  const MADE = 'ledger: the daily backup is made';
  const FAILED = 'ledger: the daily backup could not be made; trying again next hour';
  /** The core with the real schedule (the harness's stand-in is turned off), on fake timers started before the core. */
  const beginReal = (): void => {
    vi.useFakeTimers();
    startWithLedger({ startLedgerBackups: undefined });
  };

  it('asks the ledger for the daily backup two minutes after the start, with the clock then, and tells main it is made', async () => {
    beginReal();
    init();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(fakeLedger.backUps).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fakeLedger.backUps).toEqual([Date.now()]);
    expect(diagnostics().filter((d) => d === MADE)).toHaveLength(1);
  });

  it('says one fixed line when the backup fails, and asks again an hour later', async () => {
    fakeLedger.backUpImpl = () => Promise.reject(new Error('C:\\secret\\backups is locked'));
    beginReal();
    init();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fakeLedger.backUps).toHaveLength(1);
    expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    fakeLedger.backUpImpl = async () => 'made';
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fakeLedger.backUps).toHaveLength(2);
    expect(diagnostics().filter((d) => d === MADE)).toHaveLength(1);
  });

  it('asks for no backup once the shutdown began', async () => {
    beginReal();
    init();
    control.deliver({ type: 'shutdown' }); // the schedule stops in the shutdown's synchronous step
    await vi.advanceTimersByTimeAsync(3_720_000); // past the first check and the hourly one after it
    expect(fakeLedger.backUps).toEqual([]);
  });

  describe('through its seam', () => {
    let options: Parameters<NonNullable<CoreDeps['startLedgerBackups']>>[0][];
    let throwOnBuild: boolean;
    let throwOnStart: boolean;
    let throwOnStop: boolean;
    beforeEach(() => {
      options = [];
      throwOnBuild = false;
      throwOnStart = false;
      throwOnStop = false;
    });
    const seam: NonNullable<CoreDeps['startLedgerBackups']> = (o) => {
      if (throwOnBuild) throw new Error('C:\\secret\\backups is locked');
      options.push(o);
      return {
        start: () => {
          fakeLedger.order.push('backups start');
          if (throwOnStart) throw new Error('C:\\secret\\backups is locked');
        },
        stop: () => {
          fakeLedger.order.push('backups stop');
          if (throwOnStop) throw new Error('C:\\secret\\backups is locked');
        },
      };
    };
    const begin = (over: Partial<CoreDeps> = {}): void => startWithLedger({ startLedgerBackups: seam, ...over });

    it('builds the schedule once, with the ledger, right after the ledger begins, and starts it once', () => {
      begin();
      init();
      expect(options).toHaveLength(1);
      expect(options[0]!.ledger.backUpDaily).toBeDefined();
      expect(fakeLedger.order.slice(0, 3)).toEqual(['ledger begin', 'backups start', 'live start']);
      init();
      expect(options).toHaveLength(1);
    });

    it('builds none when the ledger cannot be started', () => {
      fakeLedger.throwOnStart = true;
      begin();
      init();
      expect(diagnostics()).toContain('ledger: could not be started');
      expect(options).toEqual([]);
    });

    it('tells main one fixed line and keeps the ledger when the schedule cannot be built: the shutdown still stops the ledger', async () => {
      throwOnBuild = true;
      begin();
      init();
      expect(diagnostics().filter((d) => d === 'ledger: the daily backup could not be started')).toHaveLength(1);
      expect(diagnostics()).not.toContain('ledger: could not be started');
      expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
      expect(exit).not.toHaveBeenCalled();
      emit({ kind: 'fill', fill: FILL, raw: '{}' });
      expect(fakeLedger.records).toHaveLength(1); // the ledger still hears the fills
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
    });

    it('says the same, stops the schedule and goes on, when it cannot start', () => {
      throwOnStart = true;
      begin();
      init();
      expect(diagnostics().filter((d) => d === 'ledger: the daily backup could not be started')).toHaveLength(1);
      expect(fakeLedger.order).toContain('backups stop');
      expect(exit).not.toHaveBeenCalled();
    });

    it("stops the schedule once, synchronously, ahead of the ledger's stop, at shutdown; one that throws on stop is a fixed line", async () => {
      throwOnStop = true;
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'both answers');
      expect(fakeLedger.order.filter((x) => x === 'backups stop')).toHaveLength(1);
      expect(fakeLedger.order.indexOf('backups stop')).toBeLessThan(fakeLedger.order.indexOf('ledger stop'));
      expect(logs).toContain('the ledger backups could not be stopped cleanly');
      expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    });

    it('stops the schedule with the ledger when the private feed cannot be listened to, and not again at shutdown', async () => {
      fakeLive.throwOnPrivateListen = true;
      begin();
      init();
      expect(fakeLedger.order).toEqual(['ledger begin', 'backups start', 'live start', 'backups stop', 'ledger stop']);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLedger.order.filter((x) => x === 'backups stop')).toHaveLength(1);
    });
  });
});

// The hourly account-records reader and the year-end recorder (step 6b): built once with the REST client and the ledger, signing with the read key the
// core holds, stopped in the shutdown's synchronous step ahead of the ledger. Both are stand-ins (`ledger/account-records.test.ts`, `ledger/year-end.test.ts`).
describe('the account records and the year-end in the core', () => {
  let recordsOptions: Parameters<NonNullable<CoreDeps['startAccountRecords']>>[0][];
  let yearEndOptions: Parameters<NonNullable<CoreDeps['startYearEnd']>>[0][];
  let throwOnBuild: boolean;
  let throwOnStart: boolean;
  let throwOnStop: boolean;
  beforeEach(() => {
    recordsOptions = [];
    yearEndOptions = [];
    throwOnBuild = false;
    throwOnStart = false;
    throwOnStop = false;
  });
  const part = (name: string) => ({
    start: () => {
      fakeLedger.order.push(`${name} start`);
      if (throwOnStart) throw new Error('C:\\secret\\records.db is locked');
    },
    stop: () => {
      fakeLedger.order.push(`${name} stop`);
      if (throwOnStop) throw new Error('C:\\secret\\records.db is locked');
    },
  });
  const recordsSeam: NonNullable<CoreDeps['startAccountRecords']> = (o) => {
    if (throwOnBuild) throw new Error('C:\\secret\\records.db is locked');
    recordsOptions.push(o);
    return part('records');
  };
  const yearEndSeam: NonNullable<CoreDeps['startYearEnd']> = (o) => {
    if (throwOnBuild) throw new Error('C:\\secret\\records.db is locked');
    yearEndOptions.push(o);
    return part('year-end');
  };
  const begin = (over: Partial<CoreDeps> = {}): void => startWithLedger({ startAccountRecords: recordsSeam, startYearEnd: yearEndSeam, ...over });

  it('builds both at a good init with the REST client and the ledger, although the storage did not start, and starts each once', () => {
    begin();
    expect(recordsOptions).toEqual([]);
    init();
    expect(recordsOptions).toHaveLength(1);
    expect(yearEndOptions).toHaveLength(1);
    expect(recordsOptions[0]!.client).toBe(REST_CLIENT);
    expect(yearEndOptions[0]!.client).toBe(REST_CLIENT);
    expect(recordsOptions[0]!.ledger.record).toBeDefined();
    expect(yearEndOptions[0]!.ledger.record).toBeDefined();
    expect(fakeCatalog.starts).toEqual([]); // no storage: no catalog, but the REST client is built for the readers
    expect(fakeLedger.order.filter((x) => x.endsWith(' start'))).toEqual(['live start', 'records start', 'year-end start']);
    init(); // a second init is ignored
    expect(recordsOptions).toHaveLength(1);
    expect(yearEndOptions).toHaveLength(1);
  });

  it('builds neither without a ledger, and asks for no REST client then (no storage either)', () => {
    begin({ startLedger: undefined });
    init();
    expect(recordsOptions).toEqual([]);
    expect(yearEndOptions).toEqual([]);
    expect(fakeCatalog.restCalls).toEqual([]); // nothing needs the client: no storage and no ledger
  });

  it('builds neither when the REST client cannot be built', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(fakeCatalog.restCalls).toHaveLength(1);
    expect(recordsOptions).toEqual([]);
    expect(yearEndOptions).toEqual([]);
    expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
  });

  it('builds neither when the ledger was dropped for not hearing the private feed', () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(recordsOptions).toEqual([]);
    expect(yearEndOptions).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  it('gives both the read key the keys messages set: a key gives its auth, null gives none, and no key text is logged', () => {
    begin();
    init();
    const auths = [recordsOptions[0]!.auth, yearEndOptions[0]!.auth];
    for (const auth of auths) expect(auth()).toBeUndefined(); // no key yet
    control.deliver({ type: 'keys', read: READ });
    for (const auth of auths) expect(auth()?.keyId).toBe(READ.keyId);
    control.deliver({ type: 'keys', read: null });
    for (const auth of auths) expect(auth()).toBeUndefined();
    expect(JSON.stringify([logs, control.posted])).not.toContain('PRIVATE KEY');
  });

  it('tells main one fixed line for each, and goes on, when they cannot be built', () => {
    throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: account records could not be started')).toHaveLength(1);
    expect(diagnostics().filter((d) => d === 'ledger: the year-end values could not be started')).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    emit({ kind: 'fill', fill: FILL, raw: '{}' });
    expect(fakeLedger.records).toHaveLength(1); // the ledger goes on
  });

  it('says the same, stops each and goes on, when they cannot start', () => {
    throwOnStart = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: account records could not be started');
    expect(diagnostics()).toContain('ledger: the year-end values could not be started');
    expect(fakeLedger.order).toEqual(['ledger begin', 'live start', 'records start', 'records stop', 'year-end start', 'year-end stop']);
    expect(exit).not.toHaveBeenCalled();
  });

  it("stops both once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'both answers');
    expect(fakeLedger.order.filter((x) => x === 'records stop')).toHaveLength(1);
    expect(fakeLedger.order.filter((x) => x === 'year-end stop')).toHaveLength(1);
    expect(fakeLedger.order.indexOf('records stop')).toBeGreaterThan(fakeLedger.order.indexOf('live stopSync'));
    expect(fakeLedger.order.indexOf('records stop')).toBeLessThan(fakeLedger.order.indexOf('ledger stop'));
    expect(fakeLedger.order.indexOf('year-end stop')).toBeLessThan(fakeLedger.order.indexOf('ledger stop'));
  });

  it('answers the shutdown, with a fixed line for each, when they cannot be stopped', async () => {
    throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the account records could not be stopped cleanly');
    expect(logs).toContain('the year-end recorder could not be stopped cleanly');
    expect(fakeLedger.order.indexOf('ledger stop')).toBeGreaterThan(fakeLedger.order.indexOf('year-end stop'));
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });
});

// The fill catch-up (KaDesk's decision 48): built once, in a real run only, with the ledger and the order reads, and started; the private feed's fill-channel
// start and its possible misses ask it to recheck; it stops ahead of the ledger. A stand-in (`ledger/fill-catchup.test.ts` covers the real one).
describe('the fill catch-up in the core', () => {
  const FIXED_LINE = 'ledger: the fill check could not be started';
  let options: Parameters<NonNullable<CoreDeps['startFillCatchUp']>>[0][];
  let rechecks: number;
  let throwOnBuild: boolean;
  let throwOnStart: boolean;
  let throwOnStop: boolean;
  let throwOnRecheck: boolean;
  beforeEach(() => {
    options = [];
    rechecks = 0;
    throwOnBuild = false;
    throwOnStart = false;
    throwOnStop = false;
    throwOnRecheck = false;
  });
  const seam: NonNullable<CoreDeps['startFillCatchUp']> = (o) => {
    if (throwOnBuild) throw new Error('C:\\secret\\fills is locked');
    options.push(o);
    return {
      start: () => {
        fakeLedger.order.push('catchup start');
        if (throwOnStart) throw new Error('C:\\secret\\fills is locked');
      },
      recheck: () => {
        rechecks += 1;
        if (throwOnRecheck) throw new Error('C:\\secret\\fills is locked');
      },
      stop: () => {
        fakeLedger.order.push('catchup stop');
        if (throwOnStop) throw new Error('C:\\secret\\fills is locked');
      },
      stats: () => CATCH_UP_STATS,
    };
  };
  const ORDER_READS = { getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }) };
  const begin = (over: Partial<CoreDeps> = {}): void => startWithLedger({ startFillCatchUp: seam, createOrderClient: () => ORDER_READS as never, ...over });

  it('builds it once at a good init, with the ledger, the order reads as the fill reader, a log and the Kalshi clock, and starts it once', () => {
    begin();
    expect(options).toEqual([]);
    init();
    expect(options).toHaveLength(1);
    const o = options[0]!;
    expect(o.ledger.record).toBeDefined();
    expect(o.fills).toBe(ORDER_READS); // the order reads' own object, not a copy
    expect(typeof o.log).toBe('function');
    expect(o.kalshiNow!()).toBeUndefined(); // before the offset is measured
    expect(fakeLedger.order.filter((x) => x === 'catchup start')).toHaveLength(1);
    init(); // a second init is ignored
    expect(options).toHaveLength(1);
  });

  it('builds none in a simulated run, even once the simulated Kalshi arrives and the order reads are built', async () => {
    const SIMULATED = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
    fakeLive.simulatedRestImpl = async () => SIMULATED;
    let orderBuilds = 0;
    begin({
      createOrderClient: () => {
        orderBuilds += 1;
        return ORDER_READS as never;
      },
    });
    init({ synthetic: true });
    await until(() => orderBuilds === 1, 'the order reads');
    await settle();
    expect(options).toEqual([]);
    emit({ kind: 'stream-start', channel: 'fill' });
    expect(rechecks).toBe(0);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(options).toEqual([]);
  });

  it('builds none when the order reads cannot be built, and drops the feed events quietly', () => {
    begin({
      createOrderClient: () => {
        throw new Error('no order reads for KXSECRET-1');
      },
    });
    init();
    expect(options).toEqual([]);
    expect(logs).toContain('the order reads could not be set up');
    expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    expect(() => emit({ kind: 'stream-start', channel: 'fill' })).not.toThrow(); // the events are dropped quietly
  });

  describe("the private feed's recheck", () => {
    it("rechecks once at the start of the fill channel, and once for a missed message on it or on no known channel", () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'fill' });
      expect(rechecks).toBe(1);
      emit({ kind: 'missed', channel: 'fill', why: 'unreadable' });
      expect(rechecks).toBe(2);
      emit({ kind: 'missed', channel: undefined, why: 'unreadable' });
      expect(rechecks).toBe(3);
      expect(fakeLedger.records).toEqual([]); // none of these is a fill
    });

    it('does not recheck for the other channels or the other kinds of event', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'user_orders' });
      emit({ kind: 'missed', channel: 'user_orders', why: 'unreadable' });
      emit({ kind: 'stream-start', channel: 'order_group_updates' });
      emit({ kind: 'missed', channel: 'order_group_updates', why: 'unreadable' });
      emit({ kind: 'fill', fill: FILL, raw: '{}' });
      emit({ kind: 'order', order: {} });
      emit({ kind: 'group', update: {} });
      emit({ kind: 'state', state: 'live' });
      expect(rechecks).toBe(0);
      expect(fakeLedger.records).toHaveLength(1); // the fill still reached the ledger
    });

    it('swallows a throw from its recheck, and the next event still reaches it', () => {
      begin();
      init();
      const before = diagnostics();
      throwOnRecheck = true;
      expect(() => emit({ kind: 'stream-start', channel: 'fill' })).not.toThrow();
      expect(rechecks).toBe(1);
      expect(diagnostics()).toEqual(before);
      expect(exit).not.toHaveBeenCalled();
      throwOnRecheck = false;
      emit({ kind: 'missed', channel: 'fill', why: 'unreadable' });
      expect(rechecks).toBe(2);
    });
  });

  it("stops it once at shutdown, in the synchronous step ahead of the ledger's stop", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'both answers');
    expect(fakeLedger.order.filter((x) => x === 'catchup stop')).toHaveLength(1);
    expect(fakeLedger.order.indexOf('catchup stop')).toBeGreaterThan(fakeLedger.order.indexOf('live stopSync'));
    expect(fakeLedger.order.indexOf('catchup stop')).toBeLessThan(fakeLedger.order.indexOf('ledger stop'));
  });

  it('says one fixed line and goes on when the build throws, and does not try again', async () => {
    throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === FIXED_LINE)).toHaveLength(1); // tried once, whichever of the two build points reaches it
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(options).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
    expect(() => emit({ kind: 'stream-start', channel: 'fill' })).not.toThrow();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order).not.toContain('catchup stop');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
  });

  it('says the fixed line, stops it and goes on when its start throws; a stop that throws is a fixed line and the shutdown goes on', async () => {
    throwOnStart = true;
    throwOnStop = true;
    begin();
    init();
    expect(diagnostics()).toContain(FIXED_LINE);
    expect(logs).toContain('the fill check could not be stopped cleanly');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLedger.order.filter((x) => x === 'catchup stop')).toHaveLength(1);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'catchup stop')).toHaveLength(1); // not stopped twice
  });
});
