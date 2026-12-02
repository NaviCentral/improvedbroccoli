// The core's control channel: the order side and its ledger parts (the trade ledger, the records, the backups, the tracker, the reconciler, the fill catch-up).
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

describe('the order side', () => {
  const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0001';
  const TRADING_ID = 'a1b2c3d4-0000-4000-8000-tradingkeyid-002';
  const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const READ = { keyId: READ_ID, pem: pem() };
  const TRADING = { keyId: TRADING_ID, pem: pem() };
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  // The order client is built beside the catalog's REST client, which needs the storage.
  const startWithStorage = (over: Partial<CoreDeps> = {}): void => start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, ...over });
  const SIM = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
  const lines = (prefix: string): string[] => control.posted.flatMap((m) => (m.type === 'diagnostic' && m.detail.startsWith(prefix) ? [m.detail] : []));
  const client = () => fakeOrders.clients[0]!;

  describe('the keys', () => {
    it('gives the account keys both keys of the message, after a good init', () => {
      startWithStorage();
      init();
      expect(client().tradingKey()).toBeUndefined();
      expect(client().readKey()).toBeUndefined();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      expect(fakeLive.readKeys[0]).toBe(READ); // the live feed still gets the read field as it was sent
      expect(lines('keys:')).toEqual([]);
    });

    it("gives the order client's account the message's subaccount: 0 when none, none when it is invalid, with the keys kept (step 12b, KaDesk's decision 59)", () => {
      startWithStorage();
      init();
      expect(client().account()).toBeUndefined(); // before the first message
      control.deliver({ type: 'keys', read: READ, trading: TRADING, subaccount: 7 });
      expect(client().account()).toBe(7);
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      control.deliver({ type: 'keys', read: READ, trading: TRADING }); // none named: the primary
      expect(client().account()).toBe(0);
      control.deliver({ type: 'keys', read: READ, trading: TRADING, subaccount: 64 });
      expect(client().account()).toBeUndefined();
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID); // the trading key is kept: the core's own cancels still need it
      expect(client().readKey()?.keyId).toBe(READ_ID); // the read key is kept
      expect(lines('keys:')).toEqual(['keys: the subaccount from main is not a number from 1 to 63; no order or order group is made until main sends a good one']);
    });

    it('replaces both keys at each message, and null clears one', () => {
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      control.deliver({ type: 'keys', read: null, trading: TRADING });
      expect(client().readKey()).toBeUndefined();
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      control.deliver({ type: 'keys', read: READ });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()).toBeUndefined();
    });

    it('takes a production trading key, and keeps the read key', () => {
      startWithStorage();
      init({ environment: 'production' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
      expect(lines('keys:')).toEqual([]);
    });

    it('drops a key that cannot be loaded with a fixed line, and keeps the other', () => {
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: { keyId: TRADING_ID, pem: 'ZZSECRETPEMBODY' } });
      expect(client().readKey()?.keyId).toBe(READ_ID);
      expect(client().tradingKey()).toBeUndefined();
      expect(lines('keys:')).toEqual(['keys: the trading key from main cannot be loaded; orders have no trading key']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('ignores keys before init, and once the shutdown began', async () => {
      startWithStorage();
      control.deliver({ type: 'keys', read: READ, trading: TRADING }); // before init: nothing exists to hold it
      init();
      expect(client().tradingKey()).toBeUndefined();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(client().tradingKey()).toBeUndefined();
      expect(client().readKey()).toBeUndefined();
    });

    // A refused init makes no key holder, and a failed one makes it before the files that failed: the `files` guard is what keeps both from taking keys. A key that
    // cannot be loaded would be logged by a holder that took it, so the absence of the line is what shows the message was ignored.
    it.each([
      ['a refused init', () => init({ environment: 'staging' })],
      ['a failed init', () => {
        probabilitiesProbe.failSetup = true;
        init();
      }],
    ])('ignores keys after %s', (_name, doInit) => {
      start();
      doInit();
      expect(exit).toHaveBeenCalledWith(1);
      control.deliver({ type: 'keys', read: READ, trading: { keyId: TRADING_ID, pem: 'ZZSECRETPEMBODY' } });
      expect(lines('keys:')).toEqual([]);
      expect(fakeLive.readKeys).toEqual([]);
      expect(fakeOrders.clients).toEqual([]);
    });

    it('gives the account keys the keys even when the live module throws on them, and logs only the fixed line', () => {
      fakeLive.throwOnSetReadKey = true;
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(logs).toContain('a control message failed: keys');
      expect(client().tradingKey()?.keyId).toBe(TRADING_ID);
    });

    it('keeps both keys out of every log line and every message to main', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      control.deliver({ type: 'keys', read: { keyId: READ_ID, pem: 42 }, trading: { keyId: 'bad id', pem: TRADING.pem } });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      const all = JSON.stringify([logs, control.posted]);
      for (const secret of ['PRIVATE KEY', READ_ID, TRADING_ID, 'bad id']) expect(all).not.toContain(secret);
    });
  });

  describe('the order client', () => {
    it('is built once after init, with the account keys, its own write queue and its own read bucket', async () => {
      const environment = 'production' as const;
      startWithStorage();
      expect(fakeOrders.clients).toEqual([]); // not before init
      init({ environment });
      expect(fakeOrders.clients).toHaveLength(1);
      const o = client();
      expect(o).toMatchObject({ environment, synthetic: false, baseUrl: KALSHI_BASE_URLS[environment] });
      expect(typeof o.fetch).toBe('function');
      // Its own bucket of 50 tokens a second (the catalog's 100 and these stay within Kalshi's Basic 200), never the catalog's.
      expect(o.readLimiter).toBeInstanceOf(TokenBucket);
      expect(o.readLimiter).not.toBe(REST_LIMITER);
      await expect(o.readLimiter.acquire(51)).rejects.toThrow(RangeError);
      await expect(o.readLimiter.acquire(50)).resolves.toBeUndefined();
      expect(fakeOrders.writers).toHaveLength(1);
      expect(o.writer).toBe(fakeOrders.writers[0]);
      expect(fakeOrders.writerOptions).toEqual([{ tokensPerSecond: 100 }]);
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('sends its lines to main, with the orders prefix', () => {
      startWithStorage();
      init();
      client().log('the order client says something');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'orders: the order client says something' });
    });

    it('is built with no storage, though the catalog and its REST client are not', () => {
      start();
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeOrders.writers).toHaveLength(1);
      expect(fakeCatalog.restCalls).toEqual([]);
      expect(fakeCatalog.starts).toEqual([]);
    });

    it('is built when the catalog\'s REST client cannot be built, with a bucket of its own', () => {
      fakeCatalog.throwOnRest = true;
      startWithStorage();
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(client().readLimiter).toBeInstanceOf(TokenBucket);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
      expect(logs).not.toContain('the order client could not be set up');
    });

    it('a failure to build it is logged as one fixed phrase, stops the writer, and never stops the core or the catalog', () => {
      fakeOrders.throwOnClient = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(logs.filter((l) => l === 'the order client could not be set up')).toHaveLength(1);
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(fakeOrders.writers[0]!.stopped).toBe(1);
      expect(fakeCatalog.starts).toHaveLength(1);
    });

    it('a failed init builds no order client or write queue, and the shutdown that follows has none to stop', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeOrders.clients).toEqual([]);
      expect(fakeOrders.writers).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeOrders.writers).toEqual([]);
    });

    it('stops the write queue once at the shutdown', async () => {
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(fakeOrders.writers[0]!.stopped).toBe(1);
    });

    it('a write queue that throws on stop does not stop the shutdown, and is logged as a fixed phrase', async () => {
      startWithStorage();
      init();
      fakeOrders.writers[0]!.throwOnStop = true;
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the order writer could not be stopped cleanly');
    });

    it('in a simulated run, is built when the simulated Kalshi arrives, over its address and its fetch', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeLive.simulatedRestCalls).toBe(1); // the catalog side and the order client share the one ask
      expect(client()).toMatchObject({ environment: 'production', synthetic: true, baseUrl: SYNTHETIC_BASE_URL });
      await client().fetch('http://127.0.0.1:9/trade-api/v2/x', { method: 'GET', headers: {}, redirect: 'error' });
      expect(SIM.fetch).toHaveBeenCalled();
    });

    it('in a simulated run, a shutdown before the simulated Kalshi arrives builds no order client', async () => {
      let release: (fake: SyntheticKalshi) => void = () => undefined;
      fakeLive.simulatedRestImpl = () => new Promise<SyntheticKalshi>((resolve) => (release = resolve));
      startWithStorage();
      init({ synthetic: true });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      release(SIM);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(fakeOrders.clients).toEqual([]);
      expect(fakeOrders.writers).toEqual([]);
    });

    it('in a simulated run with no usable simulated Kalshi, is not built, with the fixed phrase, and the catalog is not affected', async () => {
      fakeLive.simulatedRestImpl = async () => ({ environment: 'production' }) as unknown as SyntheticKalshi; // no fetch
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.starts.length === 1, 'the catalog');
      expect(fakeOrders.clients).toEqual([]);
      expect(logs).toContain('the order client could not be set up');
    });
  });

  // The order group's keeper (step 8b-i; KaDesk's decisions 30 to 32): built once after the order client, fed by the private feed, main's `order-group-saved` and the keys.
  describe("the order group's keeper", () => {
    const keeperOptions = () => fakeKeeper.builds[0]!;
    const groupPosts = (): CoreToMain[] => control.posted.filter((m) => m.type === 'order-group' || m.type === 'order-group-tripped');
    const emit = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const UPDATE = { eventType: 'triggered', orderGroupId: 'G'.repeat(8) };
    const GROUP_EVENT = { kind: 'group', update: UPDATE };

    it("is built once after init, with the order client, the stopping state's view and init's groups as received", () => {
      startWithStorage();
      expect(fakeKeeper.builds).toEqual([]); // not before init
      init({ groups: ['g-old', 'g-new'] });
      expect(fakeKeeper.builds).toHaveLength(1);
      const o = keeperOptions();
      expect(o.orders).toBe(ORDER_CLIENT);
      expect(o.held).toEqual(['g-old', 'g-new']);
      expect(o.stopping.isStopping()).toBe(false);
      expect(Object.keys(o.stopping).sort()).toEqual(['isStopping', 'onChange']); // read-only
    });

    it('is built right after the order client', () => {
      const order: string[] = [];
      startWithStorage({
        createOrderClient: (o) => {
          order.push('client');
          return fakeOrders.createClient(o);
        },
        createGroupKeepers: (o) => {
          order.push('keeper');
          return fakeKeeper.create(o);
        },
      });
      init();
      expect(order).toEqual(['client', 'keeper']);
    });

    it('is given no groups when init has none', () => {
      startWithStorage();
      init();
      expect(keeperOptions().held).toBeUndefined();
      expect(keeperOptions().heldIndexes).toBeUndefined();
    });

    it("is given init's group indexes as received, and no indexes list unless the deps name one", () => {
      startWithStorage();
      init({ groups: ['g-a', 'g-b'], groupIndexes: { 'g-a': 0, 'g-b': 3 } } as never);
      expect(keeperOptions().heldIndexes).toEqual({ 'g-a': 0, 'g-b': 3 });
      expect(keeperOptions().indexes).toBeUndefined();
    });

    it('is given a group-indexes value that is not a map as received, and the indexes the deps name', () => {
      startWithStorage({ orderGroupIndexes: [0, 5] });
      init({ groups: ['g-a'], groupIndexes: 'not a map' } as never);
      expect(keeperOptions().heldIndexes).toBe('not a map');
      expect(keeperOptions().indexes).toEqual([0, 5]);
    });

    it('is given a groups value that is not a list as received', () => {
      startWithStorage();
      init({ groups: 'not a list' });
      expect(keeperOptions().held).toBe('not a list');
    });

    it("follows the core's stopping state: the view shows each kill and its kill-over", () => {
      startWithStorage();
      init();
      const view = keeperOptions().stopping;
      const seen: boolean[] = [];
      view.onChange((l) => seen.push(l));
      expect(view.isStopping()).toBe(false);
      kill(1);
      expect(view.isStopping()).toBe(true);
      killOver(1);
      expect(view.isStopping()).toBe(false);
      expect(seen).toEqual([true, false]);
    });

    it('reports a new group to main, with `replaces` (a list) only when it replaces some', () => {
      startWithStorage();
      init();
      keeperOptions().report('G1', 0);
      keeperOptions().report('G2', 0, ['G1']);
      keeperOptions().report('G3', 0, ['G1', 'G2']);
      expect(groupPosts()).toEqual([
        { type: 'order-group', id: 'G1', exchangeIndex: 0 },
        { type: 'order-group', id: 'G2', exchangeIndex: 0, replaces: ['G1'] },
        { type: 'order-group', id: 'G3', exchangeIndex: 0, replaces: ['G1', 'G2'] },
      ]);
      expect(Object.keys(groupPosts()[0]!)).toEqual(['type', 'id', 'exchangeIndex']); // no `replaces: undefined`
    });

    it('reports each new group with the exchange index the keepers named', () => {
      startWithStorage();
      init();
      keeperOptions().report('G2a', 2);
      keeperOptions().report('G3a', 3, ['G3old']);
      expect(groupPosts()).toEqual([
        { type: 'order-group', id: 'G2a', exchangeIndex: 2 },
        { type: 'order-group', id: 'G3a', exchangeIndex: 3, replaces: ['G3old'] },
      ]);
    });

    it('reports a new group without `replaces` when the list is empty', () => {
      startWithStorage();
      init();
      keeperOptions().report('G1', 0, []);
      expect(groupPosts()).toEqual([{ type: 'order-group', id: 'G1', exchangeIndex: 0 }]);
      expect(Object.keys(groupPosts()[0]!)).toEqual(['type', 'id', 'exchangeIndex']);
    });

    it('tells main of a trip', () => {
      startWithStorage();
      init();
      keeperOptions().tripped('live');
      keeperOptions().tripped('live');
      expect(groupPosts()).toEqual([{ type: 'order-group-tripped' }, { type: 'order-group-tripped' }]);
    });

    it('sends the keeper\'s lines to main as diagnostics, as they are', () => {
      startWithStorage();
      init();
      keeperOptions().log('order group: a group is made (a limit of 3 contracts); main is to save it');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'order group: a group is made (a limit of 3 contracts); main is to save it' });
    });

    it('is built in a real run with no storage, as the order client is', () => {
      start();
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeKeeper.builds).toHaveLength(1);
    });

    it.each([
      ['a refused init', () => init({ environment: 'staging', groups: ['g'] })],
      ['a failed init', () => {
        probabilitiesProbe.failSetup = true;
        init({ groups: ['g'] });
      }],
    ])('is not built after %s', async (_name, doInit) => {
      startWithStorage();
      doInit();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeKeeper.builds).toEqual([]);
      control.deliver({ type: 'order-group-saved', id: 'g' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.calls).toEqual([]);
    });

    it('is not built when the order client is not', () => {
      fakeOrders.throwOnClient = true;
      startWithStorage();
      init({ groups: ['g'] });
      expect(fakeOrders.clients).toEqual([]);
      expect(fakeKeeper.builds).toEqual([]);
      expect(logs).toContain('the order client could not be set up');
    });

    it('is not built in a simulated run with no usable simulated Kalshi (no order client)', async () => {
      fakeLive.simulatedRestImpl = async () => ({ environment: 'production' }) as unknown as SyntheticKalshi; // no fetch
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeCatalog.starts.length === 1, 'the catalog');
      expect(fakeKeeper.builds).toEqual([]);
    });

    it('in a simulated run, is built when the simulated Kalshi arrives, and not if a shutdown came first', async () => {
      let release: (fake: SyntheticKalshi) => void = () => undefined;
      fakeLive.simulatedRestImpl = () => new Promise<SyntheticKalshi>((resolve) => (release = resolve));
      startWithStorage();
      init({ synthetic: true });
      expect(fakeKeeper.builds).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      release(SIM);
      await new Promise<void>((r) => setTimeout(r, 10));
      expect(fakeKeeper.builds).toEqual([]);
      expect(fakeKeeper.calls).toEqual([]);
    });

    it('in a simulated run, is built once the simulated Kalshi arrives', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      startWithStorage();
      init({ synthetic: true });
      await until(() => fakeKeeper.builds.length === 1, 'the keeper');
      expect(fakeKeeper.builds[0]!.orders).toBe(ORDER_CLIENT);
    });

    it('a failure to build it is one fixed line to main, and the core goes on without it', async () => {
      fakeKeeper.throwOnBuild = true;
      startWithStorage();
      init();
      expect(exit).not.toHaveBeenCalled();
      expect(lines('order group:')).toEqual(['order group: the keeper could not be started']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(fakeOrders.clients).toHaveLength(1); // the order client is kept
      expect(fakeCatalog.starts).toHaveLength(1);
      control.deliver({ type: 'order-group-saved', id: 'g' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(fakeKeeper.calls).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it("gives it the private feed's group updates, as the same object, with no ledger", () => {
      startWithStorage(); // no ledger here
      init();
      expect(fakeLive.privateListeners).toHaveLength(2); // the keeper's, then the gateway's fill-time listener
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
      expect(fakeKeeper.updates[0]).toBe(UPDATE);
    });

    it('gives it the group updates with a ledger too, which gets no group event', () => {
      const records: unknown[] = [];
      const ledger = { begin: () => undefined, record: (r: unknown) => records.push(r), stop: async () => undefined } as unknown as LedgerServiceLike;
      startWithStorage({ startLedger: () => ledger });
      init();
      expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, the keeper's, the gateway's fill-time listener
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
      expect(records).toEqual([]);
    });

    it('gives it no event that is not a group update', () => {
      startWithStorage();
      init();
      for (const e of [
        { kind: 'fill', fill: {}, raw: '{}' },
        { kind: 'order', order: {} },
        { kind: 'stream-start', channel: 'user_orders' },
        { kind: 'missed', channel: undefined },
      ]) {
        emit(e);
      }
      expect(fakeKeeper.updates).toEqual([]);
    });

    it('drops a group update that comes before the keeper is built (a simulated run waits for the fake), and gives later ones', async () => {
      let release: (fake: SyntheticKalshi) => void = () => undefined;
      fakeLive.simulatedRestImpl = () => new Promise<SyntheticKalshi>((resolve) => (release = resolve));
      startWithStorage();
      init({ synthetic: true });
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([]);
      release(SIM);
      await until(() => fakeKeeper.builds.length === 1, 'the keeper');
      emit(GROUP_EVENT);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
    });

    it('a keeper that throws on an update does not break the next one or the core', () => {
      startWithStorage();
      init();
      fakeKeeper.throwOnUpdateOnce = true;
      expect(() => emit(GROUP_EVENT)).not.toThrow();
      emit(GROUP_EVENT);
      expect(fakeKeeper.calls).toEqual(['onUpdate', 'onUpdate']);
      expect(fakeKeeper.updates).toEqual([UPDATE]);
      expect(exit).not.toHaveBeenCalled();
    });

    it('a private feed that will not take the keeper\'s listener is one fixed line to main, and the core goes on', () => {
      fakeLive.throwOnPrivateListen = true;
      startWithStorage();
      init();
      expect(lines('order group:')).toEqual(['order group: could not listen to the private feed']);
      expect(exit).not.toHaveBeenCalled();
      expect(fakeKeeper.builds).toHaveLength(1);
    });

    it("gives it main's `order-group-saved` after a good init", () => {
      startWithStorage();
      init();
      control.deliver({ type: 'order-group-saved', id: 'G1' });
      expect(fakeKeeper.saved).toEqual(['G1']);
    });

    it('ignores `order-group-saved` before init and once the shutdown began', async () => {
      startWithStorage();
      control.deliver({ type: 'order-group-saved', id: 'G0' }); // before init
      init();
      expect(fakeKeeper.saved).toEqual([]);
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'order-group-saved', id: 'G1' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.saved).toEqual([]);
    });

    it('tells it the keys changed at each keys message, after the order client has them', () => {
      startWithStorage();
      init();
      let seenTrading: string | undefined;
      fakeKeeper.onCall = () => (seenTrading = client().tradingKey()?.keyId);
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(fakeKeeper.calls).toEqual(['keysChanged']);
      expect(seenTrading).toBe(TRADING_ID);
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(fakeKeeper.calls).toEqual(['keysChanged', 'keysChanged']);
    });

    it('tells it the keys changed even when the live module throws on the keys', () => {
      fakeLive.throwOnSetReadKey = true;
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(logs).toContain('a control message failed: keys');
      expect(fakeKeeper.calls).toEqual(['keysChanged']);
    });

    it('a keeper whose keysChanged throws harms nothing: the keys message does not fail, and the next one is delivered', () => {
      fakeKeeper.throwOnKeysChanged = true;
      startWithStorage();
      init();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      expect(fakeKeeper.calls).toEqual(['keysChanged']);
      expect(logs).not.toContain('a control message failed: keys');
      expect(logs.join('\n')).not.toContain('KXSECRET-1');
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(fakeKeeper.calls).toEqual(['keysChanged', 'keysChanged']);
    });

    it('is told of no keys before init, or once the shutdown began', async () => {
      startWithStorage();
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'keys', read: READ, trading: TRADING });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.calls).not.toContain('keysChanged');
    });

    it('is stopped once at the shutdown, ahead of the order writer', async () => {
      const order: string[] = [];
      startWithStorage();
      init();
      const realStop = fakeOrders.writers[0]!.stop;
      fakeOrders.writers[0]!.stop = () => {
        order.push('writer stop');
        realStop();
      };
      fakeKeeper.onCall = (c) => order.push(`keeper ${c}`);
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(order).toEqual(['keeper stop', 'writer stop']);
      expect(fakeKeeper.calls).toEqual(['stop']);
    });

    it('a keeper that throws on stop does not stop the shutdown, and is logged as a fixed phrase', async () => {
      fakeKeeper.throwOnStop = true;
      startWithStorage();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs).toContain('the order group keeper could not be stopped cleanly');
      expect(logs.join(' | ')).not.toContain('KXSECRET');
      expect(fakeOrders.writers[0]!.stopped).toBe(1); // the writer is still stopped
    });

    it('is not built when init fails late (the hub listener throws), and a shutdown has nothing to stop', async () => {
      fakeLive.throwOnFeedListen = true;
      startWithStorage();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeKeeper.builds).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeKeeper.calls).toEqual([]);
    });
  });
});

