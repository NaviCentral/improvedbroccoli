// The core's control channel: its start, init, the data port, storage, the live module, the recorders, shutdown, the catalog and a press's stopping state (decision 48 split the rest out).
// The module mocks and their probes: first, so they register before the core's modules load (see the module).
import { accountProbe, auditProbe, probabilitiesProbe, shutdownProbe, storeProbe } from './test-support/core-control-mocks';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import { CAPS_LIFT_MS, DEFAULT_SETTINGS, type CoreToMain } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEED_GAP_FLOOR_MS, FILL_TIME_TRUST_MS, startCore, type CoreDeps, type LedgerServiceLike } from './core-control';
import { ClockOffset } from './kalshi/clock-offset';
import { parseExactDecimal } from './kalshi/decimal';
import { syntheticEvent, syntheticMarket, syntheticSeries } from './kalshi/fixtures';
import { parseEventWithMarkets, parseSeries } from './kalshi/parse';
import type { RestLine } from './kalshi/rest-recorder';
import { SYNTHETIC_BASE_URL, type SyntheticKalshi } from './kalshi/synthetic';
import { Priority, TokenBucket } from './kalshi/rate-limiter';
import { QUIT_WAIT_MS } from './kill-switch/sweep';
import type { OrderStepInput } from './ledger/types';
import type { BookForOrders, PrivateEvent } from './live-wiring';
import { attachPort, CATCH_UP_STATS, coreDeps, FakeControl, FakePort, initMessage, until } from './test-support/core-control-harness';
import { useTempDir } from './test-support/temp-dir';
import {
  makeFakeAccountView,
  makeFakeCatalog,
  makeFakeFlip,
  makeFakeGateway,
  makeFakeKeeper,
  makeFakeLive,
  makeFakeOneClose,
  makeFakeOrders,
  makeFakeSweep,
  makeFakeTicket,
  MARKET_READS,
  ORDER_CLIENT,
  REST_CLIENT,
  REST_LIMITER,
  type FakeAccountView,
  type FakeCatalog,
  type FakeFlip,
  type FakeGateway,
  type FakeKeeper,
  type FakeLive,
  type FakeOneClose,
  type FakeOrders,
  type FakeSweep,
  type FakeTicket,
} from './test-support/core-control-fakes';

const tmp = useTempDir('improvedbroccoli-core-');
let fakeLive: FakeLive;
let fakeCatalog: FakeCatalog;
let fakeOrders: FakeOrders;
let fakeKeeper: FakeKeeper;
let fakeGateway: FakeGateway;
let fakeFlip: FakeFlip;
let fakeOneClose: FakeOneClose;
let fakeTicket: FakeTicket;
let fakeAccountView: FakeAccountView;
let fakeSweep: FakeSweep;
let control: FakeControl;
let logs: string[];
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;

beforeEach(() => {
  control = new FakeControl();
  fakeLive = makeFakeLive();
  fakeCatalog = makeFakeCatalog();
  fakeOrders = makeFakeOrders();
  fakeKeeper = makeFakeKeeper();
  fakeGateway = makeFakeGateway();
  fakeFlip = makeFakeFlip();
  fakeOneClose = makeFakeOneClose();
  fakeTicket = makeFakeTicket();
  fakeAccountView = makeFakeAccountView();
  fakeSweep = makeFakeSweep();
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
  // The harness's inert stand-ins, with this file's recording fakes over them: the block that checks a part's wiring reads its fake.
  startCore(
    coreDeps(
      { control, exit, logs },
      {
        startLive: fakeLive.start,
        createKalshiRest: fakeCatalog.createRest,
        startCatalog: fakeCatalog.start,
        // Neither the real order client nor its write queue runs here: their own tests cover them.
        createOrderClient: fakeOrders.createClient,
        createPriorityWriter: fakeOrders.createWriter,
        // The block "the order group's keeper" checks the wiring.
        createGroupKeepers: fakeKeeper.create,
        // The block "the order gateway (step 9a)" checks the wiring.
        createGateway: fakeGateway.create,
        // The block "the never-flip guard (step 9d-iii)" checks the wiring.
        createFlipGuard: fakeFlip.create,
        // The block "the one-action Close (step 9e-iii)" checks the wiring.
        createOneActionClose: fakeOneClose.create,
        // The block "the ticket service (ticket-i)" checks the wiring.
        createTicketService: fakeTicket.create,
        // The block "the account view (step 14)" checks the wiring.
        createAccountView: fakeAccountView.create,
        // The block "the kill switch's sweep (step 9d-ii)" checks the wiring.
        createSweep: fakeSweep.create,
        ...over,
      },
    ),
  );
}

const init = (over: Record<string, unknown> = {}) => control.deliver(initMessage(tmp.dir, over));
/** Main's press of the kill switch (decision 43), and its end: the press's id, 1 unless a test names another. */
const kill = (id: unknown = 1): void => control.deliver({ type: 'kill', id });
const killOver = (id: unknown = 1): void => control.deliver({ type: 'kill-over', id });

const attach = (): FakePort => attachPort(control);

describe('the core starting', () => {
  it('says ready with its pid, once', () => {
    start();
    expect(control.posted).toEqual([{ type: 'ready', pid: 777 }]);
  });

  it('answers a ping with a pong carrying the same id', () => {
    start();
    control.deliver({ type: 'ping', id: 5 });
    expect(control.posted.at(-1)).toEqual({ type: 'pong', id: 5 });
  });

  it('ignores a message that is not an object, an unknown type, and the keys and resume messages', () => {
    start();
    control.deliver(null);
    control.deliver('ping');
    control.deliver({ type: 'surprise' });
    control.deliver({ type: 'keys', read: null });
    control.deliver({ type: 'resume' });
    expect(control.posted).toEqual([{ type: 'ready', pid: 777 }]);
  });

  it('reports the heartbeat as diagnostics only when asked for', async () => {
    vi.useFakeTimers();
    start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(control.count('diagnostic')).toBe(0);
    const again = new FakeControl();
    startCore({ control: again, parentPid: 1, exit, heartbeat: true, log: () => undefined, parentProbe: () => undefined, parentWatchMs: 60_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    const line = again.posted.find((m) => m.type === 'diagnostic');
    expect(line).toMatchObject({ type: 'diagnostic', detail: expect.stringContaining('heartbeat: ') });
    again.deliver({ type: 'shutdown' });
    await vi.advanceTimersByTimeAsync(10);
  });
});

describe('init and the owner\'s files', () => {
  it.each([
    ['an unknown environment', { environment: 'staging' }],
    ['the demo environment, which improvedbroccoli does not run', { environment: 'demo' }],
    ['no environment', { environment: undefined }],
    ['an empty data folder', { dataDir: '' }],
    ['a data folder that is not text', { dataDir: 7 }],
    ['a data folder that is not absolute', { dataDir: path.join('relative', 'folder') }],
    ['a synthetic flag that is not a boolean', { synthetic: 1 }],
    ['no synthetic flag', { synthetic: undefined }],
  ])('starts nothing for %s, says so without the values, and ends the core with 1', async (_name, over) => {
    start();
    init(over);
    const diag = control.posted.find((m) => m.type === 'diagnostic');
    expect(diag).toEqual({ type: 'diagnostic', detail: 'init refused: a field of the init message is not valid' });
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    // A later init does not repair it: the first one decides.
    init();
    expect(logs.some((l) => l.startsWith('init:'))).toBe(false);
    expect(logs).toContain('init ignored: already decided');
    expect(exit).toHaveBeenCalledTimes(1);
    const port = attach();
    port.send({ type: 'settings-load', id: 1 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'settings are not available yet' });
    expect(readdirSync(tmp.dir)).toEqual([]);
  });

  it('answers a settings request before init with an error, and after init with the settings', async () => {
    start();
    const port = attach();
    port.send({ type: 'settings-load', id: 1 });
    expect(await port.reply(1)).toMatchObject({ type: 'error', id: 1 });
    init(); // the channel was attached first: its getters see the files once they exist
    port.send({ type: 'settings-load', id: 2 });
    expect(await port.reply(2)).toEqual({ type: 'settings', id: 2, settings: DEFAULT_SETTINGS });
    expect(port.started).toBe(true);
  });

  it('keeps the watchlists and the followed series in the environment\'s folder, not the data folder', async () => {
    start();
    init({ environment: 'production' });
    const port = attach();
    port.send({ type: 'watchlist-create', id: 2, name: 'Games' });
    expect(await port.reply(2)).toMatchObject({ type: 'watchlists', id: 2 });
    port.send({ type: 'followed-set', id: 3, seriesTicker: 'KXSYNBUSY', follow: true });
    expect(await port.reply(3)).toMatchObject({ type: 'followed', id: 3 });

    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'production', 'followed-series.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'watchlists.json'))).toBe(false);
  });

  it('prints the lines sent just before the core ends on its own console (logLocal) and not through the log that goes to main', async () => {
    const local: string[] = [];
    probabilitiesProbe.failSetup = true;
    start({ logLocal: (line) => local.push(line) });
    init();
    expect(local).toEqual(['init failed: the saved files could not be set up']);
    expect(logs).not.toContain('init failed: the saved files could not be set up');
    probabilitiesProbe.failSetup = false;
  });

  it('ends the core with 1 and says so when the files cannot be set up, and serves nothing after', async () => {
    probabilitiesProbe.failSetup = true;
    start();
    init();
    expect(control.posted.find((m) => m.type === 'diagnostic')).toEqual({ type: 'diagnostic', detail: 'init failed: the saved files could not be set up' });
    expect(logs).toContain('init failed: the saved files could not be set up'); // logLocal defaults to log
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.some((l) => l.startsWith('init:'))).toBe(false);
    probabilitiesProbe.failSetup = false;
    init(); // the failure is final too
    expect(logs).toContain('init ignored: already decided');
    const port = attach();
    port.send({ type: 'settings-load', id: 1 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'settings are not available yet' });
  });

  it('ignores a second init, so the environment never changes during a run', async () => {
    start();
    init({ environment: 'production' });
    init({ environment: 'demo' });
    expect(exit).not.toHaveBeenCalled();
    expect(logs).toContain('init ignored: already decided');
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
    await port.reply(1);
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'demo'))).toBe(false);
    expect(logs.filter((l) => l.startsWith('init:'))).toEqual(['init: production']);
  });

  it('answers a request that needs the storage worker with the channel\'s own error', async () => {
    start();
    init();
    const port = attach();
    port.send({ type: 'search', id: 1, text: 'abc', limit: 5 });
    expect(await port.reply(1)).toMatchObject({ type: 'error', id: 1 });
  });

  it('hands the data channel the perp reads, built once for the run on their own client, whose list is read at once (the chart phase)', async () => {
    const asked: unknown[] = [];
    const get = async (path: string) => (asked.push(path), path.endsWith('/orderbook') ? { orderbook: { bids: [['0.500000', '1.00']], asks: [] } } : { markets: [] });
    start({ createPerpsRest: (o) => (asked.push({ ...o, log: undefined }), { client: { get } as never, limiter: {} as never }) });
    init();
    const port = attach();
    port.send({ type: 'perp-book', id: 1, ticker: 'KXBTCPERP' });
    expect(await port.reply(1)).toEqual({ type: 'perp-book-result', id: 1, book: { bids: [[500_000, 100]], asks: [] }, error: null });
    expect(asked).toEqual([
      { environment: 'production', synthetic: false, signNow: expect.any(Function), log: undefined },
      '/margin/markets',
      '/margin/markets/KXBTCPERP/orderbook',
    ]);
  });
});

