// The core's control channel: the kill switch's sweep (step 9d-ii).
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

describe("the kill switch's sweep (step 9d-ii)", () => {
  const KEY = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000S', pem: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const COMMITTED = { sentinel: 'the committed order' };
  const CUT_LINE = 'kill switch: the sweep was cut short by the quit; check Kalshi for resting orders';
  const BUILD_FAILED = 'kill switch: the sweep could not be set up';
  const START_FAILED = 'kill switch: the sweep could not be started';

  /** Events across the stand-ins, in order. */
  let order: string[];
  /** The steps the tracker stand-in was given; the calls of the REST client's `userDataTimestamp`; the ledger's reads; the quit's timers. */
  let recorded: unknown[];
  let restCalls: unknown[][];
  let getOrderCalls: string[];
  let timers: { fn: () => void; ms: number }[];
  /** What the write queue's `capacity()` answers. */
  let capacity: number;
  /** The clock the REST client's builder was given (a real run's). */
  let clock: ClockOffset | undefined;
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const stopsInOrder = (): string[] => order.filter((e) => e === 'sweep stop' || e === 'gateway stop' || e === 'writer stop');
  const sweepOf = (n = 0) => fakeSweep.sweeps[n]!;

  beforeEach(() => {
    order = [];
    recorded = [];
    restCalls = [];
    getOrderCalls = [];
    timers = [];
    capacity = 10;
    clock = undefined;
    fakeGateway.onStop = () => void order.push('gateway stop');
    fakeSweep.onCall = (call) => void order.push(`sweep ${call}`);
  });

  const restClient = {
    userDataTimestamp: async (...args: unknown[]) => {
      restCalls.push(args);
      return 1_700_000_000_000;
    },
  };
  const ledgerStub = {
    begin: () => undefined,
    record: () => undefined,
    isReady: () => true,
    pending: () => 0,
    getOrder: (key: string) => {
      getOrderCalls.push(key);
      return Promise.resolve(COMMITTED);
    },
    stop: async () => void order.push('ledger stop'),
  } as unknown as LedgerServiceLike;

  /** The core with the ledger, the tracker, the REST client and the write queue stand-ins, and `setTimer` collecting the quit's wait in `timers`. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      startLedger: () => ledgerStub,
      startOrderTracker: () => ({
        onPrivate: () => undefined,
        record: (steps) => void recorded.push(steps),
        pending: () => 0,
        holds: () => false,
        stop: () => void order.push('tracker stop'),
      }),
      createKalshiRest: (o) => {
        clock = o.clock;
        return { client: restClient as never, limiter: REST_LIMITER as never };
      },
      createPriorityWriter: () => ({ stop: () => void order.push('writer stop'), capacity: () => capacity }) as never,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      ...over,
    });

  describe('building it', () => {
    it("builds it once in a real run, with the order client and the ledger, not before init, and a second init is ignored", () => {
      begin();
      expect(fakeSweep.builds).toEqual([]);
      init();
      expect(fakeSweep.builds).toHaveLength(1);
      expect(fakeSweep.builds[0]!.orders).toBe(ORDER_CLIENT);
      expect(fakeSweep.builds[0]!.ledger).toBe(ledgerStub);
      init();
      expect(fakeSweep.builds).toHaveLength(1);
      expect(fakeGateway.builds).toHaveLength(1);
    });

    it("gives it the account keys' account, asked at each round: the subaccount from main, 0 when none, none when it is invalid (step 12b)", () => {
      begin();
      init();
      const { account } = fakeSweep.builds[0]!;
      expect(account()).toBeUndefined(); // before the first keys message
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
      expect(account()).toBe(7);
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(account()).toBe(0);
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 0 });
      expect(account()).toBeUndefined();
    });

    it("gives it the primary account (0) in production when the keys message names no subaccount, and the subaccount when it does (KaDesk's decision 59)", () => {
      begin();
      init({ environment: 'production' });
      const { account } = fakeSweep.builds[0]!;
      control.deliver({ type: 'keys', read: null, trading: null });
      expect(account()).toBe(0);
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 12 });
      expect(account()).toBe(12);
    });

    it("gives it the tracker's `record`: the steps go to the tracker as they are", () => {
      begin();
      init();
      const steps = [{ sentinel: 'a step' }] as never;
      fakeSweep.builds[0]!.record(steps);
      expect(recorded).toEqual([steps]);
      expect(recorded[0]).toBe(steps);
    });

    it("sends the sweep's lines to main as they are", () => {
      begin();
      init();
      fakeSweep.builds[0]!.log("kill switch: sweep: nothing of improvedbroccoli's rests");
      expect(diagnostics()).toContain("kill switch: sweep: nothing of improvedbroccoli's rests");
    });

    it("gives it a batch size of the write queue's capacity over a cancel's cost, read at each call, and at least 1", () => {
      begin();
      init();
      const { batchSize } = fakeSweep.builds[0]!;
      capacity = 10;
      expect(batchSize()).toBe(5);
      capacity = 11;
      expect(batchSize()).toBe(5);
      capacity = 3;
      expect(batchSize()).toBe(1);
      capacity = 1;
      expect(batchSize()).toBe(1);
      capacity = 0;
      expect(batchSize()).toBe(1);
      capacity = 40;
      expect(batchSize()).toBe(20);
    });

    it('gives it a `stopping` that reads the state at each call: set from a kill to its kill-over', () => {
      begin();
      init();
      const { stopping } = fakeSweep.builds[0]!;
      expect(stopping()).toBe(false);
      kill(1);
      expect(stopping()).toBe(true);
      killOver(1);
      expect(stopping()).toBe(false);
    });

    it("gives it the ledger whole, so its `getOrder` reads the store's order for a key (C4)", async () => {
      begin();
      init();
      const { ledger } = fakeSweep.builds[0]!;
      await expect(ledger.getOrder('some-key')).resolves.toBe(COMMITTED);
      expect(getOrderCalls).toEqual(['some-key']);
    });

    describe('its order groups (C4)', () => {
      it("are init's groups, as a list of IDs, read at each call", () => {
        begin();
        init({ groups: ['g-old', 'g-new'] });
        const { groupIds } = fakeSweep.builds[0]!;
        expect(groupIds()).toEqual(['g-old', 'g-new']);
        expect(groupIds()).toEqual(['g-old', 'g-new']);
      });

      it('are none when init has no groups', () => {
        begin();
        init();
        expect(fakeSweep.builds[0]!.groupIds()).toEqual([]);
      });

      it('are none for a groups value that is not a list', () => {
        begin();
        init({ groups: 'not a list' });
        expect(fakeSweep.builds[0]!.groupIds()).toEqual([]);
      });

      it("leave out what is not a non-empty string and repeats", () => {
        begin();
        init({ groups: ['g1', 7, '', null, 'g1', 'g2'] });
        expect(fakeSweep.builds[0]!.groupIds()).toEqual(['g1', 'g2']);
      });

      it('add the groups the keeper reports to main during the run, without repeats, newest last', () => {
        begin();
        init({ groups: ['g-old'] });
        const { groupIds } = fakeSweep.builds[0]!;
        const keeper = fakeKeeper.builds[0]!;
        keeper.report('g-new', 0);
        expect(groupIds()).toEqual(['g-old', 'g-new']);
        keeper.report('g-newer', 0, ['g-new']);
        keeper.report('g-old', 0); // already held
        expect(groupIds()).toEqual(['g-old', 'g-new', 'g-newer']);
      });

      it("include every slot's saved group, and go on when the keepers throw", () => {
        const orig = fakeKeeper.create;
        let throws = false;
        fakeKeeper.create = (o) => ({
          ...orig(o),
          orderGroupIds: () => {
            if (throws) throw new Error('no group for KXSECRET-1');
            return ['g-saved-0', 'g-saved-2', 'g-saved-3'];
          },
        });
        begin();
        init({ groups: ['g-old', 'g-saved-2'] });
        const { groupIds } = fakeSweep.builds[0]!;
        expect(groupIds()).toEqual(['g-old', 'g-saved-2', 'g-saved-0', 'g-saved-3']); // all three slots' groups, no repeats
        throws = true;
        expect(groupIds()).toEqual(['g-old', 'g-saved-2']);
      });

      it('hold at most 100 IDs, the newest', () => {
        begin();
        init({ groups: ['g-old'] });
        for (let i = 0; i < 120; i++) fakeKeeper.builds[0]!.report(`g-${i}`, 0);
        const ids = fakeSweep.builds[0]!.groupIds();
        expect(ids.length).toBeLessThanOrEqual(100);
        expect(ids[ids.length - 1]).toBe('g-119');
        expect(ids).not.toContain('g-0');
      });

      it('hold exactly 100 of more than 100 held, dropping the oldest (init\'s first) and keeping the keeper\'s newest', () => {
        const held = Array.from({ length: 120 }, (_, i) => `g-${i}`);
        begin();
        init({ groups: held });
        const { groupIds } = fakeSweep.builds[0]!;
        expect(groupIds()).toHaveLength(100); // 120 held, the 20 oldest dropped
        expect(groupIds()).toEqual(held.slice(-100));
        fakeKeeper.builds[0]!.report('r-1', 0);
        fakeKeeper.builds[0]!.report('r-2', 0);
        const ids = groupIds();
        expect(ids).toHaveLength(100);
        expect(ids).toEqual([...held.slice(-98), 'r-1', 'r-2']);
        expect(ids).not.toContain('g-0');
        expect(ids).not.toContain('g-21');
        expect(ids[0]).toBe('g-22');
      });
    });

    it("gives it Kalshi's clock offset, undefined until it is measured", () => {
      begin();
      init();
      const { offsetMs } = fakeSweep.builds[0]!;
      expect(offsetMs()).toBeUndefined();
      expect(clock).toBeDefined();
      clock!.observe('Mon, 16 Nov 2026 12:00:00 GMT', 1_000, 1_000);
      expect(offsetMs()).toBe(Date.parse('Mon, 16 Nov 2026 12:00:00 GMT') + 500 - 1_000);
    });

    it("gives it Kalshi's user-data timestamp, read with the read key at the order path's priority, and rejecting without a key", async () => {
      begin();
      init();
      const { userDataTimestamp } = fakeSweep.builds[0]!;
      await expect(userDataTimestamp()).rejects.toThrow();
      expect(restCalls).toEqual([]);
      control.deliver({ type: 'keys', read: KEY, trading: null });
      await expect(userDataTimestamp()).resolves.toBe(1_700_000_000_000);
      expect(restCalls).toHaveLength(1);
      const [auth, priority] = restCalls[0]! as [{ keyId: string }, unknown];
      expect(auth.keyId).toBe(KEY.keyId);
      expect(priority).toBe(Priority.Orders);
      control.deliver({ type: 'keys', read: null, trading: null });
      await expect(userDataTimestamp()).rejects.toThrow();
      expect(restCalls).toHaveLength(1);
    });

    it('is not built in a simulated run, though the order client is', async () => {
      const sim = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
      fakeLive.simulatedRestImpl = async () => sim;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      await settle();
      expect(fakeSweep.builds).toEqual([]);
      expect(fakeGateway.builds).toEqual([]);
    });

    it.each([
      ['no ledger', { startLedger: undefined }],
      ['no tracker', { startOrderTracker: () => { throw new Error('no tracker for KXSECRET-1'); } }],
      ['no order client', { createOrderClient: () => { throw new Error('no client for KXSECRET-1'); } }],
      ['no REST client', { createKalshiRest: () => { throw new Error('no REST for KXSECRET-1'); } }],
      // The builders give back nothing (a stand-in that breaks its contract): every part is checked on its own, not inferred from another.
      ['no order client (its builder gives none)', { createOrderClient: () => undefined as never }],
      ['no write queue (its builder gives none)', { createPriorityWriter: () => undefined as never }],
    ] as [string, Partial<CoreDeps>][])('is not built with %s, and the core goes on', (_name, over) => {
      begin(over);
      init();
      kill(1);
      expect(fakeSweep.builds).toEqual([]);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('is not built with no ledger though the tracker, the REST client and the stopping state exist (the ledger was dropped for not hearing the private feed)', () => {
      fakeLive.throwOnPrivateListen = true; // the ledger is stopped and dropped; the tracker built for it stays
      begin({ storageWorkerPath: 'storage-worker.cjs', startStorage: () => ({ service: { api: {} } as never, stop: async () => undefined }) });
      init();
      kill(1);
      expect(diagnostics()).toContain('ledger: could not listen to the private feed');
      expect(fakeOrders.clients).toHaveLength(1); // the order client and its write queue were built all the same
      expect(fakeSweep.builds).toEqual([]);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('says one fixed line when the builder throws, builds none, and the gateway is built all the same', () => {
      fakeSweep.throwOnBuild = true;
      begin();
      init();
      kill(1);
      expect(diagnostics().filter((d) => d === BUILD_FAILED)).toHaveLength(1);
      expect(fakeSweep.sweeps).toEqual([]);
      expect(fakeGateway.builds).toHaveLength(1);
      killOver(1);
      kill(2);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });
  });

  describe('a press: starting it, and answering main (decision 43)', () => {
    const swept = (): CoreToMain[] => control.posted.filter((m) => m.type === 'kill-swept');
    const ANSWER = "kill switch: nothing of improvedbroccoli's rests; main resets the order groups";
    /** The sweep's `onDone`, as the real sweep calls it once a sweep has ended with nothing left (`sweeping()` already false). */
    const done = (): void => fakeSweep.builds[0]!.onDone!(1_700_000_000_000);

    it('does not start it at the build with no press under way: the state starts clear at every start', () => {
      begin();
      init();
      expect(fakeSweep.builds).toHaveLength(1);
      expect(sweepOf().starts).toBe(0);
      expect(swept()).toEqual([]);
    });

    it('starts it for a kill, and answers `kill-swept` with that id once the sweep begun for it is done', () => {
      begin();
      init();
      kill(3);
      expect(sweepOf().starts).toBe(1);
      expect(swept()).toEqual([]); // not before the sweep is done
      done();
      expect(swept()).toEqual([{ type: 'kill-swept', id: 3 }]);
      expect(diagnostics().filter((d) => d === ANSWER)).toHaveLength(1);
    });

    it('sweeps for a kill whose id is unusable, but never answers it, and a later good kill is answered with its own id', () => {
      begin();
      init();
      kill(1.5);
      expect(sweepOf().starts).toBe(1);
      done();
      expect(swept()).toEqual([]);
      kill(4);
      expect(sweepOf().starts).toBe(2);
      done();
      expect(swept()).toEqual([{ type: 'kill-swept', id: 4 }]);
    });

    it('begins a fresh sweep for each kill when none is under way, and answers each with its own id', () => {
      begin();
      init();
      kill(1);
      done();
      kill(2);
      expect(sweepOf().starts).toBe(2);
      expect(swept()).toEqual([{ type: 'kill-swept', id: 1 }]);
      done();
      expect(swept()).toEqual([{ type: 'kill-swept', id: 1 }, { type: 'kill-swept', id: 2 }]);
    });

    it('does not count a sweep under way as begun for a second kill: its done begins a fresh one, and only that one answers, with the newest id', () => {
      begin();
      init();
      kill(1);
      sweepOf().sweeping = true; // the sweep begun for press 1 is still under way when press 2 comes
      kill(2);
      sweepOf().sweeping = false; // it ends done (the real sweep calls onDone after `sweeping()` turned false)
      const startsBefore = sweepOf().starts;
      done();
      expect(swept()).toEqual([]); // it began before press 2
      expect(sweepOf().starts).toBe(startsBefore + 1); // a fresh sweep, begun after press 2
      done();
      expect(swept()).toEqual([{ type: 'kill-swept', id: 2 }]);
    });

    it('sends nothing, and begins nothing, for a done while no press is under way', () => {
      begin();
      init();
      done(); // no press yet
      kill(1);
      killOver(1);
      const starts = sweepOf().starts;
      done(); // the press ended before the sweep's end was told
      expect(swept()).toEqual([]);
      expect(sweepOf().starts).toBe(starts);
      expect(diagnostics()).not.toContain(ANSWER);
    });

    it('sends nothing for a done after the sweep was stopped in the shutdown', async () => {
      begin();
      init();
      kill(1);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      done();
      expect(swept()).toEqual([]);
    });

    it('starts it at its build for a kill that came before the build, only once the sweep is stored', () => {
      // The kill comes while `init` hands the state over, before the order client and the sweep are built.
      begin({ onStoppingState: () => kill(5) });
      init();
      expect(fakeSweep.sweeps).toHaveLength(1);
      expect(sweepOf().starts).toBe(1);
      expect(order).toContain('sweep start');
      done();
      expect(swept()).toEqual([{ type: 'kill-swept', id: 5 }]);
    });

    it('halts it when the press ends (a kill-over with the newest id), once for each change, and not for a kill', () => {
      begin();
      init();
      kill(1);
      kill(2);
      expect(sweepOf().halts).toBe(0);
      killOver(2);
      expect(sweepOf().halts).toBe(1);
      expect(sweepOf().stops).toBe(0); // a halt is not the end: the next kill begins a fresh sweep
      killOver(2); // no change
      expect(sweepOf().halts).toBe(1);
      kill(3);
      expect(sweepOf().halts).toBe(1);
      killOver(3);
      expect(sweepOf().halts).toBe(2);
      expect(order.filter((e) => e === 'sweep start' || e === 'sweep halt')).toEqual(['sweep start', 'sweep start', 'sweep halt', 'sweep start', 'sweep halt']);
    });

    it("does not halt it for a kill-over that is refused: an earlier press's id, or after the shutdown began", async () => {
      begin();
      init();
      kill(1);
      kill(2);
      killOver(1);
      expect(sweepOf().halts).toBe(0);
      control.deliver({ type: 'shutdown' });
      killOver(2);
      expect(sweepOf().halts).toBe(0);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('says one fixed line when a halt throws, and the core goes on', () => {
      begin();
      init();
      kill(1);
      sweepOf().throwOnHalt = true;
      expect(() => killOver(1)).not.toThrow();
      expect(sweepOf().halts).toBe(1);
      expect(logs.filter((l) => l === 'the sweep could not be halted cleanly')).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      kill(2);
      expect(sweepOf().starts).toBe(2);
    });

    it('says one fixed line when a start throws, answers nothing, and the next kill starts it again', () => {
      begin();
      init();
      sweepOf().throwOnStart = true;
      expect(() => kill(1)).not.toThrow();
      expect(diagnostics().filter((d) => d === START_FAILED)).toHaveLength(1);
      sweepOf().throwOnStart = false;
      kill(2);
      expect(sweepOf().starts).toBe(2);
      done();
      expect(swept()).toEqual([{ type: 'kill-swept', id: 2 }]);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('says the fixed line, and keeps the sweep, when the start at the build throws', () => {
      const orig = fakeSweep.create;
      fakeSweep.create = (o) => {
        const s = orig(o);
        return {
          ...s,
          start: () => {
            s.start();
            throw new Error('start failed for KXSECRET-1');
          },
        };
      };
      begin({ onStoppingState: () => kill(1) });
      init();
      expect(diagnostics().filter((d) => d === START_FAILED)).toHaveLength(1);
      expect(diagnostics()).not.toContain(BUILD_FAILED);
      expect(sweepOf().starts).toBe(1);
      kill(2); // the sweep is still there
      expect(sweepOf().starts).toBe(2);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('says one fixed line when a done is handled badly (a start that throws in it), and the core goes on', () => {
      begin();
      init();
      kill(1);
      sweepOf().sweeping = true;
      kill(2);
      sweepOf().sweeping = false;
      sweepOf().throwOnStart = true;
      expect(() => done()).not.toThrow(); // the fresh sweep's start throws
      expect(diagnostics().filter((d) => d === START_FAILED)).toHaveLength(1);
      expect(swept()).toEqual([]);
    });
  });

  describe('stopping it', () => {
    it('stops it in the synchronous step, first, ahead of the gateway and the order writer, once', async () => {
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(sweepOf().stops).toBe(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
    });

    it('does not wait for a sweep under way when no press is', async () => {
      begin();
      init();
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>(() => undefined);
      control.deliver({ type: 'shutdown' });
      expect(sweepOf().stops).toBe(1); // at once, in the same call
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('says one line and goes on when the stop throws', async () => {
      begin();
      init();
      sweepOf().throwOnStop = true;
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(logs.filter((l) => l === 'the sweep could not be stopped cleanly')).toHaveLength(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('is not started by a kill after the shutdown, and a sweep is never built after it', async () => {
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      kill(1);
      expect(sweepOf().starts).toBe(0);
    });

    it('is not built when the init comes after the shutdown began', async () => {
      begin();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      init();
      expect(fakeSweep.builds).toEqual([]);
    });
  });

  describe('the quit (KaDesk\'s decision 45 point 6)', () => {
    /** A press under way (`kill`) with a sweep under way whose round ends when `end` is called. */
    const underWay = (): { end: () => void } => {
      begin();
      init();
      kill(1);
      let end!: () => void;
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>((r) => (end = r));
      return { end: () => end() };
    };
    /** The owner's quit: the only one that waits for the sweep (C3). */
    const quit = (): void => control.deliver({ type: 'shutdown', reason: 'user' });

    it('waits for the round, up to the bound, before stopping the gateway and the order writer, then goes on without a line when the sweep has ended', async () => {
      const { end } = underWay();
      quit();
      await settle();
      expect(stopsInOrder()).toEqual([]);
      expect(sweepOf().stops).toBe(0);
      expect(control.count('shutdown-complete')).toBe(0);
      expect(timers.map((t) => t.ms)).toEqual([QUIT_WAIT_MS]);
      sweepOf().sweeping = false;
      end();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('goes on when the bound passes with the round still running, and says the line, once', async () => {
      underWay();
      quit();
      await settle();
      expect(stopsInOrder()).toEqual([]);
      timers[0]!.fn();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1);
    });

    it('says the line when the round ends but the sweep is still under way (the next round is armed)', async () => {
      const { end } = underWay();
      quit();
      await settle();
      end(); // sweeping() stays true
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
    });

    it('says the line at once, with no wait and no timer, when the sweep is under way with no round running', async () => {
      begin();
      init();
      kill(1);
      sweepOf().sweeping = true;
      sweepOf().current = undefined;
      quit();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1);
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
    });

    it('waits for a sweep begun for a kill', async () => {
      begin();
      init();
      kill(1);
      let end!: () => void;
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>((r) => (end = r));
      quit();
      await settle();
      expect(stopsInOrder()).toEqual([]);
      sweepOf().sweeping = false;
      end();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('does not wait when the press is over (its kill-over), though a sweep says it is under way', async () => {
      begin();
      init();
      kill(1);
      killOver(1);
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>(() => undefined);
      quit();
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('does not wait when no sweep is under way, with a press under way', async () => {
      begin();
      init();
      kill(1);
      sweepOf().sweeping = false;
      quit();
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
      expect(diagnostics()).not.toContain(CUT_LINE);
    });

    it('does not wait when there is no sweep (a build that failed), with a press under way', async () => {
      fakeSweep.throwOnBuild = true;
      begin();
      init();
      kill(1);
      quit();
      expect(stopsInOrder()).toEqual(['gateway stop', 'writer stop']);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(timers).toEqual([]);
    });

    it('goes on when the round rejects (a stand-in that breaks its contract), and a second shutdown during the wait gets the same answer without a second wait', async () => {
      begin();
      init();
      kill(1);
      let fail!: (err: Error) => void;
      sweepOf().sweeping = true;
      sweepOf().current = new Promise<void>((_, r) => (fail = r));
      quit();
      quit();
      await settle();
      expect(timers).toHaveLength(1);
      expect(stopsInOrder()).toEqual([]);
      sweepOf().sweeping = false;
      fail(new Error('ZZSECRET round text'));
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('goes on when `sweeping` throws', async () => {
      begin();
      init();
      kill(1);
      // A sweep whose `sweeping` throws counts as not under way: no wait.
      Object.defineProperty(sweepOf(), 'sweeping', {
        get() {
          throw new Error('sweeping failed for KXSECRET-1');
        },
      });
      quit();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
    });

    it('answers a ticket request with the error and never reaches the ticket service while the quit waits for the sweep (ticket-i)', async () => {
      const { end } = underWay();
      const port = attach();
      const service = fakeTicket.services[0]!;
      let calls = 0;
      for (const name of ['preview', 'place', 'cancel', 'close', 'putBack'] as const) service[name] = (async () => (calls++, { kind: 'none' })) as never;
      quit();
      await settle();
      expect(control.count('shutdown-complete')).toBe(0); // the wait is still on: the ticket is not stopped yet, only the shutdown has begun
      expect(fakeTicket.stops).toBe(0);
      const ticker = 'KXTEST-26NOV17-T1';
      const intent = { ticker, side: 'yes', action: 'buy', price: 4_000, count: 100 };
      port.send({ type: 'ticket-preview', id: 1, intent });
      port.send({ type: 'ticket-place', id: 2, intent });
      port.send({ type: 'ticket-cancel', id: 3, orderKey: '123e4567-e89b-12d3-a456-426614174000' });
      port.send({ type: 'ticket-close', id: 4, ticker });
      port.send({ type: 'ticket-put-back', id: 5, ticker });
      await until(() => port.posted.length >= 5, 'the answers');
      expect(calls).toBe(0);
      expect(port.posted).toEqual([1, 2, 3, 4, 5].map((id) => ({ type: 'error', id, message: 'the ticket is not available' })));
      sweepOf().sweeping = false;
      end();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('keeps refusing the work a shutdown refuses while it waits (the end of a press included)', async () => {
      underWay();
      quit();
      await settle();
      killOver(1); // the end of a press is never taken while the core stops
      expect(fakeSweep.builds[0]!.stopping()).toBe(true);
      sweepOf().sweeping = false;
      timers[0]!.fn();
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it('uses the real timer when none is given: the bound ends the wait, with the line', async () => {
      vi.useFakeTimers();
      try {
        begin({ setTimer: undefined });
        init();
        kill(1);
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        quit();
        await vi.advanceTimersByTimeAsync(QUIT_WAIT_MS - 1);
        expect(stopsInOrder()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(diagnostics()).toContain(CUT_LINE);
        await vi.advanceTimersByTimeAsync(5_000); // the shutdown's own bound, so the afterEach's wait ends
      } finally {
        vi.useRealTimers();
      }
    });

    describe('the nudge (C2)', () => {
      it('nudges the sweep first, then waits for the round the nudge started', async () => {
        begin();
        init();
        kill(1);
        let end!: () => void;
        sweepOf().sweeping = true; // armed between rounds: no round runs
        sweepOf().current = undefined;
        sweepOf().onNudge = () => {
          sweepOf().current = new Promise<void>((r) => (end = r)); // the nudge runs the round now
        };
        quit();
        await settle();
        expect(sweepOf().nudges).toBe(1);
        expect(timers.map((t) => t.ms)).toEqual([QUIT_WAIT_MS]);
        expect(stopsInOrder()).toEqual([]);
        expect(order).toContain('sweep nudge');
        expect(order).not.toContain('sweep stop');
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(order.filter((e) => e === 'sweep nudge' || e === 'sweep stop')).toEqual(['sweep nudge', 'sweep stop']);
        expect(diagnostics()).not.toContain(CUT_LINE);
      });

      it('nudges once, though a second shutdown comes', async () => {
        const { end } = underWay();
        quit();
        quit();
        await settle();
        expect(sweepOf().nudges).toBe(1);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
      });

      it('does not nudge when no sweep is under way, though a press is', async () => {
        begin();
        init();
        kill(1);
        sweepOf().sweeping = false;
        quit();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(sweepOf().nudges).toBe(0);
      });

      it('goes on to wait when the nudge throws, and says nothing of its text', async () => {
        const { end } = underWay();
        sweepOf().throwOnNudge = true;
        quit();
        await settle();
        expect(sweepOf().nudges).toBe(1);
        expect(timers.map((t) => t.ms)).toEqual([QUIT_WAIT_MS]);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    describe("the quit's reason (C3)", () => {
      it.each([
        ['a session end', { reason: 'session-end' }],
        ['no reason', {}],
        ['a reason that is not a string', { reason: 7 }],
        ['a reason that is unknown', { reason: 'other' }],
        ['a reason of the wrong case', { reason: 'USER' }],
      ])('does not wait for the sweep for %s', async (_name, extra) => {
        begin();
        init();
        kill(1);
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        control.deliver({ type: 'shutdown', ...extra });
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']); // at once, in the same call
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(sweepOf().nudges).toBe(0);
        expect(timers).toEqual([]);
        expect(diagnostics()).not.toContain(CUT_LINE);
      });

      it('waits for the owner\'s quit (`reason: "user"`)', async () => {
        const { end } = underWay();
        control.deliver({ type: 'shutdown', reason: 'user' });
        await settle();
        expect(stopsInOrder()).toEqual([]);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('ends the wait at once when a second shutdown with a session end arrives during it, says the line, and answers both', async () => {
        underWay();
        quit();
        await settle();
        expect(stopsInOrder()).toEqual([]);
        control.deliver({ type: 'shutdown', reason: 'session-end' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(diagnostics().filter((d) => d === CUT_LINE)).toHaveLength(1); // the sweep was still under way
        expect(sweepOf().nudges).toBe(1);
      });

      it('does not end the wait for a second shutdown that has no reason, a user reason, or comes after the wait is over', async () => {
        const { end } = underWay();
        quit();
        await settle();
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown', reason: 'user' });
        await settle();
        expect(stopsInOrder()).toEqual([]);
        sweepOf().sweeping = false;
        end();
        await until(() => control.count('shutdown-complete') === 3, 'the answers');
        control.deliver({ type: 'shutdown', reason: 'session-end' }); // the wait is over: nothing to end
        await until(() => control.count('shutdown-complete') === 4, 'the fourth answer');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
      });

      it('does not wait when the first shutdown is a session end, though a user one comes after it', async () => {
        begin();
        init();
        kill(1);
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        control.deliver({ type: 'shutdown', reason: 'session-end' });
        control.deliver({ type: 'shutdown', reason: 'user' });
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(timers).toEqual([]);
      });

      it('does not wait on the parent-gone path', async () => {
        let alive = true;
        begin({
          parentProbe: () => {
            if (!alive) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
          },
          parentWatchMs: 10,
        });
        init();
        kill(1);
        sweepOf().sweeping = true;
        sweepOf().current = new Promise<void>(() => undefined);
        alive = false;
        await until(() => exit.mock.calls.length > 0, 'the exit');
        expect(stopsInOrder()).toEqual(['sweep stop', 'gateway stop', 'writer stop']);
        expect(sweepOf().nudges).toBe(0);
        expect(diagnostics()).not.toContain(CUT_LINE);
      });
    });
  });
});

// A fill the private feed delivers is told to the event views' account reads, so the positions behind "You hold a position in this event" are read again.