// The trade ledger (docs/ledger.md; step 6a): built at a good `init` before the live module, given the private feed's fills, stopped in the shutdown.
describe('the trade ledger in the core', () => {
  interface FakeLedger {
    starts: Parameters<NonNullable<CoreDeps['startLedger']>>[0][];
    /** Events across the ledger and the live stand-in, in order. */
    order: string[];
    records: Parameters<LedgerServiceLike['record']>[0][];
    /** The audit rows the ledger was given, in order. */
    audits: Parameters<LedgerServiceLike['addAudit']>[0][];
    /** What `addAudit` answers after it has noted the row (default: `'added'`); a test makes it never answer. */
    auditImpl?: () => Promise<'added'>;
    /** What `stop` does; a test makes it slow or never-ending. */
    stopImpl: () => Promise<void>;
    throwOnStart: boolean;
    throwOnBegin: boolean;
    /** What `isReady` answers (default true). */
    ready: boolean;
    /** The arguments of each `marketFills` call, in order. */
    marketFillsCalls: unknown[][];
    seam: NonNullable<CoreDeps['startLedger']>;
  }

  function makeFakeLedger(): FakeLedger {
    const f: FakeLedger = {
      ready: true,
      marketFillsCalls: [],
      starts: [],
      order: [],
      records: [],
      audits: [],
      stopImpl: async () => undefined,
      throwOnStart: false,
      throwOnBegin: false,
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
          backUpDaily: () => undefined as never,
          addAudit: async (row) => {
            f.audits.push(row);
            return f.auditImpl === undefined ? ('added' as const) : f.auditImpl();
          },
          addOrderStep: () => undefined as never,
          orderKeyFor: () => undefined as never,
          getOrder: () => undefined as never,
          commitOrder: () => undefined as never,
          openOrders: () => undefined as never,
          dayCost: () => undefined as never,
          latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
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
    fakeLedger = makeFakeLedger();
  });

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
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);
  const FILL = { sentinel: 'a fill' } as never;

  it("answers the page's fills from the ledger's market read of the trading account, and not while the ledger is not ready or no account is set; the workspace loads empty", async () => {
    startWithLedger();
    init();
    const port = attach();
    port.send({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the fills are not available' }); // ready, but no keys message yet: no account
    control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
    fakeLedger.ready = false;
    port.send({ type: 'fills', id: 2, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(2)).toEqual({ type: 'error', id: 2, message: 'the fills are not available' });
    expect(fakeLedger.marketFillsCalls).toEqual([]);
    fakeLedger.ready = true;
    port.send({ type: 'fills', id: 3, ticker: 'KXE-1-A', fromTs: 1_799_000_000 });
    expect(await port.reply(3)).toEqual({ type: 'fills-result', id: 3, ticker: 'KXE-1-A', fills: [] });
    expect(fakeLedger.marketFillsCalls).toEqual([['KXE-1-A', 1_799_000_000_000, 2000, 7]]);
    port.send({ type: 'workspace-load', id: 4 });
    expect(await port.reply(4)).toEqual({ type: 'workspace', id: 4, workspace: null });
  });

  it("builds the ledger with the environment's file at init, begins it and starts the live module after it", () => {
    startWithLedger();
    expect(fakeLedger.starts).toEqual([]);
    init({ environment: 'production' });
    expect(fakeLedger.starts).toHaveLength(1);
    expect(fakeLedger.starts[0]).toMatchObject({ environment: 'production', file: path.join(tmp.dir, 'production', 'ledger.db') });
    expect(fakeLedger.order.slice(0, 2)).toEqual(['ledger begin', 'live start']);
  });

  it('builds none without a seam or a worker path, and none when init is refused', () => {
    start();
    init();
    expect(fakeLive.privateListeners).toHaveLength(2); // the order group keeper's and the gateway's fill-time listener only: no ledger's
    startWithLedger();
    init({ environment: 'staging' });
    expect(fakeLedger.starts).toEqual([]);
  });

  it("gives a fill the private feed hears to the ledger: source 'feed', Kalshi's text as received, and the core's time", () => {
    startWithLedger();
    init();
    expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
    const before = Date.now();
    void fakeLive.privateListeners[0]!({ kind: 'fill', fill: FILL, raw: '{"type":"fill","raw":"as received"}' } as unknown as PrivateEvent);
    const after = Date.now();
    expect(fakeLedger.records).toHaveLength(1);
    const rec = fakeLedger.records[0]!;
    expect(rec.source).toBe('feed');
    expect(rec.raw).toBe('{"type":"fill","raw":"as received"}');
    expect(rec.fill).toBe(FILL);
    expect(rec.receivedAtMs).toBeGreaterThanOrEqual(before);
    expect(rec.receivedAtMs).toBeLessThanOrEqual(after);
  });

  it('gives it no other private event', () => {
    startWithLedger();
    init();
    const listener = fakeLive.privateListeners[0]!;
    for (const e of [
      { kind: 'order', order: {} },
      { kind: 'group', update: {} },
      { kind: 'stream-start', channel: 'fill' },
      { kind: 'missed', channel: undefined, why: 'unreadable' },
      { kind: 'state', state: 'live' },
    ]) void listener(e as unknown as PrivateEvent);
    expect(fakeLedger.records).toEqual([]);
  });

  it('registers the listener before any keys message can give the feed a key', () => {
    startWithLedger();
    init();
    expect(fakeLive.readKeysAtPrivateListen).toEqual([0, 0, 0]); // the ledger's listener, the order group keeper's, and the gateway's fill-time listener
    expect(fakeLive.readKeys).toEqual([]);
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1);
  });

  it('tells main in a fixed phrase, and goes on, when the ledger cannot be built', () => {
    fakeLedger.throwOnStart = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1); // the live module started
    expect(fakeLive.privateListeners).toHaveLength(2); // no ledger's listener: the order group keeper's and the gateway's fill-time listener only
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1); // and the core answers its messages
  });

  it('says the same, and gives it no fills, when the ledger cannot begin', () => {
    fakeLedger.throwOnBegin = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLive.privateListeners).toHaveLength(2); // no ledger's listener: the order group keeper's and the gateway's fill-time listener only
  });

  it('gives a ledger that could not begin no later fill, and its shutdown is safe and does not stop it', async () => {
    fakeLedger.throwOnBegin = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    for (const l of fakeLive.privateListeners) void l({ kind: 'fill', fill: FILL, raw: '{}' } as unknown as PrivateEvent);
    expect(fakeLedger.records).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.records).toEqual([]);
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(0); // it was dropped: nothing to stop
  });

  it("answers only once a slow ledger stop has settled, with no owner's files (a failed init), and within the bound", async () => {
    let release!: () => void;
    fakeLedger.stopImpl = () => new Promise<void>((r) => (release = r));
    fakeLive.throwOnFeedListen = true;
    startWithLedger();
    attach(); // its channel is built again at init, with the hub, and that throws: no owner's files, but the ledger had started
    init();
    expect(exit).toHaveBeenCalledWith(1);
    const t0 = Date.now();
    control.deliver({ type: 'shutdown' });
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(control.count('shutdown-complete')).toBe(0); // the answer waits for the ledger's stop
    release();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("tells main the ledger's lines, each starting `ledger: `", () => {
    startWithLedger();
    init();
    fakeLedger.starts[0]!.log('ledger: ready');
    fakeLedger.starts[0]!.log('worker started');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: ready', 'ledger: worker started']));
  });

  describe("main's audit rows (step 9c-iii)", () => {
    const EARLY_DROPPED = 'audit rows came before the ledger was up and were dropped';
    const UNREADABLE = 'an audit row from main could not be read';
    const LATE = 'ledger: audit rows came after the shutdown began and were not written';
    const mainRow = (n: number): Record<string, unknown> => ({ type: 'audit', atMs: 1_000 + n, kind: 'lock', outcome: 'locked' });

    it("gives main's message to the ledger as a row with source 'main', its fields exact, and a code only when it came with one", async () => {
      startWithLedger();
      init();
      control.deliver({ type: 'audit', atMs: 1_700_000_000_000, kind: 'latch', outcome: 'pressed', code: 'tray' });
      control.deliver({ type: 'audit', atMs: 1_700_000_000_500, kind: 'unlock', outcome: 'unlocked' });
      await until(() => fakeLedger.audits.length === 2, 'both rows');
      expect(fakeLedger.audits).toEqual([
        { atMs: 1_700_000_000_000, source: 'main', kind: 'latch', outcome: 'pressed', code: 'tray' },
        { atMs: 1_700_000_000_500, source: 'main', kind: 'unlock', outcome: 'unlocked' },
      ]);
      expect('code' in fakeLedger.audits[1]!).toBe(false);
      expect(logs).not.toContain(UNREADABLE);
    });

    it('does not take a code that is not text', async () => {
      startWithLedger();
      init();
      control.deliver({ type: 'audit', atMs: 5, kind: 'lock', outcome: 'locked', code: 7 });
      await until(() => fakeLedger.audits.length === 1, 'the row');
      expect(fakeLedger.audits[0]).toEqual({ atMs: 5, source: 'main', kind: 'lock', outcome: 'locked' });
    });

    it('holds a row that comes before the ledger is up, and writes it once the ledger is built, in order', async () => {
      startWithLedger();
      control.deliver(mainRow(1));
      control.deliver(mainRow(2));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toEqual([]);
      init();
      control.deliver(mainRow(3));
      await until(() => fakeLedger.audits.length === 3, 'the three rows');
      expect(fakeLedger.audits.map((r) => r.atMs)).toEqual([1_001, 1_002, 1_003]);
      expect(logs).not.toContain(EARLY_DROPPED);
    });

    it('holds 100 early rows, drops the 101st and later with one line, and writes the 100 once the ledger is up', async () => {
      startWithLedger();
      for (let n = 1; n <= 100; n++) control.deliver(mainRow(n));
      expect(logs).not.toContain(EARLY_DROPPED);
      control.deliver(mainRow(101));
      control.deliver(mainRow(102));
      expect(logs.filter((l) => l === EARLY_DROPPED)).toHaveLength(1);
      init();
      await until(() => fakeLedger.audits.length === 100, 'the held rows');
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(100);
      expect(fakeLedger.audits.map((r) => r.atMs)).toEqual(Array.from({ length: 100 }, (_v, i) => 1_001 + i));
      expect(logs.filter((l) => l === EARLY_DROPPED)).toHaveLength(1);
    });

    it.each([
      ['no time', { type: 'audit', kind: 'lock', outcome: 'locked' }],
      ['a time that is text', { type: 'audit', atMs: '5', kind: 'lock', outcome: 'locked' }],
      ['no kind', { type: 'audit', atMs: 5, outcome: 'locked' }],
      ['a kind that is a number', { type: 'audit', atMs: 5, kind: 3, outcome: 'locked' }],
      ['no outcome', { type: 'audit', atMs: 5, kind: 'lock' }],
      ['an outcome that is null', { type: 'audit', atMs: 5, kind: 'lock', outcome: null }],
    ])('logs one fixed line for a message with %s, and writes nothing', async (_name, bad) => {
      startWithLedger();
      init();
      control.deliver(bad);
      expect(logs.filter((l) => l === UNREADABLE)).toHaveLength(1);
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toEqual([]);
    });

    it('logs the line for a malformed message before the ledger is up too, and holds nothing for it', async () => {
      startWithLedger();
      control.deliver({ type: 'audit', atMs: 'x', kind: 'lock', outcome: 'locked' });
      expect(logs.filter((l) => l === UNREADABLE)).toHaveLength(1);
      init();
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toEqual([]);
    });

    it('says at the shutdown how many rows were not yet written, and writes none after the stop', async () => {
      fakeLedger.auditImpl = () => new Promise<'added'>(() => undefined); // the ledger never answers: the rows stay queued
      startWithLedger();
      init();
      for (let n = 1; n <= 3; n++) control.deliver(mainRow(n));
      await until(() => fakeLedger.audits.length === 1, 'the first write');
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(diagnostics().filter((d) => d.includes('audit rows not yet written'))).toEqual(['ledger: 3 audit rows not yet written at shutdown']);
      expect(diagnostics().filter((d) => d === LATE)).toEqual([]);
      control.deliver(mainRow(4));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(1); // nothing after the stop
      expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]); // and the first one after it is said
      control.deliver(mainRow(5));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(1);
      expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]); // once only
    });

    it('says nothing at the shutdown when every row was written, and takes no row after it', async () => {
      startWithLedger();
      init();
      control.deliver(mainRow(1));
      await until(() => fakeLedger.audits.length === 1, 'the row');
      await new Promise<void>((r) => setTimeout(r, 20));
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(diagnostics().filter((d) => d.includes('audit rows'))).toEqual([]);
      control.deliver(mainRow(2));
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(fakeLedger.audits).toHaveLength(1);
      expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
    });

    describe("the writer's life (built after the ledger begins, stopped once, before the ledger)", () => {
      const NOT_WRITTEN = 'audit rows not yet written';
      beforeEach(() => {
        auditProbe.throwOnBuild = false;
        auditProbe.throwOnAdd = false;
        auditProbe.builds = 0;
        auditProbe.adds = 0;
        auditProbe.stops = 0;
        auditProbe.note = (what) => fakeLedger.order.push(what);
      });
      afterEach(() => {
        auditProbe.throwOnBuild = false;
        auditProbe.throwOnAdd = false;
        auditProbe.note = undefined;
      });

      it("builds the writer once the ledger is begun, and stops it in the shutdown's synchronous step after the live module's and before the ledger's, once", async () => {
        startWithLedger();
        init();
        control.deliver(mainRow(1));
        expect(auditProbe.builds).toBe(1);
        expect(fakeLedger.order.slice(0, 3)).toEqual(['ledger begin', 'audit built', 'live start']);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'both answers');
        expect(auditProbe.stops).toBe(1); // the writer itself is stopped, once
        expect(fakeLedger.order.filter((x) => x === 'audit stop')).toHaveLength(1);
        expect(fakeLedger.order.indexOf('audit stop')).toBeGreaterThan(fakeLedger.order.indexOf('live stopSync'));
        expect(fakeLedger.order.indexOf('audit stop')).toBeLessThan(fakeLedger.order.indexOf('ledger stop'));
        // and a row after it is turned away without reaching the writer
        const addsBefore = auditProbe.adds;
        control.deliver(mainRow(2));
        expect(auditProbe.adds).toBe(addsBefore);
        expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
      });

      it('builds no writer when the ledger cannot be begun', () => {
        fakeLedger.throwOnBegin = true;
        startWithLedger();
        init();
        expect(diagnostics()).toContain('ledger: could not be started');
        expect(auditProbe.builds).toBe(0);
      });

      it('builds no writer when a quit begins while the ledger is being built', async () => {
        startWithLedger({
          startLedger: (o) => {
            control.deliver({ type: 'shutdown' });
            return fakeLedger.seam(o);
          },
        });
        init();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(auditProbe.builds).toBe(0);
        control.deliver(mainRow(1));
        expect(auditProbe.adds).toBe(0);
        expect(fakeLedger.audits).toEqual([]);
      });

      it('tells main with one fixed line, and goes on, when the writer cannot be built', () => {
        auditProbe.throwOnBuild = true;
        startWithLedger();
        init();
        expect(diagnostics().filter((d) => d === 'ledger: the audit log could not be started')).toHaveLength(1);
        expect(exit).not.toHaveBeenCalled();
        expect(fakeLedger.order).toContain('live start');
        expect(JSON.stringify([logs, control.posted])).not.toContain('build failed');
      });

      it('logs one fixed line, and takes the next row, when the writer cannot queue a row', () => {
        auditProbe.throwOnAdd = true;
        startWithLedger();
        init();
        expect(() => control.deliver(mainRow(1))).not.toThrow();
        expect(logs.filter((l) => l === 'an audit row could not be queued')).toHaveLength(1);
        control.deliver(mainRow(2));
        expect(logs.filter((l) => l === 'an audit row could not be queued')).toHaveLength(2);
        expect(auditProbe.adds).toBe(2);
        expect(JSON.stringify([logs, control.posted])).not.toContain('add failed');
      });

      it('stops the writer at once when init fails after the ledger started, says its one unwritten row, takes no row after, and does not stop it again at the shutdown', async () => {
        fakeLedger.auditImpl = () => new Promise<'added'>(() => undefined); // the ledger never answers: the row stays queued
        fakeLive.throwOnFeedListen = true;
        startWithLedger();
        attach();
        control.deliver(mainRow(1)); // held until the writer is built
        init();
        expect(exit).toHaveBeenCalledWith(1);
        expect(auditProbe.stops).toBe(1); // at once, not left to a shutdown that may never come
        expect(fakeLedger.order).toEqual(['ledger begin', 'audit built', 'live start', 'live stopSync', 'audit stop', 'ledger stop']);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toEqual(['ledger: 1 audit rows not yet written at shutdown']); // one row is said too
        expect(fakeLedger.audits).toHaveLength(1);
        control.deliver(mainRow(2));
        expect(auditProbe.adds).toBe(1); // the row after the stop does not reach the writer
        expect(fakeLedger.audits).toHaveLength(1);
        expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(auditProbe.stops).toBe(1);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toHaveLength(1);
      });

      it('stops the writer at once when the private feed cannot be listened to, takes no row after, and does not stop it again at the shutdown', async () => {
        fakeLedger.auditImpl = () => new Promise<'added'>(() => undefined);
        fakeLive.throwOnPrivateListen = true;
        startWithLedger();
        control.deliver(mainRow(1));
        control.deliver(mainRow(2));
        init();
        expect(auditProbe.stops).toBe(1);
        expect(fakeLedger.order).toEqual(['ledger begin', 'audit built', 'live start', 'audit stop', 'ledger stop']);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toEqual(['ledger: 2 audit rows not yet written at shutdown']);
        const addsBefore = auditProbe.adds;
        control.deliver(mainRow(3));
        expect(auditProbe.adds).toBe(addsBefore);
        expect(fakeLedger.audits).toHaveLength(1);
        expect(diagnostics().filter((d) => d === LATE)).toEqual([LATE]);
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(auditProbe.stops).toBe(1);
        expect(diagnostics().filter((d) => d.includes(NOT_WRITTEN))).toHaveLength(1);
      });
    });
  });

  it('keeps going, with a fixed phrase, when the private feed cannot be listened to, and stops the ledger so none is left looking ready', async () => {
    fakeLive.throwOnPrivateListen = true;
    startWithLedger();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeLive.started).toHaveLength(1);
    expect(fakeLedger.order).toEqual(['ledger begin', 'live start', 'ledger stop']); // stopped at once, not left to the shutdown
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1); // the core goes on and answers its messages
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1); // and the shutdown does not stop it again
  });

  it('answers only once a ledger stopped after a failed registration has stopped, within the bound', async () => {
    let release!: () => void;
    fakeLedger.stopImpl = () => new Promise<void>((r) => (release = r));
    fakeLive.throwOnPrivateListen = true;
    startWithLedger();
    init();
    control.deliver({ type: 'shutdown' });
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(control.count('shutdown-complete')).toBe(0); // the shutdown waits for the same stop
    release();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
  });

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
    expect(fakeLedger.order.indexOf('ledger stop')).toBeGreaterThan(fakeLedger.order.indexOf('live stopSync')); // after the live module's synchronous stop
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(control.count('shutdown-complete')).toBe(0); // and the answer waits for the ledger
    release();
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.slice(-2)).toEqual(['ledger stop', 'answer']);
  });

  it("stops the ledger once, after the live module's synchronous stop, when init fails after the ledger started, and main hears only the fixed lines", async () => {
    fakeLive.throwOnFeedListen = true;
    startWithLedger();
    attach(); // its channel is built again at init, with the hub, and that throws: the ledger and the live module had started
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(fakeLedger.order).toEqual(['ledger begin', 'live start', 'live stopSync', 'ledger stop']); // at once, not left to a shutdown that may never come
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order.filter((x) => x === 'ledger stop')).toHaveLength(1);
    expect(diagnostics()).toEqual(['init failed: the saved files could not be set up']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('listen failed');
  });

  it("stops the ledger once, and in the same timed step as the storage's stop", async () => {
    let storageStops = 0;
    startWithLedger({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: () => ({
        service: {} as never,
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

  it('answers within the bound, with a fixed line, when the ledger stop rejects', async () => {
    fakeLedger.stopImpl = () => Promise.reject(new Error('C:\\secret\\ledger.db is locked'));
    startWithLedger();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the ledger could not be stopped cleanly');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops nothing when init never came', async () => {
    startWithLedger();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(fakeLedger.order).toEqual([]);
  });
});

// The hourly account-records reader (docs/ledger.md; step 6b): built once with the REST client and the ledger, signing with the read key the core holds,
// and stopped in the shutdown's synchronous step ahead of the ledger. The reader is a stand-in (`ledger/account-records.test.ts` covers the real one).
describe('the account records in the core', () => {
  const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0001';
  const READ = { keyId: READ_ID, pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startAccountRecords']>>[0][];
    /** Events across the reader and the ledger, in order. */
    order: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], throwOnBuild: false, throwOnStart: false, throwOnStop: false };
    ledgerStub = {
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
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const readerSeam: NonNullable<CoreDeps['startAccountRecords']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\records.db is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('records start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\records.db is locked');
      },
      stop: () => {
        seen.order.push('records stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\records.db is locked');
      },
    };
  };

  /** The core with a storage (so the REST client is built), the ledger stand-in and the reader stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startAccountRecords: readerSeam, ...over });

  it('builds the reader at a good init with the REST client and the ledger, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(seen.order).toEqual(['records start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeCatalog.starts).toHaveLength(1); // the REST client exists
    expect(seen.options).toEqual([]);
  });

  it('builds it, and stops it at shutdown, although the storage did not start (the catalog does not)', async () => {
    start({ startLedger: () => ledgerStub, startAccountRecords: readerSeam });
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.order).toEqual(['records start']);
    expect(fakeCatalog.starts).toEqual([]);
    expect(logs.filter((l) => l === 'the catalog does not start: the storage did not start')).toHaveLength(1);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
  });

  it('builds none when the REST client cannot be built, and the catalog line is as before', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(fakeCatalog.restCalls).toHaveLength(1);
    expect(seen.options).toEqual([]);
    expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    expect(fakeCatalog.starts).toEqual([]);
  });

  it('builds none with neither a ledger nor a storage', () => {
    start({ startAccountRecords: readerSeam });
    init();
    expect(seen.options).toEqual([]);
    expect(fakeCatalog.restCalls).toEqual([]);
  });

  it('builds none when init is refused', () => {
    begin();
    init({ environment: 'staging' });
    expect(seen.options).toEqual([]);
  });

  it('builds none when the ledger was dropped for not hearing the private feed', () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(seen.options).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  it('gives the reader the read key the keys messages set: a good key gives its auth, null or a bad one gives none, and no key text is logged', () => {
    begin();
    init();
    const auth = seen.options[0]!.auth;
    expect(auth()).toBeUndefined(); // no key yet
    control.deliver({ type: 'keys', read: READ, trading: null });
    expect(auth()?.keyId).toBe(READ_ID);
    expect(typeof auth()?.signer.sign).toBe('function');
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(auth()).toBeUndefined();
    control.deliver({ type: 'keys', read: READ, trading: null });
    expect(auth()?.keyId).toBe(READ_ID);
    control.deliver({ type: 'keys', read: { keyId: READ_ID, pem: 'ZZSECRETPEMBODY' }, trading: null });
    expect(auth()).toBeUndefined(); // a key that cannot be loaded leaves no older key in use
    const text = JSON.stringify([logs, control.posted]);
    expect(text).not.toContain('ZZSECRET');
    expect(text).not.toContain(READ.pem);
    expect(text).not.toContain(READ_ID);
  });

  it('tells main one fixed line, and goes on, when the reader cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: account records could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the catalog started after it
    expect(fakeOrders.clients).toHaveLength(1);
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(fakeLive.readKeys).toHaveLength(1); // and the core answers its messages
  });

  it('says the same, stops the reader and goes on, when it cannot start', () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: account records could not be started');
    expect(seen.order).toEqual(['records start', 'records stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
  });

  it("stops the reader once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'records stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the reader cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the account records could not be stopped cleanly');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the reader, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws: after the REST client and the reader were built
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['records start', 'records stop', 'ledger stop']); // none stopped twice
  });

  it('builds none, in a simulated run, once a quit has begun', async () => {
    begin();
    init({ synthetic: true });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
  });
});

// The year-end recorder (KaDesk's decisions 22 point 7 and 23 point 2; step 6b): built beside the account-records reader, under the same conditions, with the same
// read key, and stopped in the shutdown's synchronous step ahead of the ledger. The recorder is a stand-in (`ledger/year-end.test.ts` covers the real one).
describe('the year-end recorder in the core', () => {
  const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0002';
  const READ = { keyId: READ_ID, pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startYearEnd']>>[0][];
    /** Events across the recorder and the ledger, in order. */
    order: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], throwOnBuild: false, throwOnStart: false, throwOnStop: false };
    ledgerStub = {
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
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const yearEndSeam: NonNullable<CoreDeps['startYearEnd']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\year-end.db is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('year-end start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\year-end.db is locked');
      },
      stop: () => {
        seen.order.push('year-end stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\year-end.db is locked');
      },
    };
  };

  /** The core with a storage (so the REST client is built), the ledger stand-in and the recorder stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startYearEnd: yearEndSeam, ...over });

  it('builds the recorder at a good init with the REST client and the ledger, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(seen.order).toEqual(['year-end start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeCatalog.starts).toHaveLength(1); // the REST client exists
    expect(seen.options).toEqual([]);
  });

  it('builds it, and stops it at shutdown, although the storage did not start (the catalog does not)', async () => {
    start({ startLedger: () => ledgerStub, startYearEnd: yearEndSeam });
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.client).toBe(REST_CLIENT);
    expect(seen.order).toEqual(['year-end start']);
    expect(fakeCatalog.starts).toEqual([]);
    expect(logs.filter((l) => l === 'the catalog does not start: the storage did not start')).toHaveLength(1);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
  });

  it('builds none when the REST client cannot be built, and the catalog line is as before', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(fakeCatalog.restCalls).toHaveLength(1);
    expect(seen.options).toEqual([]);
    expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
    expect(fakeCatalog.starts).toEqual([]);
  });

  it('builds none with neither a ledger nor a storage', () => {
    start({ startYearEnd: yearEndSeam });
    init();
    expect(seen.options).toEqual([]);
    expect(fakeCatalog.restCalls).toEqual([]);
  });

  it('builds none when init is refused', () => {
    begin();
    init({ environment: 'staging' });
    expect(seen.options).toEqual([]);
  });

  it('builds none when the ledger was dropped for not hearing the private feed', () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(seen.options).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  it('gives the recorder the read key the keys messages set, and logs no key text', () => {
    begin();
    init();
    const auth = seen.options[0]!.auth;
    expect(auth()).toBeUndefined(); // no key yet
    control.deliver({ type: 'keys', read: READ, trading: null });
    expect(auth()?.keyId).toBe(READ_ID);
    control.deliver({ type: 'keys', read: null, trading: null });
    expect(auth()).toBeUndefined();
    const text = JSON.stringify([logs, control.posted]);
    expect(text).not.toContain(READ.pem);
    expect(text).not.toContain(READ_ID);
  });

  it('tells main one fixed line, and goes on, when the recorder cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: the year-end values could not be started');
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the catalog started after it
    expect(fakeOrders.clients).toHaveLength(1);
  });

  it('says the same, stops the recorder and goes on, when it cannot start', () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: the year-end values could not be started');
    expect(seen.order).toEqual(['year-end start', 'year-end stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
  });

  it("stops the recorder once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'year-end stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the recorder cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the year-end recorder could not be stopped cleanly');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the recorder, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach();
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['year-end start', 'year-end stop', 'ledger stop']); // none stopped twice
  });

  it('builds none, in a simulated run, once a quit has begun', async () => {
    begin();
    init({ synthetic: true });
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
  });
});

// The ledger's daily backup schedule (docs/ledger.md; step 6c): built once with the ledger (needing neither the storage nor the REST client), and stopped in the
// shutdown's synchronous step ahead of the ledger. The schedule is a stand-in (`ledger/ledger-backup.test.ts` covers the real one).
describe('the ledger backups in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startLedgerBackups']>>[0][];
    /** Events across the schedule and the ledger, in order. */
    order: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], throwOnBuild: false, throwOnStart: false, throwOnStop: false };
    ledgerStub = {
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
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const backupsSeam: NonNullable<CoreDeps['startLedgerBackups']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\backups is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('backups start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\backups is locked');
      },
      stop: () => {
        seen.order.push('backups stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\backups is locked');
      },
    };
  };

  /** The core with a storage, the ledger stand-in and the schedule stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startLedgerBackups: backupsSeam, ...over });

  it('builds the schedule once, at a good init, with the ledger and a log, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(typeof seen.options[0]!.log).toBe('function');
    expect(seen.order).toEqual(['backups start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['backups start']);
  });

  it('builds it although the storage did not start (the catalog does not)', () => {
    start({ startLedger: () => ledgerStub, startLedgerBackups: backupsSeam });
    init();
    expect(seen.options).toHaveLength(1);
    expect(fakeCatalog.starts).toEqual([]);
    expect(seen.order).toEqual(['backups start']);
  });

  it('builds it although the REST client cannot be built', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['backups start']);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
  });

  it('builds none when the ledger cannot be started', () => {
    begin({
      startLedger: () => {
        throw new Error('C:\\secret\\ledger.db is locked');
      },
    });
    init();
    expect(diagnostics()).toContain('ledger: could not be started');
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
  });

  it('builds none when init is refused', () => {
    begin();
    init({ environment: 'staging' });
    expect(seen.options).toEqual([]);
  });

  it("passes the schedule's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log('ledger: the daily backup was made');
    seen.options[0]!.log('the daily backup was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: the daily backup was made', 'ledger: the daily backup was skipped']));
    expect(diagnostics()).not.toContain('ledger: ledger: the daily backup was made');
  });

  it('tells main one fixed line, and goes on, when the schedule cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: the daily backup could not be started')).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the init went on to the catalog
    expect(fakeOrders.clients).toHaveLength(1);
  });

  it('starts the schedule only after the ledger has begun', () => {
    ledgerStub.begin = () => void seen.order.push('ledger begin');
    begin();
    init();
    expect(seen.order).toEqual(['ledger begin', 'backups start']);
  });

  it('keeps the ledger when the schedule cannot be built: it is not dropped, and the shutdown still stops it', async () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics()).not.toContain('ledger: could not be started');
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['ledger stop']);
  });

  it('says the same, stops the schedule and goes on, when it cannot start', () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: the daily backup could not be started')).toHaveLength(1);
    expect(seen.order).toEqual(['backups start', 'backups stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
  });

  it("stops the schedule once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'backups stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the schedule cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the ledger backups could not be stopped cleanly');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the schedule, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']); // none stopped twice
  });

  it('stops the schedule with the ledger when the private feed cannot be listened to, and not again at shutdown', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(exit).not.toHaveBeenCalled();
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']); // stopped at once, not left to the shutdown
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['backups start', 'backups stop', 'ledger stop']);
  });

  it("stops the schedule alongside the reader and the recorder, ahead of the ledger's stop, at shutdown", async () => {
    const order = seen.order;
    begin({
      startAccountRecords: () => ({ start: () => void order.push('records start'), stop: () => void order.push('records stop') }),
      startYearEnd: () => ({ start: () => void order.push('year-end start'), stop: () => void order.push('year-end stop') }),
    });
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(order.indexOf('backups stop')).toBeGreaterThan(-1);
    expect(order.indexOf('backups stop')).toBeLessThan(order.indexOf('ledger stop'));
    expect(order.indexOf('records stop')).toBeLessThan(order.indexOf('ledger stop'));
    expect(order.indexOf('year-end stop')).toBeLessThan(order.indexOf('ledger stop'));
    expect(order.filter((x) => x === 'backups stop')).toHaveLength(1);
  });
});

// The order tracker (docs/order-entry.md; step 7b-i): built once with the ledger, hears the private feed's order updates through the fills' listener, and stops in
// the shutdown's synchronous step ahead of the ledger. The tracker is a stand-in (`ledger/order-tracker.test.ts` covers the real one).
describe('the order tracker in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startOrderTracker']>>[0][];
    /** Events across the tracker and the ledger, in order. */
    order: string[];
    heard: PrivateEvent[];
    records: unknown[];
    throwOnBuild: boolean;
    throwOnStop: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = { options: [], order: [], heard: [], records: [], throwOnBuild: false, throwOnStop: false };
    ledgerStub = {
      begin: () => undefined,
      record: (r: unknown) => void seen.records.push(r),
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
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    } as unknown as LedgerServiceLike;
  });

  const trackerSeam: NonNullable<CoreDeps['startOrderTracker']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\orders is locked');
    seen.options.push(opts);
    return {
      onPrivate: (e) => void seen.heard.push(e),
      record: () => undefined,
      pending: () => 0,
      holds: () => false,
      stop: () => {
        seen.order.push('tracker stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\orders is locked');
      },
    };
  };

  /** The core with a storage, the ledger stand-in and the tracker stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({ storageWorkerPath: 'storage-worker.cjs', startStorage: fakeStorage, startLedger: () => ledgerStub, startOrderTracker: trackerSeam, ...over });

  const ORDER_EVENT = { kind: 'order', order: { orderId: 'K-1', status: 'resting' } } as unknown as PrivateEvent;
  const FILL_EVENT = { kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{"type":"fill"}' } as unknown as PrivateEvent;

  it('builds the tracker once, at a good init, with the ledger and a log', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
    expect(typeof seen.options[0]!.log).toBe('function');
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
  });

  it('builds the tracker when the core has a ledger but no storage', () => {
    begin({ storageWorkerPath: undefined, startStorage: undefined });
    init();
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!.ledger).toBe(ledgerStub);
  });

  it('builds the tracker after the ledger is begun', () => {
    const steps: string[] = [];
    ledgerStub = { ...ledgerStub, begin: () => void steps.push('ledger begin') } as unknown as LedgerServiceLike;
    begin({
      startOrderTracker: (opts) => {
        steps.push('tracker build');
        return trackerSeam(opts);
      },
    });
    init();
    expect(steps).toEqual(['ledger begin', 'tracker build']);
  });

  it("passes the tracker's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log('ledger: an order step was kept');
    seen.options[0]!.log('an order step was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: an order step was kept', 'ledger: an order step was skipped']));
    expect(diagnostics()).not.toContain('ledger: ledger: an order step was kept');
    expect(logs).not.toContain('ledger: an order step was kept'); // to main, not to the core's own log
  });

  it('gives an order event the private feed hears to the tracker', () => {
    begin();
    init();
    expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
    void fakeLive.privateListeners[0]!(ORDER_EVENT);
    expect(seen.heard).toEqual([ORDER_EVENT]);
    expect(seen.records).toEqual([]); // an order update is not a fill
  });

  it('does not give a fill to the tracker: the fill still reaches the ledger', () => {
    begin();
    init();
    void fakeLive.privateListeners[0]!(FILL_EVENT);
    expect(seen.heard).toEqual([]);
    expect(seen.records).toHaveLength(1);
    expect(seen.records[0]).toMatchObject({ source: 'feed', raw: '{"type":"fill"}' });
  });

  it('tells main one fixed line, and goes on, when the tracker cannot be built', () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === 'ledger: the order tracker could not be started')).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the init went on to the catalog
    expect(fakeOrders.clients).toHaveLength(1);
    expect(diagnostics()).not.toContain('ledger: could not be started'); // the ledger is kept
    expect(seen.order).not.toContain('ledger stop'); // and not stopped: only the tracker failed
    void fakeLive.privateListeners[0]!(ORDER_EVENT); // an order event with no tracker is dropped quietly
    expect(seen.heard).toEqual([]);
  });

  it("stops the tracker once, synchronously, ahead of the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'tracker stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the tracker cannot be stopped', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the order tracker could not be stopped cleanly');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('stops the tracker, then the ledger, once, when init fails after both started', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']); // none stopped twice
  });

  it('stops the tracker with the ledger when the private feed cannot be listened to, and not again at shutdown', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(exit).not.toHaveBeenCalled();
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']); // stopped at once, not left to the shutdown
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
  });
});

// The order reconciler (docs/order-entry.md; step 7b-ii): built once the ledger, the order tracker, the order client and the REST client all exist, told by the
// tracker of a step for an order the store lacks, and stopped beside the tracker (ahead of it). The reconciler is a stand-in (`ledger/order-reconciler.test.ts`
// covers the real one). In a real run the order client is the last of the four to exist.
describe('the order reconciler in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  const TRACKER = { onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => undefined };

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startOrderReconciler']>>[0][];
    trackerOptions: Parameters<NonNullable<CoreDeps['startOrderTracker']>>[0][];
    /** Events across the tracker, the reconciler and the ledger, in order. */
    order: string[];
    lacked: OrderStepInput[];
    rechecks: string[];
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
    /** The private events the tracker stand-in was given, and the updates the reconciler stand-in was given (the objects as passed). */
    heard: unknown[];
    updates: unknown[];
    /** `'tracker onPrivate'` and `'reconciler onUpdate'`, in the order they were called. */
    calls: string[];
    throwOnHeard: boolean;
    throwOnUpdate: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);
  const FIXED_LINE = 'ledger: the order check could not be started';

  beforeEach(() => {
    seen = {
      options: [],
      trackerOptions: [],
      order: [],
      lacked: [],
      rechecks: [],
      throwOnBuild: false,
      throwOnStart: false,
      throwOnStop: false,
      heard: [],
      updates: [],
      calls: [],
      throwOnHeard: false,
      throwOnUpdate: false,
    };
    ledgerStub = {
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
      getOrder: () => undefined as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        seen.order.push('ledger stop');
      },
    };
  });

  const trackerSeam: NonNullable<CoreDeps['startOrderTracker']> = (opts) => {
    seen.trackerOptions.push(opts);
    return {
      ...TRACKER,
      onPrivate: (e) => {
        seen.calls.push('tracker onPrivate');
        seen.heard.push(e);
        if (seen.throwOnHeard) throw new Error('C:\\secret\\orders is locked');
      },
      stop: () => void seen.order.push('tracker stop'),
    };
  };

  const reconcilerSeam: NonNullable<CoreDeps['startOrderReconciler']> = (opts) => {
    if (seen.throwOnBuild) throw new Error('C:\\secret\\orders is locked');
    seen.options.push(opts);
    return {
      start: () => {
        seen.order.push('reconciler start');
        if (seen.throwOnStart) throw new Error('C:\\secret\\orders is locked');
      },
      stop: () => {
        seen.order.push('reconciler stop');
        if (seen.throwOnStop) throw new Error('C:\\secret\\orders is locked');
      },
      onLacked: (step) => void seen.lacked.push(step),
      onUpdate: (update) => {
        seen.calls.push('reconciler onUpdate');
        seen.updates.push(update);
        if (seen.throwOnUpdate) throw new Error('C:\\secret\\orders is locked');
      },
      recheck: () => void seen.rechecks.push('recheck'),
      ready: () => false,
    };
  };

  /** The core with a storage, the ledger stand-in, the tracker stand-in and the reconciler stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: fakeStorage,
      startLedger: () => ledgerStub,
      startOrderTracker: trackerSeam,
      startOrderReconciler: reconcilerSeam,
      ...over,
    });

  it('builds the reconciler once, at a good init, with the ledger, the tracker, the order client, a fee lookup and a log, and starts it once', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    const o = seen.options[0]!;
    expect(o.ledger).toBe(ledgerStub);
    expect(o.orders).toBe(ORDER_CLIENT);
    expect(o.steps).toMatchObject({ onPrivate: expect.any(Function), record: expect.any(Function), stop: expect.any(Function) });
    expect(typeof o.feeOf).toBe('function');
    expect(typeof o.log).toBe('function');
    expect(seen.order).toEqual(['reconciler start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['reconciler start']);
  });

  it('gives the reconciler the tracker the core built', () => {
    let built: unknown;
    begin({
      startOrderTracker: (opts) => {
        built = trackerSeam(opts);
        return built as never;
      },
    });
    init();
    expect(seen.options[0]!.steps).toBe(built);
  });

  it('builds it with no storage too (the ledger and the REST client exist, the catalog does not)', () => {
    begin({ storageWorkerPath: undefined, startStorage: undefined });
    init();
    expect(fakeCatalog.starts).toEqual([]);
    expect(seen.options).toHaveLength(1);
  });

  it("passes the reconciler's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log('ledger: an order was added');
    seen.options[0]!.log('an order was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(['ledger: an order was added', 'ledger: an order was skipped']));
    expect(diagnostics()).not.toContain('ledger: ledger: an order was added');
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.options).toEqual([]);
  });

  it('builds none when the ledger could not be started', () => {
    begin({
      startLedger: () => {
        throw new Error('C:\\secret\\ledger.db is locked');
      },
    });
    init();
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.options).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  it('builds none when the tracker could not be built', () => {
    begin({
      startOrderTracker: () => {
        throw new Error('C:\\secret\\orders is locked');
      },
    });
    init();
    expect(diagnostics()).toContain('ledger: the order tracker could not be started');
    expect(seen.options).toEqual([]);
  });

  it('builds none without an order client', () => {
    fakeOrders.throwOnClient = true;
    begin();
    init();
    expect(fakeCatalog.starts).toHaveLength(1); // the REST client exists
    expect(seen.options).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  it('builds none without the REST client', () => {
    fakeCatalog.throwOnRest = true;
    begin();
    init();
    expect(fakeOrders.clients).toHaveLength(1); // the order client exists
    expect(seen.options).toEqual([]);
  });

  it('builds none when the private feed could not be listened to (the ledger is stopped at once)', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']); // no reconciler to stop
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
  });

  it('builds none, and stops none, when init fails', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('reconciler stop');
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('reconciler stop');
  });

  describe('a step the store lacks', () => {
    const step = (orderId: string | undefined, orderKey = 'key-1'): OrderStepInput => ({ orderKey, kind: 'accepted', atMs: 1, orderId });

    it("is told to the reconciler, the whole step, by the tracker's onNotCommitted when it names an order", () => {
      begin();
      init();
      expect(typeof seen.trackerOptions[0]!.onNotCommitted).toBe('function');
      const first = step('K-1', 'key-1');
      const second = { ...step('K-2', 'key-2'), code: 'x' };
      seen.trackerOptions[0]!.onNotCommitted!(first);
      seen.trackerOptions[0]!.onNotCommitted!(second);
      expect(seen.lacked).toHaveLength(2);
      expect(seen.lacked[0]).toBe(first); // the step itself, not a copy or its ID
      expect(seen.lacked[1]).toBe(second);
    });

    it('is not told when the step names no order', () => {
      begin();
      init();
      seen.trackerOptions[0]!.onNotCommitted!({ orderKey: 'key-1', kind: 'refused', atMs: 1 });
      seen.trackerOptions[0]!.onNotCommitted!(step(undefined));
      expect(seen.lacked).toEqual([]);
    });

    it('is dropped quietly before the reconciler exists', () => {
      fakeOrders.throwOnClient = true; // no order client: no reconciler
      begin();
      init();
      expect(seen.options).toEqual([]);
      expect(() => seen.trackerOptions[0]!.onNotCommitted!(step('K-1'))).not.toThrow();
      expect(seen.lacked).toEqual([]);
    });
  });

  describe('a step the tracker dropped', () => {
    it("is told to the reconciler's recheck, once for each call, by the tracker's onDropped", () => {
      begin();
      init();
      expect(typeof seen.trackerOptions[0]!.onDropped).toBe('function');
      expect(seen.rechecks).toEqual([]); // nothing is rechecked by building the tracker or the reconciler
      seen.trackerOptions[0]!.onDropped!();
      expect(seen.rechecks).toHaveLength(1);
      seen.trackerOptions[0]!.onDropped!();
      seen.trackerOptions[0]!.onDropped!();
      expect(seen.rechecks).toHaveLength(3);
      expect(seen.lacked).toEqual([]);
    });

    it('does not start, stop or build anything else', () => {
      begin();
      init();
      seen.trackerOptions[0]!.onDropped!();
      expect(seen.options).toHaveLength(1);
      expect(seen.order).toEqual(['reconciler start']);
    });

    it('reaches the reconciler built after the tracker (the tracker was built first, with onDropped already in its options)', () => {
      begin();
      init();
      expect(seen.trackerOptions).toHaveLength(1);
      expect(seen.options).toHaveLength(1);
      const onDropped = seen.trackerOptions[0]!.onDropped!;
      onDropped();
      expect(seen.rechecks).toEqual(['recheck']);
    });

    it('is a quiet no-op before the reconciler exists (no order client)', () => {
      fakeOrders.throwOnClient = true;
      begin();
      init();
      expect(seen.options).toEqual([]);
      expect(typeof seen.trackerOptions[0]!.onDropped).toBe('function');
      expect(() => seen.trackerOptions[0]!.onDropped!()).not.toThrow();
      expect(seen.rechecks).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    });

    it('is a quiet no-op when the reconciler could not be built', () => {
      seen.throwOnBuild = true;
      begin();
      init();
      expect(() => seen.trackerOptions[0]!.onDropped!()).not.toThrow();
      expect(seen.rechecks).toEqual([]);
    });

    it('is a quiet no-op in a simulated run', () => {
      begin();
      init({ synthetic: true });
      expect(seen.options).toEqual([]);
      expect(seen.trackerOptions).toHaveLength(1);
      expect(() => seen.trackerOptions[0]!.onDropped?.()).not.toThrow();
      expect(seen.rechecks).toEqual([]);
    });
  });

  describe('the private feed', () => {
    const MISSED_WHY = 'unreadable';
    const emit = (e: unknown): void => void fakeLive.privateListeners[0]!(e as PrivateEvent);

    it('gives the reconciler a feedLive that follows the live module privateLive()', () => {
      begin();
      init();
      const o = seen.options[0]!;
      fakeLive.privateLiveNow = false;
      expect(o.feedLive()).toBe(false);
      fakeLive.privateLiveNow = true;
      expect(o.feedLive()).toBe(true);
      fakeLive.privateLiveNow = false;
      expect(o.feedLive()).toBe(false);
    });

    it('rechecks once at the start of the order stream', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'user_orders' });
      expect(seen.rechecks).toHaveLength(1);
    });

    it('rechecks once for a missed message on the order stream', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
      expect(seen.rechecks).toHaveLength(1);
    });

    it('rechecks once for a missed message that names no channel', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
      expect(seen.rechecks).toHaveLength(1);
    });

    it('does not recheck for other channels or other kinds', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'fill' });
      emit({ kind: 'stream-start', channel: 'order_group_updates' });
      emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      emit({ kind: 'missed', channel: 'order_group_updates', why: MISSED_WHY });
      emit({ kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{}' });
      emit({ kind: 'order', order: { orderId: 'K-1', status: 'resting' } });
      emit({ kind: 'group', update: {} });
      emit({ kind: 'state', state: 'live' });
      expect(seen.rechecks).toEqual([]);
    });

    it('drops the events quietly when there is no reconciler', () => {
      fakeOrders.throwOnClient = true; // no order client: no reconciler
      begin();
      init();
      expect(seen.options).toEqual([]);
      expect(() => {
        emit({ kind: 'stream-start', channel: 'user_orders' });
        emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
        emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
      }).not.toThrow();
      expect(seen.rechecks).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    });

    describe('an order update (KaDesk\'s decision 28)', () => {
      const ORDER = { orderId: 'K-1', status: 'resting' };
      const ORDER_EVENT = { kind: 'order', order: ORDER };

      it('reaches the tracker first and then the reconciler, once each, the same event and the same order object', () => {
        begin();
        init();
        expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
        emit(ORDER_EVENT);
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard).toHaveLength(1);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates).toHaveLength(1);
        expect(seen.updates[0]).toBe(ORDER); // the event's `order`, not a copy and not the event
        expect(seen.rechecks).toEqual([]);
      });

      it('reaches the reconciler once for each order event, in the order they came', () => {
        begin();
        init();
        const second = { orderId: 'K-2', status: 'executed' };
        emit(ORDER_EVENT);
        emit({ kind: 'order', order: second });
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate', 'tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.updates).toHaveLength(2);
        expect(seen.updates[0]).toBe(ORDER);
        expect(seen.updates[1]).toBe(second);
      });

      it('is not given a fill, a group update, a state change, a stream start or a missed message', () => {
        begin();
        init();
        emit({ kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{}' });
        emit({ kind: 'group', update: {} });
        emit({ kind: 'state', state: 'live' });
        emit({ kind: 'stream-start', channel: 'user_orders' });
        emit({ kind: 'stream-start', channel: 'fill' });
        emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
        emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
        expect(seen.updates).toEqual([]);
        expect(seen.calls).toEqual([]); // and none of them reaches the tracker either
        expect(seen.rechecks).toHaveLength(3); // the three that name the order stream (or none) are still rechecks
      });

      it('still reaches the tracker, and nothing throws, when there is no reconciler (no order client)', () => {
        fakeOrders.throwOnClient = true;
        begin();
        init();
        expect(seen.options).toEqual([]);
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate']);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates).toEqual([]);
        expect(exit).not.toHaveBeenCalled();
      });

      it('still reaches the tracker, and nothing throws, when the reconciler could not be built', () => {
        seen.throwOnBuild = true;
        begin();
        init();
        expect(diagnostics()).toContain(FIXED_LINE);
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate']);
        expect(seen.updates).toEqual([]);
      });

      it('still reaches the tracker, and nothing throws, in a simulated run (no reconciler)', () => {
        begin();
        init({ synthetic: true });
        expect(seen.options).toEqual([]);
        expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, then the order group keeper's, then the gateway's fill-time listener
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate']);
        expect(seen.updates).toEqual([]);
        expect(exit).not.toHaveBeenCalled();
      });

      // The listener hands the update to the tracker and then to the reconciler, each in its own try/catch: a throw from either is swallowed (nothing
      // is said, the next check reads the order) and doesn't keep the update from the other.
      it("swallows a throw from the reconciler's onUpdate (the tracker already had the update), and the next event reaches both", () => {
        begin();
        init();
        const before = diagnostics();
        seen.throwOnUpdate = true;
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates[0]).toBe(ORDER);
        expect(diagnostics()).toEqual(before); // nothing said, and not a failed registration
        expect(exit).not.toHaveBeenCalled();
        seen.throwOnUpdate = false;
        const second = { orderId: 'K-2', status: 'executed' };
        expect(() => emit({ kind: 'order', order: second })).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate', 'tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard[1]).toEqual({ kind: 'order', order: second });
        expect(seen.updates[1]).toBe(second);
      });

      it("swallows a throw from the tracker's onPrivate, the reconciler still gets the update, and the next event reaches both", () => {
        begin();
        init();
        const before = diagnostics();
        seen.throwOnHeard = true;
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.heard[0]).toBe(ORDER_EVENT);
        expect(seen.updates).toHaveLength(1);
        expect(seen.updates[0]).toBe(ORDER);
        expect(diagnostics()).toEqual(before);
        expect(exit).not.toHaveBeenCalled();
        seen.throwOnHeard = false;
        const second = { orderId: 'K-2', status: 'executed' };
        expect(() => emit({ kind: 'order', order: second })).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate', 'tracker onPrivate', 'reconciler onUpdate']);
        expect(seen.updates[1]).toBe(second);
      });

      it('swallows a throw from both, and the next event still reaches both', () => {
        begin();
        init();
        seen.throwOnHeard = true;
        seen.throwOnUpdate = true;
        expect(() => emit(ORDER_EVENT)).not.toThrow();
        expect(seen.calls).toEqual(['tracker onPrivate', 'reconciler onUpdate']);
        seen.throwOnHeard = false;
        seen.throwOnUpdate = false;
        emit(ORDER_EVENT);
        expect(seen.calls).toHaveLength(4);
        expect(exit).not.toHaveBeenCalled();
      });
    });
  });

  it('builds none in a simulated run (the simulated Kalshi has no orders to read)', () => {
    begin();
    init({ synthetic: true });
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
    expect(() => seen.trackerOptions[0]?.onNotCommitted?.({ orderKey: 'key-1', kind: 'accepted', atMs: 1, orderId: 'K-1' })).not.toThrow();
    expect(seen.lacked).toEqual([]);
  });

  it('builds none in a simulated run even when the simulated Kalshi arrives and both the order client and the REST client exist', async () => {
    const SIMULATED = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
    fakeLive.simulatedRestImpl = async () => SIMULATED;
    begin();
    init({ synthetic: true });
    await until(() => fakeOrders.clients.length === 1 && fakeCatalog.restCalls.length === 1, 'the order client and the REST client');
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(seen.trackerOptions).toHaveLength(1); // the ledger and the tracker exist too
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  describe('the fee lookup', () => {
    const MARKET = 'KXTEST-26JAN01-T50';
    const EVENT = 'KXTEST-26JAN01';
    const SERIES = 'KXTEST';

    /** A REST client that records what it is asked (`[method, argument]`) and answers like the order-fee tests' fake: the series' quadratic fee, no changes listed. */
    const recordingRest = (market: () => Promise<Record<string, unknown>> = async () => ({ event_ticker: EVENT })) => {
      const calls: [string, unknown][] = [];
      const client = {
        marketRaw: async (ticker: string) => {
          calls.push(['marketRaw', ticker]);
          return market();
        },
        eventWithMarkets: async (ticker: string) => {
          calls.push(['eventWithMarkets', ticker]);
          return parseEventWithMarkets({ event: { ...syntheticEvent({ event_ticker: ticker }), markets: [syntheticMarket()] } });
        },
        series: async (ticker: string) => {
          calls.push(['series', ticker]);
          return parseSeries(syntheticSeries({ ticker: SERIES, fee_type: 'quadratic', fee_multiplier: 0.07 }));
        },
        seriesFeeChanges: async () => Object.assign([], { skipped: 0 }),
        eventFeeChanges: () =>
          (async function* () {
            yield Object.assign([], { skipped: 0 });
          })(),
      };
      return { client, calls };
    };
    const withRest = (rest: ReturnType<typeof recordingRest>): void =>
      begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });

    it("asks the core's REST client about the ticker it was given, and answers the market's event and a fee", async () => {
      const rest = recordingRest();
      withRest(rest);
      init();
      const fee = await seen.options[0]!.feeOf(MARKET);
      expect(rest.calls[0]).toEqual(['marketRaw', MARKET]);
      expect(rest.calls).toContainEqual(['eventWithMarkets', EVENT]);
      expect(fee?.eventTicker).toBe(EVENT);
      expect(fee?.largestSince(Date.now())).toEqual(parseExactDecimal('0.07'));
    });

    it('asks about each ticker it is given', async () => {
      const rest = recordingRest();
      withRest(rest);
      init();
      await seen.options[0]!.feeOf('KXA-26JAN01-T1');
      await seen.options[0]!.feeOf('KXB-26JAN01-T2');
      expect(rest.calls.filter((c) => c[0] === 'marketRaw').map((c) => c[1])).toEqual(['KXA-26JAN01-T1', 'KXB-26JAN01-T2']);
    });

    it('answers nothing, and never throws, for a market with no event', async () => {
      const rest = recordingRest(async () => ({}));
      withRest(rest);
      init();
      await expect(seen.options[0]!.feeOf(MARKET)).resolves.toBeUndefined();
      expect(rest.calls).toEqual([['marketRaw', MARKET]]);
    });
  });

  it('gives the reconciler a feedLive that is false when the live module could not be started', () => {
    fakeLive.failStart = true;
    fakeLive.privateLiveNow = true; // never asked: there is no module
    begin();
    init();
    expect(seen.options).toHaveLength(1); // a real run does not depend on the live module
    expect(seen.options[0]!.feedLive()).toBe(false);
  });

  it("stops the reconciler once, synchronously, ahead of the tracker's and the ledger's stop, at shutdown", async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 2, 'the second answer');
    expect(seen.order.filter((x) => x === 'reconciler stop')).toHaveLength(1);
  });

  it('answers the shutdown, with a fixed line, when the reconciler cannot be stopped, and still stops the tracker and the ledger', async () => {
    seen.throwOnStop = true;
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(logs).toContain('the order check could not be stopped cleanly');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
  });

  it('tells main one fixed line, and goes on, when the reconciler cannot be built', async () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === FIXED_LINE)).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1); // the init went on to the catalog
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.order).toEqual([]); // the tracker and the ledger are kept
    expect(() => seen.trackerOptions[0]!.onNotCommitted!({ orderKey: 'key-1', kind: 'accepted', atMs: 1, orderId: 'K-1' })).not.toThrow();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['tracker stop', 'ledger stop']);
  });

  it('tells main the fixed line, stops the built reconciler once and goes on, when its start() throws', async () => {
    seen.throwOnStart = true;
    begin();
    init();
    expect(seen.options).toHaveLength(1);
    expect(diagnostics().filter((d) => d === FIXED_LINE)).toHaveLength(1);
    expect(JSON.stringify([logs, control.posted])).not.toContain('secret');
    expect(exit).not.toHaveBeenCalled();
    expect(fakeCatalog.starts).toHaveLength(1);
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toHaveLength(1); // not built again
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']); // and not stopped again
  });

  it('goes on, with a fixed line, when the reconciler fails to start and then to stop', async () => {
    seen.throwOnStart = true;
    seen.throwOnStop = true;
    begin();
    init();
    expect(diagnostics()).toContain(FIXED_LINE);
    expect(logs).toContain('the order check could not be stopped cleanly');
    expect(exit).not.toHaveBeenCalled();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
  });
});