describe('the perps account check (decision 32)', () => {
  // A real key: the account keys load the signer, which the margin reads sign with.
  const KEY_ID = 'perps-read-key';
  const PEM = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('reads the margin account only once a read key comes, signed with it, logs the fixed lines, and reads again at each keys message', async () => {
    const asked: Array<{ path: string; keyId: string | undefined }> = [];
    const answers: Record<string, unknown> = {
      '/margin/enabled': { enabled: true },
      '/account/limits/perps': { usage_tier: 'basic', read: { refill_rate: 400, bucket_capacity: 400 }, write: { refill_rate: 200, bucket_capacity: 200 }, grants: [] },
      '/margin/fee_tiers': { maker_fee_rates: { KXBTCPERP: 0.0005, KXETHPERP: 0.0005 }, taker_fee_rates: { KXBTCPERP: 0.0012, KXETHPERP: 0.0012 } },
    };
    const get = async (path: string, _q?: unknown, _p?: unknown, auth?: { keyId: string }) => {
      if (!(path in answers)) return { markets: [] };
      asked.push({ path, keyId: auth?.keyId });
      return answers[path];
    };
    start({ createPerpsRest: () => ({ client: { get } as never, limiter: {} as never }) });
    init();
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toEqual([]); // no read key yet: nothing is signed or read
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    await until(() => logs.includes('perps: fee rates are read for KXBTCPERP and KXETHPERP'), 'the account check');
    expect(logs).toContain('perps: margin is on for the account');
    expect(logs).toContain('perps: the perps API tier is basic (400 read and 200 write tokens a second)');
    expect(asked).toEqual([
      { path: '/margin/enabled', keyId: KEY_ID },
      { path: '/account/limits/perps', keyId: KEY_ID },
      { path: '/margin/fee_tiers', keyId: KEY_ID },
    ]);
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    await until(() => asked.length === 6, 'the second run');
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });
  it('builds no margin feed in a simulated run, which would reach Kalshi with the read key', async () => {
    let feeds = 0;
    let perpReads = 0;
    start({
      createPerpsRest: () => ((perpReads += 1), { client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }),
      createMarginFeed: (() => ((feeds += 1), { setKey: () => undefined, stop: () => undefined })) as never,
    });
    init({ synthetic: true });
    await until(() => perpReads === 1, 'the perp reads, built on the simulated Kalshi');
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    await new Promise((r) => setTimeout(r, 20));
    expect(feeds).toBe(0);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('gives the margin feed the read key and each later one, logs only fixed phrases from it, and stops it at the shutdown', async () => {
    const keys: Array<string | null> = [];
    let stops = 0;
    let opts: Record<string, any> = {};
    start({
      createMarginFeed: ((o: Record<string, any>) => {
        opts = o;
        return { setKey: (k: { keyId: string } | null) => void keys.push(k?.keyId ?? null), stop: () => void (stops += 1) };
      }) as never,
    });
    init();
    await new Promise((r) => setTimeout(r, 20));
    expect(keys).toEqual([null]); // built at the start, before any key: it waits
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    control.deliver({ type: 'keys', read: null });
    expect(keys).toEqual([null, KEY_ID, null]);
    opts.onFill({ ticker: 'SECRETTICKER' }, 'SECRET raw');
    opts.onOrder({ ticker: 'SECRETTICKER' });
    opts.onState('live', 'connected, the account channels are subscribed');
    expect(logs).toContain('perps feed: a fill');
    expect(logs).toContain('perps feed live: connected, the account channels are subscribed');
    expect(logs.filter((l) => l.includes('SECRET'))).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stops).toBe(1);
  });
});

describe('the data port', () => {
  it('a new port closes the old channel: the old page gets no more answers, the new one does', async () => {
    start();
    init();
    const first = attach();
    first.send({ type: 'settings-load', id: 1 });
    await first.reply(1);
    const second = attach();
    first.send({ type: 'settings-load', id: 2 });
    second.send({ type: 'settings-load', id: 3 });
    await second.reply(3);
    await new Promise((r) => setTimeout(r, 20));
    expect(first.posted.filter((m) => 'id' in m && m.id === 2)).toEqual([]);
    // the old port's message must not reach the new channel either (without the guard, the new port would answer id 2)
    expect(second.posted.filter((m) => 'id' in m && m.id === 2)).toEqual([]);
    expect(second.started).toBe(true);
  });

  it('closes the port it replaces, and still works when closing it throws', async () => {
    start();
    init();
    const first = attach();
    first.throwOnClose = true;
    const second = attach();
    expect(first.closeCalls).toBe(1);
    expect(second.closeCalls).toBe(0);
    second.send({ type: 'settings-load', id: 1 });
    expect((await second.reply(1)).type).toBe('settings');
  });

  it('a port that closes ends its channel', async () => {
    start();
    init();
    const port = attach();
    port.closed();
    port.send({ type: 'settings-load', id: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(port.posted).toEqual([]);
  });

  it('ignores an attach message that carries no port', () => {
    start();
    control.deliver({ type: 'attach-data-port' });
    expect(control.posted).toEqual([{ type: 'ready', pid: 777 }]);
  });

  it('logs the first 10 dropped messages with their reasons made safe, and counts the rest', async () => {
    start();
    init();
    const port = attach();
    for (let i = 0; i < 15; i += 1) port.send({ type: 'no-such-request\n', id: i });
    // Waits for the lines rather than reading them at once: under a loaded full run the port's messages may not all be handled yet.
    await until(() => logs.filter((l) => l.startsWith('dropped a data-channel message')).length >= 10, 'the dropped lines');
    const dropped = logs.filter((l) => l.startsWith('dropped a data-channel message'));
    expect(dropped).toHaveLength(10);
    expect(dropped.every((l) => !l.includes('\n'))).toBe(true);
  });

  it('says at shutdown how many messages were dropped in all, and says nothing when none were', async () => {
    start();
    init();
    const port = attach();
    for (let i = 0; i < 15; i += 1) port.send({ type: 'no-such-request', id: i });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('dropped 15 data messages in all');

    const quiet = new FakeControl();
    const quietLogs: string[] = [];
    startCore({ control: quiet, parentPid: 1, exit, heartbeat: false, log: (l) => quietLogs.push(l), parentProbe: () => undefined, parentWatchMs: 60_000 });
    quiet.deliver({ type: 'shutdown' });
    await until(() => quiet.count('shutdown-complete') === 1, 'the quiet answer');
    expect(quietLogs.some((l) => l.startsWith('dropped '))).toBe(false);
  });

  it("keeps the owner's data out of every log line", async () => {
    start();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'ZZSECRETNAME' });
    port.send({ type: 'followed-set', id: 2, seriesTicker: 'KXZZSECRETSERIES', follow: true });
    port.send({ type: 'search', id: 3, text: 'ZZSECRETSEARCH', limit: 5 });
    port.send({ type: 'settings-load', id: 'ZZSECRETID' });
    port.send({ type: 'watchlist-create', id: 4, name: { ZZSECRETKEY: 1 } });
    port.send({ type: 'no-such-request', id: 5, name: 'ZZSECRETNAME' }); // an unknown type is named in the log by design (cut to 30 characters), so it carries no secret here
    port.send({ type: 'followed-set', id: 'ZZSECRETSERIESID', seriesTicker: 'KXZZSECRETSERIES', follow: 'ZZSECRETFLAG' });
    await port.reply(1);
    await port.reply(2);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.filter((l) => l.includes('ZZSECRET'))).toEqual([]);
  });
});

// The storage the core starts at `init` (docs/stopping.md). A stand-in for `startStorage` is handed in, so no
// worker starts here: the storage's own tests cover the worker, and storage-wiring.test.ts the wiring.
describe('the market-data storage', () => {
  type StartOptions = Parameters<NonNullable<CoreDeps['startStorage']>>[0];
  let started: StartOptions[];
  let stops: number; // calls of the handle's stop
  let stopRuns: number; // times the stop's work began (the real handle runs it once however often it is called)
  let stopped: boolean;
  let stopImpl: () => Promise<void>;
  beforeEach(() => {
    started = [];
    stops = 0;
    stopRuns = 0;
    stopped = false;
    stopImpl = async () => {
      await new Promise<void>((r) => setTimeout(r, 50));
      stopped = true;
    };
  });
  const fake: NonNullable<CoreDeps['startStorage']> = (o) => {
    started.push(o);
    let pending: Promise<void> | undefined;
    return {
      service: {} as never,
      stop: () => {
        stops += 1;
        return (pending ??= (stopRuns += 1, stopImpl()));
      },
    };
  };
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fake, ...over });

  it("starts the storage with the init's environment and the shared data folder", () => {
    const environment = 'production' as const;
    startWithStorage();
    expect(started).toEqual([]); // not before init
    init({ environment });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ environment, dataDir: tmp.dir, workerPath: 'storage-worker.cjs' });
  });

  it('starts nothing without a worker path', () => {
    start({ startStorage: fake });
    init();
    expect(started).toEqual([]);
  });

  it('starts nothing for a refused init', () => {
    startWithStorage();
    init({ environment: 'staging' });
    expect(started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts nothing when the saved files could not be set up', () => {
    probabilitiesProbe.failSetup = true;
    startWithStorage();
    init();
    expect(started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts it once: a second init is ignored', () => {
    startWithStorage();
    init({ environment: 'production' });
    init({ environment: 'demo' });
    expect(started).toHaveLength(1);
    expect(started[0]!.environment).toBe('production');
  });

  it('starts nothing for an init that arrives once the shutdown began', async () => {
    startWithStorage();
    control.deliver({ type: 'shutdown' });
    init();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(started).toEqual([]);
    expect(stops).toBe(0);
  });

  it('goes on when the storage cannot be started: says so without the error, and the shutdown still answers', async () => {
    startWithStorage({
      startStorage: () => {
        throw new Error('C:\\Users\\someone\\secret\\marketdata.db is locked');
      },
    });
    init();
    expect(exit).not.toHaveBeenCalled();
    expect(control.posted).toContainEqual({ type: 'storage', ok: false, detail: 'storage could not be started' });
    expect(logs.filter((l) => l.includes('secret'))).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('stops the storage at shutdown, once however often it is asked, and the answer waits for it', async () => {
    startWithStorage();
    init();
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'both answers');
    expect(stops).toBe(1);
    expect(stopped).toBe(true);
  });

  it('stops nothing at shutdown when no storage was started', async () => {
    startWithStorage();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stops).toBe(0);
  });

  it("completes the shutdown, with the owner's files saved, within the bound while the storage's stop hangs", async () => {
    stopImpl = () => new Promise<void>(() => undefined);
    startWithStorage();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
    const t0 = Date.now();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer', 8000);
    expect(stops).toBe(1);
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
  }, 12_000);

  it('hands the wiring exactly the worker path the core was given', () => {
    startWithStorage({ storageWorkerPath: path.join(path.sep, 'app', 'resources', 'storage-worker.cjs') });
    init();
    expect(started[0]!.workerPath).toBe(path.join(path.sep, 'app', 'resources', 'storage-worker.cjs'));
  });

  it('stops the recorder to its end before it begins to stop the storage', async () => {
    const order: string[] = [];
    stopImpl = async () => {
      order.push('storage stop begins');
      await new Promise<void>((r) => setTimeout(r, 10));
      order.push('storage stop ends');
    };
    startWithStorage({
      stopRecorder: async () => {
        order.push('recorder stop begins');
        await new Promise<void>((r) => setTimeout(r, 40));
        order.push('recorder stop ends');
      },
    });
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(order).toEqual(['recorder stop begins', 'recorder stop ends', 'storage stop begins', 'storage stop ends']);
  });

  it('still stops the storage when the recorder cannot be stopped cleanly', async () => {
    startWithStorage({
      stopRecorder: async () => {
        throw new Error('recorder failed');
      },
    });
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stops).toBe(1);
    expect(logs).toContain('the recorder could not be stopped cleanly');
  });

  it('stops a storage that was started when a later step of init throws, and the shutdown waits for that same stop', async () => {
    probabilitiesProbe.throwOnStart = true;
    startWithStorage();
    init();
    expect(started).toHaveLength(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(stopRuns).toBe(1); // stopped at once, not left to a shutdown that may never come
    expect(stopped).toBe(false); // (its work takes a while)
    // The owner's files are not set up, yet the shutdown still waits for the storage's stop to end.
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(stopped).toBe(true);
    expect(stopRuns).toBe(1);
  });

  it('hands the wiring the means to tell main', () => {
    startWithStorage({
      startStorage: (o) => {
        o.toMain({ type: 'storage', ok: true, detail: 'storage writer ready' });
        return fake(o);
      },
    });
    init();
    expect(control.posted).toContainEqual({ type: 'storage', ok: true, detail: 'storage writer ready' });
  });
});

// The live module the core starts at `init` (the plan's live feed, part 4b): a stand-in is handed in through the `startLive` seam.
describe('the live module', () => {
  const PEM = '-----BEGIN PRIVATE KEY-----\nZZSECRETPEMBODY\n-----END PRIVATE KEY-----';
  const KEY_ID = 'ZZSECRETKEYID-0000-1111';

  it("starts with the init's environment, the shared data folder and the synthetic flag, and not before init", () => {
    const environment = 'production' as const;
    start();
    expect(fakeLive.started).toEqual([]);
    init({ environment, synthetic: true });
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLive.started[0]).toMatchObject({ environment, dataDir: tmp.dir, synthetic: true });
    expect(typeof fakeLive.started[0]!.log).toBe('function');
    expect(typeof fakeLive.started[0]!.toMain).toBe('function');
  });

  it('passes a synthetic flag of false as false', () => {
    start();
    init({ synthetic: false });
    expect(fakeLive.started[0]!.synthetic).toBe(false);
  });

  it('hands the module the means to tell main', () => {
    start();
    init();
    fakeLive.started[0]!.toMain({ type: 'diagnostic', detail: 'from live' });
    expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'from live' });
  });

  it('starts nothing for a refused init', () => {
    start();
    init({ environment: 'staging' });
    expect(fakeLive.started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts nothing when the saved files could not be set up', () => {
    probabilitiesProbe.failSetup = true;
    start();
    init();
    expect(fakeLive.started).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("starts nothing when the owner's probabilities store cannot start, so a failed init never starts the raw recorder", async () => {
    probabilitiesProbe.throwOnStart = true;
    start();
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(fakeLive.started).toEqual([]);
    expect(fakeLive.calls).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLive.calls).toEqual([]);
  });

  it('starts nothing for an init that arrives once the shutdown began', async () => {
    start();
    control.deliver({ type: 'shutdown' });
    init();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLive.started).toEqual([]);
    expect(fakeLive.calls).toEqual([]);
  });

  it('starts once: a second init is ignored', () => {
    start();
    init({ environment: 'production' });
    init({ environment: 'demo' });
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLive.started[0]!.environment).toBe('production');
  });

  it('goes on when the module cannot start: says so without the error, serves no live data, and the shutdown still answers', async () => {
    fakeLive.failStart = true;
    start();
    init();
    expect(exit).not.toHaveBeenCalled();
    expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'the live feed could not be started' });
    expect(logs.filter((l) => l.includes('secret'))).toEqual([]);
    expect(JSON.stringify(control.posted)).not.toContain('secret');
    control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: PEM } });
    control.deliver({ type: 'resume' });
    const port = attach();
    port.send({ type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'live data is not available' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLive.calls).toEqual([]);
  });

  describe('keys and resume', () => {
    const read = { keyId: KEY_ID, pem: PEM };

    it('ignores keys and resume before init', () => {
      start();
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).toEqual([]);
    });

    it('ignores keys and resume after a refused init', () => {
      start();
      init({ environment: 'staging' });
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).toEqual([]);
    });

    it('ignores keys and resume after an init that failed, although the module had started', () => {
      fakeLive.throwOnFeedListen = true;
      start();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(fakeLive.started).toHaveLength(1);
      fakeLive.calls.length = 0;
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).not.toContain('setReadKey');
      expect(fakeLive.calls).not.toContain('resume');
    });

    it('hands exactly the read field of keys to the module after a good init, and null as null', () => {
      start();
      init();
      const msg = { type: 'keys', read };
      control.deliver(msg);
      expect(fakeLive.readKeys).toHaveLength(1);
      expect(fakeLive.readKeys[0]).toBe(read);
      control.deliver({ type: 'keys', read: null });
      expect(fakeLive.readKeys[1]).toBeNull();
    });

    it('resumes the feed after a good init', () => {
      start();
      init();
      control.deliver({ type: 'resume' });
      control.deliver({ type: 'resume' });
      expect(fakeLive.calls).toEqual(['resume', 'resume']);
    });

    it('ignores keys and resume once the shutdown began', async () => {
      start();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'resume' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).not.toContain('setReadKey');
      expect(fakeLive.calls).not.toContain('resume');
    });

    it('keeps the key out of every log line and every message to main', async () => {
      start();
      init();
      control.deliver({ type: 'keys', read });
      control.deliver({ type: 'keys', read: { keyId: KEY_ID, pem: 42 } });
      control.deliver({ type: 'resume' });
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const all = JSON.stringify([logs, control.posted]);
      expect(all).not.toContain('ZZSECRET');
      expect(all).not.toContain('PRIVATE KEY');
    });

    it('keeps the key out of the log when the module throws on it', () => {
      fakeLive.throwOnSetReadKey = true;
      start();
      init();
      control.deliver({ type: 'keys', read });
      expect(logs).toContain('a control message failed: keys');
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });
  });

  describe('the data channel gets the hub', () => {
    it('for a port that attached after init', async () => {
      start();
      init();
      expect(fakeLive.feedListeners).toBe(0);
      const port = attach();
      expect(fakeLive.feedListeners).toBe(1); // the channel built with the hub listens for the feed's state
      port.send({ type: 'live-subscribe', id: 4, ticker: 'KXTEST', periodMinutes: 60, book: false });
      await until(() => fakeLive.hubSubscribes.includes(4), 'the hub subscribe');
    });

    it('for a port that attached before init: it is served by the hub once init comes', async () => {
      start();
      const port = attach();
      port.send({ type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false });
      expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'live data is not available' }); // no hub yet
      expect(fakeLive.feedListeners).toBe(0);
      init();
      expect(fakeLive.feedListeners).toBe(1);
      port.send({ type: 'live-subscribe', id: 2, ticker: 'KXTEST', periodMinutes: 60, book: false });
      await until(() => fakeLive.hubSubscribes.includes(2), 'the hub subscribe');
      // and the page still gets its owner's files from the same port
      port.send({ type: 'settings-load', id: 3 });
      expect((await port.reply(3)).type).toBe('settings');
    });

    it('builds the channel again at init, and the port closing ends the new one', async () => {
      start();
      const port = attach();
      init();
      expect(fakeLive.feedListeners).toBe(1); // the first channel had no hub, so only the new one listens
      port.closed(); // the page's port closes: the channel built at init ends with it
      expect(fakeLive.feedListenersEnded).toBe(1);
      port.send({ type: 'settings-load', id: 1 });
      await new Promise((r) => setTimeout(r, 20));
      expect(port.posted).toEqual([]);
    });

    it('a port that closed before init gets no channel built on it at init', async () => {
      start();
      const port = attach();
      port.closed();
      init();
      expect(fakeLive.feedListeners).toBe(0); // no channel with the hub was built on the dead port
      port.send({ type: 'settings-load', id: 1 });
      await new Promise((r) => setTimeout(r, 20));
      expect(port.posted).toEqual([]);
      // a page that attaches afterwards is served as usual
      const next = attach();
      next.send({ type: 'settings-load', id: 2 });
      expect((await next.reply(2)).type).toBe('settings');
      expect(fakeLive.feedListeners).toBe(1);
    });

    it('a late close of a replaced port leaves the new channel working', async () => {
      start();
      init();
      const first = attach();
      const second = attach();
      first.closed();
      second.send({ type: 'settings-load', id: 1 });
      expect((await second.reply(1)).type).toBe('settings');
    });

    it('gives no hub for a refused init', async () => {
      start();
      init({ environment: 'staging' });
      const port = attach();
      expect(fakeLive.feedListeners).toBe(0);
      port.send({ type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false });
      expect(await port.reply(1)).toMatchObject({ type: 'error', id: 1 });
      expect(fakeLive.hubSubscribes).toEqual([]);
    });
  });

  describe('at shutdown', () => {
    it('stops the feed in the synchronous step, once however often it is asked, then awaits the stop within the bound', async () => {
      let stopEnded = false;
      fakeLive.stopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 50));
        stopEnded = true;
      };
      start();
      init();
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      await port.reply(1);
      control.deliver({ type: 'shutdown' });
      // the synchronous step has run by the time the shutdown call returns, before any await
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'both answers');
      expect(stopEnded).toBe(true);
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']);
    });

    it('stops the feed before the channel closes', async () => {
      start();
      init();
      attach();
      control.deliver({ type: 'shutdown' });
      expect(fakeLive.endedAtStopSync).toBe(0); // the channel's feed listener was still there
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.feedListenersEnded).toBe(1); // and it ended after
    });

    it('still closes the channel and stops the module when stopSync throws', async () => {
      fakeLive.throwOnStopSync = true;
      start();
      init();
      const port = attach();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']);
      expect(logs).toContain('the live feed could not be stopped cleanly');
      port.send({ type: 'settings-load', id: 1 });
      await new Promise((r) => setTimeout(r, 20));
      expect(port.posted).toEqual([]);
    });

    it('still answers when stop rejects', async () => {
      fakeLive.stopImpl = () => Promise.reject(new Error('flush failed'));
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the live module could not be stopped cleanly');
    });

    it("completes the shutdown, with the owner's files saved, within the bound while the live stop hangs", async () => {
      shutdownProbe.timeoutMs = 1000; // the bound's own length is tested with the storage's stop (above) and in shutdown.test.ts
      fakeLive.stopImpl = () => new Promise<void>(() => undefined);
      start();
      init();
      const port = attach();
      port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
    });

    it("does not let a hanging live stop hold up the storage's stop", async () => {
      shutdownProbe.timeoutMs = 300;
      let storageStops = 0;
      start({
        storageWorkerPath: 'storage-worker.cjs',
        startStorage: () => ({
          service: {} as never,
          stop: () => {
            storageStops += 1;
            return Promise.resolve();
          },
        }),
      });
      fakeLive.stopImpl = () => new Promise<void>(() => undefined);
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => storageStops === 1, 'the storage stop');
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000); // the bound ends the wait for the live stop
    });

    it('stops nothing when init never came', async () => {
      start();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).toEqual([]);
    });

    // Where the answer stands against the end of a slow live stop: recorded as the order of two events, so it doesn't rest on timing luck.
    function recordOrder(): string[] {
      const order: string[] = [];
      const post = control.postMessage.bind(control);
      control.postMessage = (m) => {
        if (m.type === 'shutdown-complete') order.push('answer');
        post(m);
      };
      fakeLive.stopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 200));
        order.push('live stop ends');
      };
      return order;
    }

    it("the answer waits for a slow live stop, with the owner's files set up", async () => {
      const order = recordOrder();
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['live stop ends', 'answer']);
    });

    it("the answer waits for a slow live stop, with no owner's files (a failed init), and within the bound", async () => {
      const order = recordOrder();
      fakeLive.throwOnFeedListen = true;
      start();
      attach(); // its channel is built again at init, with the hub, and that throws: no files, but the module had started
      init();
      expect(exit).toHaveBeenCalledWith(1);
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['live stop ends', 'answer']);
      expect(Date.now() - t0).toBeLessThan(3000);
    });

    it('stops a module that started when a later step of init throws, and the shutdown shares those stops', async () => {
      fakeLive.throwOnFeedListen = true;
      start();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']); // at once, not left to a shutdown that may never come
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.calls).toEqual(['stopSync', 'stop']); // and not twice
    });
  });
});