// The fill catch-up (step 10a-i, KaDesk's decision 48): built once, in a real run only, once the ledger and the order client exist (right before the reconciler's build),
// told to check again by the private feed's fill channel, and stopped beside the reconciler. The catch-up is a stand-in (`ledger/fill-catchup.test.ts` covers the real one).
describe('the fill catch-up in the core', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  const FIXED_LINE = 'ledger: the fill check could not be started';
  const MISSED_WHY = 'unreadable';

  interface Seen {
    options: Parameters<NonNullable<CoreDeps['startFillCatchUp']>>[0][];
    /** `'catchup start'`, `'catchup stop'`, `'reconciler start'`, `'reconciler stop'`, `'tracker stop'` and `'ledger stop'`, in order. */
    order: string[];
    catchUpRechecks: number;
    reconcilerRechecks: number;
    throwOnBuild: boolean;
    throwOnStart: boolean;
    throwOnStop: boolean;
    throwOnRecheck: boolean;
    reconcilerThrowOnRecheck: boolean;
  }
  let seen: Seen;
  let ledgerStub: LedgerServiceLike;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    seen = {
      options: [],
      order: [],
      catchUpRechecks: 0,
      reconcilerRechecks: 0,
      throwOnBuild: false,
      throwOnStart: false,
      throwOnStop: false,
      throwOnRecheck: false,
      reconcilerThrowOnRecheck: false,
    };
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => true,
      pending: () => 0,
      earliestHeldMs: async () => undefined,
      fillMarkMs: async () => undefined,
      setFillMarkMs: async () => undefined,
      stop: async () => {
        seen.order.push('ledger stop');
      },
    } as unknown as LedgerServiceLike;
  });

  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: fakeStorage,
      startLedger: () => ledgerStub,
      startOrderTracker: () => ({ onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => void seen.order.push('tracker stop') }),
      startOrderReconciler: () => ({
        start: () => void seen.order.push('reconciler start'),
        stop: () => void seen.order.push('reconciler stop'),
        onLacked: () => undefined,
        onUpdate: () => undefined,
        recheck: () => {
          seen.reconcilerRechecks += 1;
          if (seen.reconcilerThrowOnRecheck) throw new Error('C:\\secret\\orders is locked');
        },
        ready: () => false,
      }),
      startFillCatchUp: (opts) => {
        if (seen.throwOnBuild) throw new Error('C:\\secret\\fills is locked');
        seen.options.push(opts);
        return {
          start: () => {
            seen.order.push('catchup start');
            if (seen.throwOnStart) throw new Error('C:\\secret\\fills is locked');
          },
          recheck: () => {
            seen.catchUpRechecks += 1;
            if (seen.throwOnRecheck) throw new Error('C:\\secret\\fills is locked');
          },
          stop: () => {
            seen.order.push('catchup stop');
            if (seen.throwOnStop) throw new Error('C:\\secret\\fills is locked');
          },
          stats: () => CATCH_UP_STATS,
        };
      },
      ...over,
    });

  const emit = (e: unknown): void => void fakeLive.privateListeners[0]!(e as PrivateEvent);

  it('builds it once, at a good init, with the ledger, the order client as the fill reader and a log, and starts it once, ahead of the reconciler', () => {
    begin();
    expect(seen.options).toEqual([]);
    init();
    expect(seen.options).toHaveLength(1);
    const o = seen.options[0]!;
    expect(o.ledger).toBe(ledgerStub);
    expect(o.fills).toBe(ORDER_CLIENT); // the order client's own object, not a copy
    expect(typeof o.log).toBe('function');
    expect(seen.order).toEqual(['catchup start', 'reconciler start']);
    init(); // a second init is ignored
    expect(seen.options).toHaveLength(1);
    expect(seen.order).toEqual(['catchup start', 'reconciler start']);
  });

  it("passes the catch-up's `ledger: ` lines to main as they are, and gives any other the prefix", () => {
    begin();
    init();
    seen.options[0]!.log("ledger: Kalshi's fills are checked (3 read)");
    seen.options[0]!.log('a fill was skipped');
    expect(diagnostics()).toEqual(expect.arrayContaining(["ledger: Kalshi's fills are checked (3 read)", 'ledger: a fill was skipped']));
  });

  it('builds it with no storage too (the ledger and the order client exist)', () => {
    begin({ storageWorkerPath: undefined, startStorage: undefined });
    init();
    expect(seen.options).toHaveLength(1);
  });

  it('builds none in a simulated run, even when the simulated Kalshi arrives and the order client and the REST client are built', async () => {
    const SIMULATED = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
    fakeLive.simulatedRestImpl = async () => SIMULATED;
    begin();
    init({ synthetic: true });
    await until(() => fakeOrders.clients.length === 1 && fakeCatalog.restCalls.length === 1, 'the order client and the REST client');
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(fakeOrders.clients).toHaveLength(1); // the order client exists, so only the simulated-run guard keeps the catch-up from being built
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('catchup start');
    emit({ kind: 'stream-start', channel: 'fill' });
    expect(seen.catchUpRechecks).toBe(0);
  });

  describe("the catch-up's Kalshi clock (`kalshiNow`)", () => {
    const T0 = Date.UTC(2026, 10, 19, 12, 0, 0, 0);
    const REAL_URL = 'https://external-api.kalshi.com/trade-api/v2/x';
    const GET = { method: 'GET', headers: {}, redirect: 'error' } as never;
    let realFetch: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] }); // before the core starts: its clock reads `Date.now` when it is made
      vi.setSystemTime(T0);
      realFetch = vi.spyOn(globalThis, 'fetch');
    });
    afterEach(() => {
      realFetch.mockRestore();
      vi.useRealTimers();
    });

    it("is undefined before the offset is measured, then the PC's time plus the offset", async () => {
      begin();
      init();
      const kalshiNow = seen.options[0]!.kalshiNow;
      expect(typeof kalshiNow).toBe('function');
      expect(kalshiNow!()).toBeUndefined();
      realFetch.mockResolvedValue(new Response('{}', { headers: { date: new Date(T0 + 3_000).toUTCString() } }));
      await (fakeOrders.clients[0]!.fetch as unknown as (url: string, init: never) => Promise<unknown>)(REAL_URL, GET); // Kalshi 3 s ahead: the offset is 3.5 s
      expect(kalshiNow!()).toBe(T0 + 3_500);
      vi.setSystemTime(T0 + 1_000); // the PC's time moves on, and so does Kalshi's
      expect(kalshiNow!()).toBe(T0 + 4_500);
    });
  });

  it('builds none without a ledger', () => {
    begin({ startLedger: undefined });
    init();
    expect(fakeOrders.clients).toHaveLength(1);
    expect(seen.options).toEqual([]);
  });

  it('builds none without an order client', () => {
    fakeOrders.throwOnClient = true;
    begin();
    init();
    expect(seen.options).toEqual([]);
    expect(diagnostics()).not.toContain(FIXED_LINE);
  });

  it('builds none when the private feed could not be listened to (the ledger is dropped), and stops none', async () => {
    fakeLive.throwOnPrivateListen = true;
    begin();
    init();
    expect(diagnostics()).toContain('ledger: could not listen to the private feed');
    expect(seen.options).toEqual([]);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).not.toContain('catchup stop');
  });

  it('builds none, and stops none, when init fails', async () => {
    fakeLive.throwOnFeedListen = true;
    begin();
    attach(); // its channel is built again at init, with the hub, and that throws
    init();
    expect(exit).toHaveBeenCalledWith(1);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.options).toEqual([]);
    expect(seen.order).not.toContain('catchup stop');
  });

  describe('the private feed', () => {
    it('rechecks once at the start of the fill channel, and the reconciler is not asked', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'fill' });
      expect(seen.catchUpRechecks).toBe(1);
      expect(seen.reconcilerRechecks).toBe(0);
    });

    it('rechecks once for a missed message on the fill channel, and the reconciler is not asked', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(1);
      expect(seen.reconcilerRechecks).toBe(0);
    });

    it('rechecks once for a missed message that names no channel, and the reconciler is asked too', () => {
      begin();
      init();
      emit({ kind: 'missed', channel: undefined, why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(1);
      expect(seen.reconcilerRechecks).toBe(1);
    });

    it("still rechecks the catch-up for a channel-less missed message when the reconciler's recheck throws (the catch-up is asked first)", () => {
      begin();
      init();
      seen.reconcilerThrowOnRecheck = true;
      expect(() => emit({ kind: 'missed', channel: undefined, why: MISSED_WHY })).toThrow(); // the reconciler never throws in a real run: its recheck is not guarded here, as before
      expect(seen.reconcilerRechecks).toBe(1);
      expect(seen.catchUpRechecks).toBe(1);
    });

    it("does not recheck for the order stream, and the reconciler still gets its own", () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'user_orders' });
      emit({ kind: 'missed', channel: 'user_orders', why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(0);
      expect(seen.reconcilerRechecks).toBe(2);
    });

    it('does not recheck for the group channel or other kinds of event', () => {
      begin();
      init();
      emit({ kind: 'stream-start', channel: 'order_group_updates' });
      emit({ kind: 'missed', channel: 'order_group_updates', why: MISSED_WHY });
      emit({ kind: 'fill', fill: { tradeId: 'T-1' }, raw: '{}' });
      emit({ kind: 'order', order: { orderId: 'K-1', status: 'resting' } });
      emit({ kind: 'group', update: {} });
      emit({ kind: 'state', state: 'live' });
      expect(seen.catchUpRechecks).toBe(0);
    });

    it('drops the events quietly when there is no catch-up (no order client)', () => {
      fakeOrders.throwOnClient = true;
      begin();
      init();
      expect(() => {
        emit({ kind: 'stream-start', channel: 'fill' });
        emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      }).not.toThrow();
      expect(seen.catchUpRechecks).toBe(0);
      expect(exit).not.toHaveBeenCalled();
    });

    it('swallows a throw from its recheck, and the next event still reaches it', () => {
      begin();
      init();
      const before = diagnostics();
      seen.throwOnRecheck = true;
      expect(() => emit({ kind: 'stream-start', channel: 'fill' })).not.toThrow();
      expect(seen.catchUpRechecks).toBe(1);
      expect(diagnostics()).toEqual(before);
      expect(exit).not.toHaveBeenCalled();
      seen.throwOnRecheck = false;
      emit({ kind: 'missed', channel: 'fill', why: MISSED_WHY });
      expect(seen.catchUpRechecks).toBe(2);
    });
  });

  it('stops it once at shutdown, in the synchronous step beside the reconciler (ahead of it and the tracker and the ledger)', async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['catchup start', 'reconciler start', 'catchup stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
  });

  it('builds none after the shutdown began, and does not stop twice', async () => {
    begin();
    init();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    control.deliver({ type: 'shutdown' });
    expect(seen.order.filter((s) => s === 'catchup stop')).toHaveLength(1);
    expect(seen.options).toHaveLength(1);
  });

  it('says one fixed line, builds the reconciler anyway and goes on when the build throws (and does not try again)', async () => {
    seen.throwOnBuild = true;
    begin();
    init();
    expect(diagnostics().filter((d) => d === FIXED_LINE)).toHaveLength(1); // the build is tried once, whichever of the two build points reaches it
    expect(diagnostics().join('\n')).not.toContain('secret');
    expect(seen.options).toEqual([]);
    expect(seen.order).toEqual(['reconciler start']);
    expect(exit).not.toHaveBeenCalled();
    expect(() => emit({ kind: 'stream-start', channel: 'fill' })).not.toThrow();
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order).toEqual(['reconciler start', 'reconciler stop', 'tracker stop', 'ledger stop']);
  });

  it('says the fixed line, stops it and goes on when its start throws; a stop that throws is logged and the shutdown goes on', async () => {
    seen.throwOnStart = true;
    seen.throwOnStop = true;
    begin();
    init();
    expect(diagnostics()).toContain(FIXED_LINE);
    expect(logs).toContain('the fill check could not be stopped cleanly');
    expect(exit).not.toHaveBeenCalled();
    expect(seen.order).toEqual(['catchup start', 'catchup stop', 'reconciler start']);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') === 1, 'the answer');
    expect(seen.order.filter((s) => s === 'catchup stop')).toHaveLength(1);
  });
});

// The order gateway (step 9a, KaDesk's decision 34): built once at the end of `startReconciler` and stopped first in the shutdown's synchronous step.
// The gateway is a stand-in here: `gateway/` has its own tests.