// The derived recorder's side of the core (the plan's live feed, part 5b): what the live module is given and told, and how the recorder stops
// ahead of the storage. The live module and the storage are stand-ins.
describe('the derived recorder', () => {
  type StartOptions = Parameters<NonNullable<CoreDeps['startStorage']>>[0];
  const API = { sentinel: 'the store api' };
  let storageStarts: StartOptions[];
  let order: string[];
  let storageStopImpl: () => Promise<void>;
  beforeEach(() => {
    storageStarts = [];
    order = [];
    storageStopImpl = async () => undefined;
  });
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = (o) => {
    storageStarts.push(o);
    return {
      service: { api: API } as never,
      stop: () => {
        order.push('storage stop begins');
        return storageStopImpl().then(() => {
          order.push('storage stop ends');
        });
      },
    };
  };
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, ...over });
  const writerReady = (): void => storageStarts[0]!.onWriterReady!();
  const seedWatchlists = (lists: { name: string; items: { ticker: string; record: boolean }[] }[]): void => {
    mkdirSync(path.join(tmp.dir, 'production'), { recursive: true });
    writeFileSync(path.join(tmp.dir, 'production', 'watchlists.json'), JSON.stringify({ version: 1, lists }));
  };

  describe('the storage handed to the live module', () => {
    it("gives the live module the storage's market-data api", () => {
      startWithStorage();
      init();
      expect(fakeLive.started[0]!.storeApi).toBe(API);
    });

    it('gives it none when no storage was started', () => {
      start();
      init();
      expect(fakeLive.started).toHaveLength(1);
      expect(fakeLive.started[0]!.storeApi).toBeUndefined();
    });

    it('gives it none when the storage could not be started', () => {
      startWithStorage({
        startStorage: () => {
          throw new Error('no storage');
        },
      });
      init();
      expect(fakeLive.started[0]!.storeApi).toBeUndefined();
    });
  });

  describe('the writer becoming ready', () => {
    it('hands the wiring a callback for the writer', () => {
      startWithStorage();
      init();
      expect(typeof storageStarts[0]!.onWriterReady).toBe('function');
    });

    it('tells the live module when the writer is ready after the module started, at every ready', () => {
      startWithStorage();
      init();
      expect(fakeLive.storageReadyCalls).toBe(0);
      writerReady();
      expect(fakeLive.storageReadyCalls).toBe(1);
      writerReady(); // a restarted writer
      expect(fakeLive.storageReadyCalls).toBe(2);
    });

    it('tells the module once, as soon as it exists, when the writer was ready before it started', () => {
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!(); // the writer reports ready while the storage is still being started, before the live module exists
          return handle;
        },
      });
      init();
      expect(fakeLive.started).toHaveLength(1);
      expect(fakeLive.storageReadyCalls).toBe(1);
    });

    it('does not tell a module that never started', () => {
      fakeLive.failStart = true;
      startWithStorage();
      init();
      expect(() => writerReady()).not.toThrow();
      expect(fakeLive.started).toEqual([]);
    });

    it('does not tell the module once the shutdown began', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      writerReady();
      expect(fakeLive.storageReadyCalls).toBe(0);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('does not tell the module after an init that failed once it had started', () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      writerReady();
      expect(fakeLive.storageReadyCalls).toBe(0);
    });

    it('survives a module that throws when told, at the writer and at the start', () => {
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!();
          return handle;
        },
        startLive: (o) => {
          const wiring = fakeLive.start(o);
          wiring.storageReady = () => {
            throw new Error('not ready');
          };
          return wiring;
        },
      });
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(() => writerReady()).not.toThrow();
      expect(logs).toContain('the live module could not be told the storage is ready');
    });
  });

  describe('the settings and the watchlist flags', () => {
    it('forwards the settings to the live module after a load and after a save', async () => {
      writeFileSync(path.join(tmp.dir, 'settings.json'), 'this is not json'); // a damaged file: the store's load comes with a notice
      start();
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up send'); // the one read at start comes first
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      const loaded = await port.reply(1);
      expect(loaded).toMatchObject({ type: 'settings' });
      expect(fakeLive.settingsGiven).toHaveLength(2);
      expect(fakeLive.settingsGiven[1]!.settings).toEqual(DEFAULT_SETTINGS);
      // the store's notice (the file was damaged) goes on with them, the same one the page is told
      expect((loaded as { notice?: string }).notice).toBeDefined();
      expect(fakeLive.settingsGiven[1]!.notice).toBe((loaded as { notice?: string }).notice);
      const changed = { ...DEFAULT_SETTINGS, snapshotIntervalSec: 120 };
      port.send({ type: 'settings-save', id: 2, settings: changed });
      await port.reply(2);
      expect(fakeLive.settingsGiven).toHaveLength(3);
      expect(fakeLive.settingsGiven[2]!.settings).toEqual(changed);
    });

    it('forwards the recorded markets after a watchlist change, and not for a rename or a created list', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1, 'the start-up send');
      const port = attach();
      port.send({ type: 'watchlist-add', id: 1, list: 'Watchlist', ticker: 'KXA-1' });
      await port.reply(1);
      expect(fakeLive.recordedGiven.at(-1)).toEqual([]);
      port.send({ type: 'watchlist-record', id: 2, list: 'Watchlist', ticker: 'KXA-1', record: true });
      await port.reply(2);
      expect(fakeLive.recordedGiven.at(-1)).toEqual(['KXA-1']);
      const sent = fakeLive.recordedGiven.length;
      port.send({ type: 'watchlist-create', id: 3, name: 'Other' });
      await port.reply(3);
      port.send({ type: 'watchlist-rename', id: 4, name: 'Other', newName: 'Others' });
      await port.reply(4);
      port.send({ type: 'watchlist-visible', id: 5, name: 'Others', visible: false });
      await port.reply(5);
      expect(fakeLive.recordedGiven).toHaveLength(sent);
    });

    // A change the page asked for before the quit, still being saved when it began, is saved and answered, but the live module is no longer told.
    it('does not tell the module about a watchlist change that was still under way when the shutdown began', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1, 'the start-up send');
      const port = attach();
      port.send({ type: 'watchlist-add', id: 1, list: 'Watchlist', ticker: 'KXA-1' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toHaveLength(1);
    });

    it('does not tell the module about a settings save that was still under way when the shutdown began', async () => {
      start();
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up send');
      const port = attach();
      port.send({ type: 'settings-save', id: 1, settings: { ...DEFAULT_SETTINGS, snapshotIntervalSec: 120 } });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.settingsGiven).toHaveLength(1);
    });

    it('a live module that throws on either does not fail the request', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1 && fakeLive.settingsGiven.length === 1, 'the start-up sends');
      fakeLive.throwOnForward = true;
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'settings' });
      port.send({ type: 'watchlist-load', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'watchlists' });
      expect(fakeLive.settingsGiven).toHaveLength(2);
      expect(fakeLive.recordedGiven).toHaveLength(2);
    });

    it('forwards nothing before init, and forwards once init is good (through the rebuilt channel)', async () => {
      start();
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      await port.reply(1); // an error answer: the owner's files are not there yet
      expect(fakeLive.settingsGiven).toEqual([]);
      expect(fakeLive.recordedGiven).toEqual([]);
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up send');
      port.send({ type: 'settings-load', id: 2 });
      await port.reply(2);
      expect(fakeLive.settingsGiven).toHaveLength(2);
    });

    it('forwards nothing once the shutdown began', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length === 1 && fakeLive.settingsGiven.length === 1, 'the start-up sends');
      const port = attach();
      control.deliver({ type: 'shutdown' });
      port.send({ type: 'settings-load', id: 1 });
      port.send({ type: 'watchlist-load', id: 2 });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 20));
      expect(fakeLive.settingsGiven).toHaveLength(1);
      expect(fakeLive.recordedGiven).toHaveLength(1);
    });

    it('forwards nothing when the live module could not start', async () => {
      fakeLive.failStart = true;
      start();
      init();
      const port = attach();
      port.send({ type: 'settings-load', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'settings' });
      port.send({ type: 'watchlist-load', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'watchlists' });
      expect(fakeLive.settingsGiven).toEqual([]);
      expect(fakeLive.recordedGiven).toEqual([]);
    });
  });

  describe('the markets already flagged Record, at init', () => {
    it("are sent to the live module once, from the watchlist store's own list of them", async () => {
      seedWatchlists([
        { name: 'Watchlist', items: [{ ticker: 'KXA-1', record: true }, { ticker: 'KXB-2', record: false }] },
        { name: 'More', items: [{ ticker: 'KXA-1', record: true }, { ticker: 'KXC-3', record: true }] },
      ]);
      start();
      expect(fakeLive.recordedGiven).toEqual([]); // not before init
      init();
      await until(() => fakeLive.recordedGiven.length >= 1, 'the initial recorded markets');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([['KXA-1', 'KXC-3']]);
    });

    it('sends an empty list when nothing is flagged', async () => {
      start();
      init();
      await until(() => fakeLive.recordedGiven.length >= 1, 'the initial recorded markets');
      expect(fakeLive.recordedGiven).toEqual([[]]);
    });

    it('are not sent when the live module did not start', async () => {
      fakeLive.failStart = true;
      start();
      init();
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('are not sent when the shutdown began before the read ended', async () => {
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('are not sent for a refused init', async () => {
      start();
      init({ environment: 'staging' });
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('are read again after a read that failed, and sent once when a read works, with one fixed line in the log', async () => {
      storeProbe.watchlistFailures = 2;
      seedWatchlists([{ name: 'Watchlist', items: [{ ticker: 'KXA-1', record: true }] }]);
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => fakeLive.recordedGiven.length === 1, 'the markets after the retries');
      await new Promise((r) => setTimeout(r, 40));
      expect(fakeLive.recordedGiven).toEqual([['KXA-1']]);
      expect(storeProbe.watchlistGets).toBe(3);
      expect(logs.filter((l) => l === 'the markets flagged Record could not be sent to the live module')).toHaveLength(1);
      expect(logs.some((l) => l.includes('secret'))).toBe(false);
    });

    it('stop being read again once the shutdown began', async () => {
      storeProbe.watchlistFailures = 1_000_000;
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => storeProbe.watchlistGets >= 3, 'some retries');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const gets = storeProbe.watchlistGets;
      await new Promise((r) => setTimeout(r, 60));
      expect(storeProbe.watchlistGets).toBe(gets);
      expect(fakeLive.recordedGiven).toEqual([]);
    });

    it('stop being read again after an init that failed once the module had started', async () => {
      storeProbe.watchlistFailures = 1_000_000;
      fakeLive.throwOnFeedListen = true;
      start({ startupRetryDelayMs: () => 5 });
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      await new Promise((r) => setTimeout(r, 10));
      const gets = storeProbe.watchlistGets;
      await new Promise((r) => setTimeout(r, 60));
      expect(storeProbe.watchlistGets).toBe(gets);
    });

    it('a live module that throws on them does not stop the core, and it says so', async () => {
      fakeLive.throwOnForward = true;
      start();
      init();
      await until(() => logs.includes('the markets flagged Record could not be sent to the live module'), 'the log line');
      expect(exit).not.toHaveBeenCalled();
    });
  });

  describe('the saved settings, at init', () => {
    it("are sent to the live module once, before any page connects", async () => {
      writeFileSync(path.join(tmp.dir, 'settings.json'), JSON.stringify({ version: 1, settings: { ...DEFAULT_SETTINGS, snapshotIntervalSec: 90 } }));
      start();
      expect(fakeLive.settingsGiven).toEqual([]); // not before init
      init();
      await until(() => fakeLive.settingsGiven.length >= 1, 'the start-up settings');
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.settingsGiven).toHaveLength(1);
      expect(storeProbe.settingsGets).toBe(1);
      expect((fakeLive.settingsGiven[0]!.settings as { snapshotIntervalSec: number }).snapshotIntervalSec).toBe(90);
    });

    it("come with the store's notice when the file was damaged", async () => {
      writeFileSync(path.join(tmp.dir, 'settings.json'), 'this is not json');
      start();
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the start-up settings');
      expect(fakeLive.settingsGiven[0]!.settings).toEqual(DEFAULT_SETTINGS);
      expect(fakeLive.settingsGiven[0]!.notice).toBeDefined();
    });

    it('are read again after a read that failed, and sent once, with one fixed line in the log', async () => {
      storeProbe.settingsFailures = 2;
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => fakeLive.settingsGiven.length === 1, 'the settings after the retries');
      await new Promise((r) => setTimeout(r, 40));
      expect(fakeLive.settingsGiven).toHaveLength(1);
      expect(storeProbe.settingsGets).toBe(3);
      expect(logs.filter((l) => l === 'the settings could not be sent to the live module')).toHaveLength(1);
      expect(logs.some((l) => l.includes('secret'))).toBe(false);
    });

    it('stop being read again once the shutdown began', async () => {
      storeProbe.settingsFailures = 1_000_000;
      start({ startupRetryDelayMs: () => 5 });
      init();
      await until(() => storeProbe.settingsGets >= 3, 'some retries');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const gets = storeProbe.settingsGets;
      await new Promise((r) => setTimeout(r, 60));
      expect(storeProbe.settingsGets).toBe(gets);
      expect(fakeLive.settingsGiven).toEqual([]);
    });

    it('are not read when the live module did not start', async () => {
      fakeLive.failStart = true;
      start();
      init();
      await new Promise((r) => setTimeout(r, 30));
      expect(fakeLive.settingsGiven).toEqual([]);
      expect(storeProbe.settingsGets).toBe(0);
    });

    it('a live module that throws on them does not stop the core, and it says so', async () => {
      fakeLive.throwOnForward = true;
      start();
      init();
      await until(() => logs.includes('the settings could not be sent to the live module'), 'the log line');
      expect(exit).not.toHaveBeenCalled();
    });
  });

  describe('stopping the recorder', () => {
    it("stops the live module's recorder to its end before the storage begins to stop", async () => {
      fakeLive.stopRecorderImpl = async () => {
        order.push('recorder stop begins');
        await new Promise<void>((r) => setTimeout(r, 40));
        order.push('recorder stop ends');
      };
      storageStopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 10));
      };
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['recorder stop begins', 'recorder stop ends', 'storage stop begins', 'storage stop ends']);
      expect(fakeLive.recorderStops).toBe(1);
    });

    it('asks the module once however often the shutdown is asked', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'both answers');
      expect(fakeLive.recorderStops).toBe(1);
    });

    it("lets a test seam replace the module's stop", async () => {
      let seamStops = 0;
      startWithStorage({
        stopRecorder: async () => {
          seamStops += 1;
        },
      });
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(seamStops).toBe(1);
      expect(fakeLive.recorderStops).toBe(0);
    });

    it("still stops the storage when the module's recorder cannot stop, and says so", async () => {
      fakeLive.stopRecorderImpl = () => Promise.reject(new Error('recorder failed'));
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order).toEqual(['storage stop begins', 'storage stop ends']);
      expect(logs).toContain('the recorder could not be stopped cleanly');
    });

    it('answers within the bound while the recorder never stops, and the storage is not stopped meanwhile', async () => {
      shutdownProbe.timeoutMs = 300;
      fakeLive.stopRecorderImpl = () => new Promise<void>(() => undefined);
      startWithStorage();
      init();
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(order).toEqual([]); // the storage waits for the recorder; the bound, not the recorder, ends the wait for the answer
    });

    it('does nothing for the recorder when init never came', async () => {
      startWithStorage();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeLive.recorderStops).toBe(0);
    });
  });
});

describe('the shutdown', () => {
  it('flushes the work once however often it is asked, and answers each ask', async () => {
    start();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 1, name: 'Games' });
    control.deliver({ type: 'shutdown' });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'both answers');
    expect(shutdownProbe.stops).toBe(1);
    control.deliver({ type: 'shutdown' }); // after it has finished: the same answer, no new work
    await until(() => control.count('shutdown-complete') === 3, 'the third answer');
    expect(shutdownProbe.stops).toBe(1);
    // the save that was under way finished before the answer
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
  });

  it('answers although init never came', async () => {
    start();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('closes the data channel: it answers nothing afterwards', async () => {
    start();
    init();
    const port = attach();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    port.send({ type: 'settings-load', id: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(port.posted).toEqual([]);
  });

  it('ignores a data port that arrives after the shutdown began', async () => {
    start();
    init();
    control.deliver({ type: 'shutdown' });
    const late = attach();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(late.started).toBe(false);
    expect(late.posted).toEqual([]);
    expect(late.closeCalls).toBe(1);
  });

  it('closes a late data port even when closing it throws', async () => {
    start();
    init();
    control.deliver({ type: 'shutdown' });
    const late = new FakePort();
    late.throwOnClose = true;
    control.deliver({ type: 'attach-data-port' }, [late]);
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(late.closeCalls).toBe(1);
  });

  it('ignores an init once the shutdown began, without a trace of a second init', async () => {
    start();
    control.deliver({ type: 'shutdown' });
    init();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs.some((l) => l.startsWith('init:'))).toBe(false);
    expect(logs).not.toContain('init ignored: already decided');
    expect(exit).not.toHaveBeenCalled();
  });

  it('stops the heartbeat', async () => {
    vi.useFakeTimers();
    start({ heartbeat: true });
    await vi.advanceTimersByTimeAsync(10_000);
    const before = control.count('diagnostic');
    expect(before).toBe(1);
    control.deliver({ type: 'shutdown' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(control.count('shutdown-complete')).toBe(1);
    expect(control.count('diagnostic')).toBe(before);
  });

  it('finishes all four flushes although stopping the probabilities store throws', async () => {
    probabilitiesProbe.throwOnStop = true;
    start();
    init();
    const port = attach();
    port.send({ type: 'watchlist-create', id: 2, name: 'Games' });
    port.send({ type: 'followed-set', id: 1, seriesTicker: 'KXSYNBUSY', follow: true });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(existsSync(path.join(tmp.dir, 'production', 'followed-series.json'))).toBe(true);
    expect(existsSync(path.join(tmp.dir, 'production', 'watchlists.json'))).toBe(true);
  });
});

describe('the parent watch', () => {
  const gone = () => Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });

  it('ends the core with exit(0) once its parent is gone, after a clean shutdown', async () => {
    let alive = true;
    start({
      parentProbe: () => {
        if (!alive) throw gone();
      },
      parentWatchMs: 10,
    });
    init();
    expect(exit).not.toHaveBeenCalled();
    alive = false;
    await until(() => exit.mock.calls.length > 0, 'the exit');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(shutdownProbe.stops).toBe(1);
    expect(control.count('shutdown-complete')).toBe(0); // nobody is listening: it only ends
  });

  it('does not end the core for an error that is not "no such process"', async () => {
    start({
      parentProbe: () => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      },
      parentWatchMs: 5,
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(exit).not.toHaveBeenCalled();
  });

  it('ends within 2 seconds even when the shutdown never finishes', async () => {
    shutdownProbe.hang = true;
    vi.useFakeTimers();
    let alive = true;
    start({
      parentProbe: () => {
        if (!alive) throw gone();
      },
      parentWatchMs: 10,
    });
    alive = false;
    await vi.advanceTimersByTimeAsync(20); // the watch notices
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1900);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(110);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});

// The catalog side of the core (docs/market-data.md; KaDesk's decisions 16 and 18): the REST client and the catalog are stand-ins, and so are the live
// module and the storage. What is checked is when each starts, what each is given, what it is told, and how it stops.
describe('the catalog', () => {
  type StartOptions = Parameters<NonNullable<CoreDeps['startStorage']>>[0];
  const API = { sentinel: 'the store api' };
  const FAKE = { marker: 'the simulated REST fake' } as unknown as SyntheticKalshi;
  let storageStarts: StartOptions[];
  beforeEach(() => {
    storageStarts = [];
  });
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = (o) => {
    storageStarts.push(o);
    let stopping: Promise<void> | undefined;
    return {
      service: { api: API } as never,
      // Like the real handle: the work runs once, however often the stop is asked.
      stop: () =>
        (stopping ??= (async () => {
          fakeCatalog.calls.push('storage stop');
        })()),
    };
  };
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, ...over });
  const writerReady = (): void => storageStarts[0]!.onWriterReady!();
  /** Holds `simulatedRest` back until the test lets it go. */
  function holdSimulatedRest(): (fake: SyntheticKalshi | undefined) => void {
    let release!: (fake: SyntheticKalshi | undefined) => void;
    const held = new Promise<SyntheticKalshi | undefined>((resolve) => (release = resolve));
    fakeLive.simulatedRestImpl = () => held;
    return release;
  }
  const settle = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 10));

  describe('starting', () => {
    it('a real run builds the REST client at once and starts the catalog with it and the store', () => {
      const environment = 'production' as const;
      startWithStorage();
      expect(fakeCatalog.restCalls).toEqual([]); // not before init
      init({ environment });
      expect(fakeCatalog.restCalls).toHaveLength(1);
      expect(fakeCatalog.restCalls[0]).toMatchObject({ environment, synthetic: false });
      expect('fake' in fakeCatalog.restCalls[0]!).toBe(false);
      expect(fakeCatalog.starts).toHaveLength(1);
      expect(fakeCatalog.starts[0]).toMatchObject({ environment });
      expect(fakeCatalog.starts[0]!.client).toBe(REST_CLIENT);
      expect(fakeCatalog.starts[0]!.storeApi).toBe(API);
      expect(typeof fakeCatalog.starts[0]!.log).toBe('function');
      expect(fakeCatalog.starts[0]!.recording).toBeUndefined(); // the live module has no list of the markets it records yet
    });

    it('a real run never waits for the simulated Kalshi', () => {
      startWithStorage();
      init();
      expect(fakeLive.simulatedRestCalls).toBe(0);
    });

    it('builds no REST client and starts no catalog when the storage did not start, and logs one fixed line', () => {
      start();
      init();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs.filter((l) => l === 'the catalog does not start: the storage did not start')).toHaveLength(1);
    });

    it('starts no catalog when the storage could not be started', () => {
      startWithStorage({
        startStorage: () => {
          throw new Error('no storage');
        },
      });
      init();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('starts nothing for a refused init', () => {
      startWithStorage();
      init({ environment: 'staging' });
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('starts nothing once a shutdown began, or for a second init', async () => {
      startWithStorage();
      init();
      init({ environment: 'production' });
      expect(fakeCatalog.starts).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      init();
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('starts nothing when the saved files could not be set up', () => {
      probabilitiesProbe.throwOnStart = true;
      startWithStorage();
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('a real run starts the catalog although the live module could not start', () => {
      fakeLive.failStart = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(fakeCatalog.restCalls).toHaveLength(1);
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('a simulated run starts no catalog when the live module could not start (it has no fake to give)', async () => {
      fakeLive.failStart = true;
      startWithStorage();
      init({ synthetic: true });
      await settle();
      expect(fakeCatalog.starts).toEqual([]);
      expect(fakeLive.simulatedRestCalls).toBe(0);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    });

    it('a simulated run whose live module throws at once when asked for the fake is taken as no fake', async () => {
      fakeLive.simulatedRestImpl = () => {
        throw new Error('side failed for KXSECRET-1');
      };
      startWithStorage();
      init({ synthetic: true });
      expect(exit).not.toHaveBeenCalled();
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      expect(fakeCatalog.restCalls[0]!.fake).toBeUndefined();
      await settle();
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
    });

    // The storage's handle is read for the live module first and for the catalog after it: a handle that fails the second read reaches the
    // catalog side's own backstop, in a real run (at once) and in a simulated one (after the wait).
    it.each([false, true])('goes on and logs one fixed phrase when the storage handle fails when the catalog side reads it (simulated: %s)', async (synthetic) => {
      fakeLive.simulatedRestImpl = async () => FAKE;
      let reads = 0;
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          return {
            get service() {
              reads += 1;
              if (reads >= 2) throw new Error('handle failed for KXSECRET-1');
              return handle.service;
            },
            stop: handle.stop,
          };
        },
      });
      init({ synthetic });
      await until(() => logs.includes('the catalog could not be started'), 'the backstop phrase');
      expect(exit).not.toHaveBeenCalled();
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs.join(' | ')).not.toContain('KXSECRET');
    });

    it('goes on without the catalog when the REST client cannot be built, and logs a fixed phrase', () => {
      fakeCatalog.throwOnRest = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(fakeCatalog.starts).toEqual([]);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    });

    it('goes on without the catalog when it cannot start, and logs a fixed phrase', () => {
      fakeCatalog.throwOnStart = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(logs).toContain('the catalog could not be started');
    });

    it('a simulated run waits for the live module\'s fake and hands it to the builder as it is', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      expect(fakeLive.simulatedRestCalls).toBe(1);
      await settle();
      expect(fakeCatalog.restCalls).toEqual([]); // still waiting
      expect(fakeCatalog.starts).toEqual([]);
      release(FAKE);
      await until(() => fakeCatalog.starts.length === 1, 'the catalog start');
      expect(fakeCatalog.restCalls).toHaveLength(1);
      expect(fakeCatalog.restCalls[0]!.synthetic).toBe(true);
      expect(fakeCatalog.restCalls[0]!.fake).toBe(FAKE);
      expect(fakeCatalog.starts[0]!.client).toBe(REST_CLIENT);
    });

    it('a simulated run whose live module has no fake starts no catalog and logs a fixed phrase, with no fall back to a real address', async () => {
      fakeLive.simulatedRestImpl = async () => undefined;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      await settle();
      expect(fakeCatalog.restCalls[0]).toMatchObject({ synthetic: true, fake: undefined });
      expect(fakeCatalog.restCalls).toHaveLength(1); // no second try as a real run
      expect(fakeCatalog.starts).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    });

    it('a simulated run whose wait for the fake fails is taken as no fake', async () => {
      fakeLive.simulatedRestImpl = () => Promise.reject(new Error('side failed for KXSECRET-1'));
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      expect(fakeCatalog.restCalls[0]!.fake).toBeUndefined();
      await settle();
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('a simulated run starts nothing when a shutdown began during the wait', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      release(FAKE);
      await settle();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('a simulated run starts nothing when the init failed during the wait', async () => {
      const release = holdSimulatedRest();
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init({ synthetic: true });
      expect(exit).toHaveBeenCalledWith(1);
      release(FAKE);
      await settle();
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });
  });

  describe('the catalog\'s log', () => {
    it('reaches main as a diagnostic, and not the core\'s own log as well (one copy in a plain start)', () => {
      startWithStorage();
      init();
      fakeCatalog.starts[0]!.log('catalog: full sync, markets: 1 series, 2 events, 3 markets so far');
      expect(logs).not.toContain('catalog: full sync, markets: 1 series, 2 events, 3 markets so far');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'catalog: full sync, markets: 1 series, 2 events, 3 markets so far' });
    });

    it('puts the catalog prefix on a line that has none', () => {
      startWithStorage();
      init();
      fakeCatalog.starts[0]!.log('the sync failed');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'catalog: the sync failed' });
      expect(logs).not.toContain('catalog: the sync failed');
    });

    it('goes on to the core\'s log when main cannot be told', () => {
      startWithStorage();
      init();
      const post = control.postMessage.bind(control);
      control.postMessage = () => {
        throw new Error('channel closed');
      };
      try {
        expect(() => fakeCatalog.starts[0]!.log('catalog: idle')).not.toThrow();
      } finally {
        control.postMessage = post; // the shutdown at the end of the test answers through it
      }
      expect(logs).toContain('catalog: idle');
    });

    // The planted ticker: what the catalog logs goes out as it is, so the no-ticker checks below catch a catalog that logs one.
    it('carries a planted ticker to main, which the no-ticker checks would catch', () => {
      startWithStorage();
      init();
      fakeCatalog.starts[0]!.log('catalog: sync of KXSECRET-1 failed');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(JSON.stringify(control.posted)).toContain('KXSECRET');
    });
  });

  describe('the REST client\'s warnings', () => {
    it('are counted and the count is logged once, in a fixed phrase, when the catalog stops', async () => {
      startWithStorage();
      init();
      const given = fakeCatalog.restCalls[0]!;
      expect(typeof given.onWarning).toBe('function');
      given.onWarning!('a market KXSECRET-1 had no price');
      given.onWarning!('a market KXSECRET-2 had no price');
      given.onWarning!('an event KXSECRET-3 had no title');
      expect(logs.join(' | ')).not.toContain('records in all'); // not before the stop
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs.filter((l) => l === 'catalog: the Kalshi client skipped or trimmed 3 records in all')).toHaveLength(1);
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(JSON.stringify(control.posted)).not.toContain('KXSECRET');
    });

    it('are said nothing of when there were none', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs.join(' | ')).not.toContain('records in all');
    });

    it('are counted in a simulated run too', async () => {
      fakeLive.simulatedRestImpl = async () => FAKE;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.restCalls.length === 1, 'the REST attempt');
      expect(typeof fakeCatalog.restCalls[0]!.onWarning).toBe('function');
    });
  });

  describe('the live hub\'s reads', () => {
    it('reach the catalog at each call: none before it exists, its reads once it does, none after a shutdown began', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      const given = fakeLive.started[0]!;
      expect(typeof given.marketReads).toBe('function');
      expect(given.marketReads!()).toBeUndefined();
      release(FAKE);
      await until(() => fakeCatalog.starts.length === 1, 'the catalog start');
      expect(given.marketReads!()).toBe(MARKET_READS);
      control.deliver({ type: 'shutdown' });
      expect(given.marketReads!()).toBeUndefined();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('answer at once in a real run', () => {
      startWithStorage();
      init();
      expect(fakeLive.started[0]!.marketReads!()).toBe(MARKET_READS);
    });

    it('answer none when there is no catalog', () => {
      start();
      init();
      expect(fakeLive.started[0]!.marketReads!()).toBeUndefined();
    });
  });

  describe('the storage becoming ready', () => {
    it('is forwarded to the catalog at every ready after the catalog started', () => {
      startWithStorage();
      init();
      expect(fakeCatalog.calls).toEqual([]);
      writerReady();
      expect(fakeCatalog.calls).toEqual(['catalog storageReady']);
      writerReady(); // a restarted writer
      expect(fakeCatalog.calls).toEqual(['catalog storageReady', 'catalog storageReady']);
    });

    it('is forwarded once, as soon as the catalog exists, when the writer was ready before it started', () => {
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!();
          return handle;
        },
      });
      init();
      expect(fakeCatalog.starts).toHaveLength(1);
      expect(fakeCatalog.calls).toEqual(['catalog storageReady']);
    });

    it('is forwarded when a simulated run\'s catalog starts after the writer was up', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      init({ synthetic: true });
      writerReady(); // no catalog yet
      expect(fakeCatalog.calls).toEqual([]);
      release(FAKE);
      await until(() => fakeCatalog.calls.length === 1, 'the catalog being told');
      expect(fakeCatalog.calls).toEqual(['catalog storageReady']);
    });

    it('is not forwarded once the shutdown began', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      writerReady();
      expect(fakeCatalog.calls).not.toContain('catalog storageReady');
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('is not forwarded after a failed init, although the catalog had started', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeCatalog.starts).toHaveLength(1);
      writerReady();
      expect(fakeCatalog.calls).not.toContain('catalog storageReady');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('survives a catalog that throws when told, at the writer and at the start, and logs a fixed phrase', () => {
      fakeCatalog.throwOnStorageReady = true;
      startWithStorage({
        startStorage: (o) => {
          const handle = fakeStorage(o);
          o.onWriterReady!();
          return handle;
        },
      });
      init();
      expect(exit).not.toHaveBeenCalled();
      // At the start, before any ready callback after it: the catalog's own call told it, and its failure is its own fixed phrase.
      expect(logs).toContain('the catalog could not be told the storage is ready');
      expect(logs).not.toContain('the catalog could not be started');
      expect(() => writerReady()).not.toThrow();
    });
  });

  describe('the data channel', () => {
    it('is given the catalog\'s services', async () => {
      startWithStorage();
      init();
      const port = attach();
      port.send({ type: 'categories', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'categories-result', categories: [{ category: 'Politics', count: 1 }] });
    });

    it('is given the catalog\'s status stream', async () => {
      startWithStorage();
      init();
      const port = attach();
      port.send({ type: 'status-subscribe', id: 5 });
      await until(() => fakeCatalog.statusSubscribes.includes(5), 'the status subscription');
    });

    it('gets the status stream and the services of a catalog that started after its channel was built, without a new channel', async () => {
      const release = holdSimulatedRest();
      startWithStorage();
      const port = attach(); // built before `init`, and again at `init` (with the hub)
      init({ synthetic: true });
      port.send({ type: 'status-subscribe', id: 1 });
      expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the status is not available' }); // no catalog yet
      port.send({ type: 'categories', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'error', id: 2 });
      release(FAKE);
      await until(() => fakeCatalog.starts.length === 1, 'the catalog start');
      port.send({ type: 'status-subscribe', id: 3 });
      await until(() => fakeCatalog.statusSubscribes.includes(3), 'the status subscription');
      port.send({ type: 'categories', id: 4 });
      expect(await port.reply(4)).toMatchObject({ type: 'categories-result' });
    });

    it('has no status and no services when there is no catalog', async () => {
      start();
      init();
      const port = attach();
      port.send({ type: 'status-subscribe', id: 1 });
      expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the status is not available' });
      port.send({ type: 'categories', id: 2 });
      expect(await port.reply(2)).toMatchObject({ type: 'error', id: 2 });
    });
  });

  describe('the shutdown', () => {
    it('stops the catalog\'s sync in the synchronous step, then the recorder, then the catalog, then the storage', async () => {
      const calls = fakeCatalog.calls;
      fakeCatalog.stopImpl = async () => {
        await new Promise<void>((r) => setTimeout(r, 20));
        calls.push('catalog stop ends');
      };
      startWithStorage({
        stopRecorder: async () => {
          calls.push('recorder stop begins');
          await new Promise<void>((r) => setTimeout(r, 20));
          calls.push('recorder stop ends');
        },
      });
      init();
      control.deliver({ type: 'shutdown' });
      // `stopSync` has run by the time the message handler returns: the synchronous step is the first thing the shutdown does.
      expect(calls[0]).toBe('catalog stopSync');
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(calls).toEqual(['catalog stopSync', 'recorder stop begins', 'recorder stop ends', 'catalog stop', 'catalog stop ends', 'storage stop']);
    });

    it('stops the catalog whether or not the owner\'s files were set up, once, however often it is asked', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws: no files, but the catalog had started
      init();
      expect(exit).toHaveBeenCalledWith(1);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toEqual(['catalog stopSync', 'catalog stop', 'storage stop']);
    });

    it('a failed init stops the catalog it started at once, and the storage only after the catalog\'s stop', async () => {
      let finish!: () => void;
      fakeCatalog.stopImpl = () => new Promise<void>((r) => (finish = r));
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach();
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeCatalog.calls).toEqual(['catalog stopSync', 'catalog stop']); // at once, not left to a shutdown that may never come
      await settle();
      expect(fakeCatalog.calls).not.toContain('storage stop'); // still waiting for the catalog
      finish();
      await until(() => fakeCatalog.calls.includes('storage stop'), 'the storage stop');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toEqual(['catalog stopSync', 'catalog stop', 'storage stop']);
    });

    it('does not let a catalog stop that never ends hold up the answer past the shutdown\'s bound', async () => {
      shutdownProbe.timeoutMs = 300;
      fakeCatalog.stopImpl = () => new Promise<void>(() => undefined);
      startWithStorage();
      init();
      const t0 = Date.now();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer', 3000);
      expect(Date.now() - t0).toBeLessThan(3000);
    });

    it('closes the data channel and goes on although the catalog\'s synchronous stop throws, and logs a fixed phrase', async () => {
      fakeCatalog.throwOnStopSync = true;
      startWithStorage();
      init();
      const port = attach();
      port.send({ type: 'categories', id: 1 });
      expect(await port.reply(1)).toMatchObject({ type: 'categories-result' }); // open before the shutdown
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the catalog could not be stopped cleanly');
      expect(fakeCatalog.calls).toContain('storage stop');
      // The channel was closed in the same synchronous step: a request after the shutdown gets no reply.
      const asked = port.posted.length;
      port.send({ type: 'categories', id: 2 });
      await settle();
      expect(port.posted.length).toBe(asked);
    });

    it('stops the storage although the catalog\'s timed stop rejects, and logs a fixed phrase', async () => {
      fakeCatalog.stopImpl = () => Promise.reject(new Error('stop failed for KXSECRET-1'));
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toContain('storage stop');
      expect(logs).toContain('the catalog could not be stopped cleanly');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
    });

    it('stops nothing of the catalog when none started', async () => {
      start();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeCatalog.calls).toEqual([]);
    });
  });

  it.each(['throwOnRest', 'throwOnStart', 'throwOnStorageReady', 'throwOnStopSync'] as const)('logs no ticker when the stand-ins fail (%s)', async (flag) => {
    fakeCatalog[flag] = true;
    fakeCatalog.stopImpl = () => Promise.reject(new Error('stop failed for KXSECRET-1'));
    startWithStorage({
      startStorage: (o) => {
        const handle = fakeStorage(o);
        o.onWriterReady!();
        return handle;
      },
    });
    init();
    writerReady();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs.join(' | ')).not.toContain('KXSECRET');
    expect(JSON.stringify(control.posted)).not.toContain('KXSECRET'); // what main was told, too
  });
});

// A press of the kill switch (decision 43; docs/latch-removal.md, "5c-2 as designed"): main's `kill` sets the core's stopping state and a `kill-over`
// with the newest `kill`'s id clears it. The state starts clear at every start (`init` has no field for it); the test seam `onStoppingState` hands its
// read-only view over. The sweep's part (begun for each `kill`, answered with `kill-swept`) is in "the kill switch's sweep" below.
describe('a press of the kill switch: the stopping state', () => {
  let state: import('./gateway/stopping-state').StoppingView | undefined;
  const startStopping = (over: Partial<CoreDeps> = {}): void => {
    state = undefined;
    start({ onStoppingState: (s) => (state = s), ...over });
  };
  /** The kill switch's lines main was sent (the core's own log isn't shown in main's terminal). */
  const killLines = (): string[] => control.posted.flatMap((m) => (m.type === 'diagnostic' && m.detail.startsWith('kill switch') ? [m.detail] : []));
  const swept = (): CoreToMain[] => control.posted.filter((m) => m.type === 'kill-swept');
  const STOPPING = 'kill switch: stopping; cancelling the resting orders';
  const OVER = 'kill switch: the press is over; orders go again';
  const BAD_ID = 'kill switch: a press with an unusable id; the core stops taking orders and cancels all the same';
  const ANSWER = "kill switch: nothing of improvedbroccoli's rests; main resets the order groups";
  /** A real run here builds no sweep (no order client): a kill says its cancels wait for one. */
  const NO_SWEEP = 'kill switch: no sweep yet; the cancels wait for it';

  it('starts clear after a good init, and hands nothing on before it', () => {
    startStopping();
    expect(state).toBeUndefined();
    init();
    expect(state?.isStopping()).toBe(false);
    expect(killLines()).toEqual([]);
  });

  it('is set by a kill and cleared by a kill-over with its id, and says each in a fixed line', () => {
    startStopping();
    init();
    kill(1);
    expect(state?.isStopping()).toBe(true);
    killOver(1);
    expect(state?.isStopping()).toBe(false);
    expect(killLines()).toEqual([STOPPING, NO_SWEEP, OVER]);
  });

  it('tells a listener on the state only when it changes: a second kill while stopping changes nothing', () => {
    startStopping();
    init();
    const seen: boolean[] = [];
    state!.onChange((v) => seen.push(v));
    kill(1);
    kill(2);
    expect(seen).toEqual([true]);
    killOver(2);
    expect(seen).toEqual([true, false]);
  });

  it("is cleared only by the newest kill's id: a kill-over for an earlier press changes nothing", () => {
    startStopping();
    init();
    kill(1);
    kill(2);
    killOver(1);
    expect(state?.isStopping()).toBe(true);
    expect(killLines()).not.toContain(OVER);
    killOver(2);
    expect(state?.isStopping()).toBe(false);
  });

  it.each([
    ['another id', 3],
    ['an id that is text', '1'],
    ['no id', undefined],
    ['an id that is null', null],
  ])('changes nothing for a kill-over with %s', (_name, id) => {
    startStopping();
    init();
    kill(1);
    control.deliver({ type: 'kill-over', id }); // as sent, so `undefined` stays no id
    expect(state?.isStopping()).toBe(true);
    expect(killLines()).toEqual([STOPPING, NO_SWEEP]);
  });

  it('changes nothing for a kill-over before any kill', () => {
    startStopping();
    init();
    killOver(1);
    expect(state?.isStopping()).toBe(false);
    expect(killLines()).toEqual([]);
  });

  it('ignores a kill and a kill-over before init, and starts clear all the same', () => {
    startStopping();
    kill(1);
    killOver(1);
    expect(state).toBeUndefined();
    expect(killLines()).toEqual([]);
    expect(logs.some((l) => l.startsWith('a control message failed'))).toBe(false);
    init();
    expect(state?.isStopping()).toBe(false);
    expect(swept()).toEqual([]);
  });

  it('ignores a kill after a refused init', () => {
    startStopping();
    init({ synthetic: 'yes' });
    kill(1);
    expect(state).toBeUndefined();
    expect(killLines()).toEqual([]);
    expect(swept()).toEqual([]);
    expect(logs.some((l) => l.startsWith('a control message failed'))).toBe(false);
  });

  // Stopping is the safe direction: an order could still be in flight while the core stops, so a kill applies after a shutdown began. Only the
  // way out of "stopping", a kill-over, keeps the guards.
  it('still stops for a kill after a shutdown began, and says so', async () => {
    startStopping();
    init();
    control.deliver({ type: 'shutdown' });
    kill(1);
    expect(state?.isStopping()).toBe(true);
    expect(killLines()).toContain(STOPPING);
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it('ignores a kill-over after a shutdown began, and stays stopping', async () => {
    startStopping();
    init();
    kill(1);
    control.deliver({ type: 'shutdown' });
    killOver(1);
    expect(state?.isStopping()).toBe(true);
    expect(killLines()).not.toContain(OVER);
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
  });

  it.each([
    ['a fraction', 1.5],
    ['text', '1'],
    ['NaN', Number.NaN],
    ['an unsafe integer', 2 ** 53],
    ['infinity', Number.POSITIVE_INFINITY],
    ['no id', undefined],
  ])('stops for a kill with %s for its id, says the fixed line, and never answers it', (_name, id) => {
    startStopping();
    init({ synthetic: true }); // a simulated run answers a good kill at once: here none comes
    control.deliver({ type: 'kill', id }); // as sent, so `undefined` stays no id
    expect(state?.isStopping()).toBe(true);
    expect(killLines()).toEqual([BAD_ID]);
    expect(swept()).toEqual([]);
    control.deliver({ type: 'kill-over', id }); // no press has an id it can name
    expect(state?.isStopping()).toBe(true);
  });

  it("a kill with an unusable id after a good one leaves nothing the earlier press's id can clear or answer", () => {
    startStopping();
    init({ synthetic: true });
    kill(1);
    expect(swept()).toEqual([{ type: 'kill-swept', id: 1 }]);
    control.deliver({ type: 'kill', id: 'x' });
    expect(swept()).toEqual([{ type: 'kill-swept', id: 1 }]); // the unusable press is not answered with the earlier id
    killOver(1);
    expect(state?.isStopping()).toBe(true);
  });

  it("answers `kill-swept` at once in a simulated run (it places nothing), with each press's id", () => {
    startStopping();
    init({ synthetic: true });
    kill(4);
    expect(swept()).toEqual([{ type: 'kill-swept', id: 4 }]);
    expect(killLines()).toEqual([STOPPING, ANSWER]);
    kill(5);
    expect(swept()).toEqual([{ type: 'kill-swept', id: 4 }, { type: 'kill-swept', id: 5 }]);
    killOver(5);
    expect(state?.isStopping()).toBe(false);
  });

  it('hands over a view without a setter, which still follows the state', () => {
    startStopping();
    init();
    expect(state).toBeDefined();
    expect('set' in state!).toBe(false);
    expect(Object.keys(state!).sort()).toEqual(['isStopping', 'onChange']);
    kill(1);
    expect(state?.isStopping()).toBe(true); // the view still follows the state
  });

  it('is not changed by a second init', () => {
    startStopping();
    init();
    const first = state;
    kill(1);
    init();
    expect(state).toBe(first);
    expect(state?.isStopping()).toBe(true);
  });

  it('logs only fixed phrases for a press, never the id it was given', () => {
    startStopping();
    init();
    for (const id of ['SECRET-TEXT', { k: 'SECRET-TEXT' }, 7]) {
      kill(id);
      killOver(id);
    }
    const lines = killLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect([STOPPING, OVER, BAD_ID, ANSWER, NO_SWEEP]).toContain(l);
    expect(logs.join(' | ')).not.toContain('SECRET-TEXT');
    expect(JSON.stringify(control.posted)).not.toContain('SECRET-TEXT');
  });

  it('keeps the core going when the hand-over throws', () => {
    start({
      onStoppingState: () => {
        throw new Error('boom');
      },
    });
    init();
    expect(exit).not.toHaveBeenCalled();
    expect(logs).toContain('init: production');
    expect(logs).toContain('the stopping state could not be handed on');
  });
});

// The keys for orders and the order client (KaDesk's decision 21, step 4). The order client's builder and its
// write queue are stand-ins (`kalshi/orders.ts` and the others have their own tests); the account keys are the real ones.
describe('a fill and the event views account reads', () => {
  const FILL_EVENT = { kind: 'fill', fill: { tradeId: 'T-9' }, raw: '{"type":"fill"}' } as unknown as PrivateEvent;
  beforeEach(() => {
    accountProbe.fills = 0;
    accountProbe.throwOnFill = false;
  });

  it('tells them of a fill, and of no other private event', () => {
    start();
    init();
    for (const l of fakeLive.privateListeners) void l(FILL_EVENT);
    expect(accountProbe.fills).toBe(1);
    const told = accountProbe.fills;
    for (const e of [{ kind: 'order', order: {} }, { kind: 'stream-start', channel: 'fill' }, { kind: 'state', state: 'live' }]) {
      for (const l of fakeLive.privateListeners) void l(e as unknown as PrivateEvent);
    }
    expect(accountProbe.fills).toBe(told);
  });

  it('is not stopped by their throwing: the other listeners still hear the fill', () => {
    accountProbe.throwOnFill = true;
    start();
    init();
    expect(() => {
      for (const l of fakeLive.privateListeners) void l(FILL_EVENT);
    }).not.toThrow();
    expect(accountProbe.fills).toBe(1);
    expect(logs).toContain('events: the account reads could not be told of a fill');
  });
});
