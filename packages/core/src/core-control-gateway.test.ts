// The core's control channel: the order gateway's wiring (step 9a).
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

describe('the order gateway (step 9a)', () => {
  const fakeStorage: NonNullable<CoreDeps['startStorage']> = () => ({ service: { api: {} } as never, stop: async () => undefined });
  const SIM = { environment: 'production', fetch: vi.fn(async () => ({ sentinel: 'the simulated answer' })) } as unknown as SyntheticKalshi;
  const COMMITTED = { sentinel: 'the committed order' };
  const BUILD_FAILED = 'gateway: the order gateway could not be started';

  /** Events across the stand-ins, in order. */
  let order: string[];
  let reconcilerReady: boolean;
  let ledgerStub: LedgerServiceLike;
  /** What the ledger stand-in's `isReady` answers (default: ready), and the log the core gave the ledger (it says `ledger: ready` through it). */
  let ledgerReady: boolean;
  let ledgerSays: ((line: string) => void) | undefined;
  let getOrderCalls: string[];
  /** The tracker and the keeper the core built (the objects as passed on). */
  let trackerBuilt: unknown;
  let keeperBuilt: unknown;
  const lines = (prefix: string): string[] => control.posted.flatMap((m) => (m.type === 'diagnostic' && m.detail.startsWith(prefix) ? [m.detail] : []));
  const diagnostics = (): string[] => control.posted.filter((m) => m.type === 'diagnostic').map((m) => (m as { detail: string }).detail);

  beforeEach(() => {
    order = [];
    reconcilerReady = false;
    ledgerReady = true;
    ledgerSays = undefined;
    getOrderCalls = [];
    trackerBuilt = undefined;
    keeperBuilt = undefined;
    fakeGateway.onStop = () => void order.push('gateway stop');
    ledgerStub = {
      begin: () => undefined,
      record: () => undefined,
      isReady: () => ledgerReady,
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
      getOrder: ((key: string) => {
        getOrderCalls.push(key);
        return Promise.resolve(COMMITTED);
      }) as never,
      commitOrder: () => undefined as never,
      openOrders: () => undefined as never,
      dayCost: () => undefined as never,
      latestLocalDate: () => undefined as never, endedOrdersSince: () => undefined as never, earliestHeldMs: async () => undefined, fillMarkMs: async () => undefined, setFillMarkMs: async () => undefined, getFill: async () => undefined, stats: () => ({ added: 0, repeats: 0, conflicts: 0, extras: 0, rejected: 0, restarts: 0 }),
      stop: async () => {
        order.push('ledger stop');
      },
    };
  });

  /** The core with a storage, the ledger stand-in, the tracker, the reconciler and the keeper recorded in `order`, and the gateway stand-in. */
  const begin = (over: Partial<CoreDeps> = {}): void =>
    start({
      storageWorkerPath: 'storage-worker.cjs',
      startStorage: fakeStorage,
      startLedger: (o) => {
        ledgerSays = o.log;
        return ledgerStub;
      },
      startOrderTracker: () => {
        const tracker = { onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => void order.push('tracker stop') };
        trackerBuilt = tracker;
        return tracker;
      },
      startOrderReconciler: () => ({
        start: () => void order.push('reconciler start'),
        stop: () => void order.push('reconciler stop'),
        onLacked: () => undefined,
        onUpdate: () => undefined,
        recheck: () => undefined,
        ready: () => reconcilerReady,
      }),
      createGroupKeepers: (o) => {
        keeperBuilt = fakeKeeper.create(o);
        return keeperBuilt as never;
      },
      createGateway: (o) => {
        order.push('gateway build');
        return fakeGateway.create(o);
      },
      ...over,
    });

  describe('building it', () => {
    it('builds it once, right after the reconciler, and a second init is ignored', () => {
      begin();
      expect(fakeGateway.builds).toEqual([]); // not before init
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build']);
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build']);
    });

    it("gives it the run's environment, a real run, the order client, the keeper, the ledger and the tracker", () => {
      begin();
      init({ environment: 'production' });
      const o = fakeGateway.builds[0]!;
      expect(o.environment).toBe('production');
      expect(o.synthetic).toBe(false);
      expect(o.orders).toBe(ORDER_CLIENT);
      expect(o.groups.orderGroupId(2)).toBeUndefined();
      expect(o.groups.hasGroup?.()).toBe(false); // the stand-in keepers hold no group
      expect(o.ledger).toBe(ledgerStub);
      expect(o.steps).toBe(trackerBuilt);
      expect(typeof o.market).toBe('function');
      expect(typeof o.feeOf).toBe('function');
      expect(typeof o.log).toBe('function');
    });

    it("gives it the run's environment", () => {
      begin();
      init();
      expect(fakeGateway.builds[0]!.environment).toBe('production');
    });

    // The gateway's view of the keepers (Kenning's decision 39): one slot per exchange index, a trip on any of them refuses all.
    describe('the keepers behind its groups (Kenning\'s decision 39)', () => {
      interface Slots {
        calls: string[];
        ids: Record<number, string>;
        held: string[];
        tripped: boolean | 'throws';
        heldThrows: boolean;
      }
      const slotsFor = (over: Partial<Slots> = {}): Slots => ({ calls: [], ids: { 0: 'G0', 2: 'G2', 3: 'G3' }, held: ['G0', 'G2', 'G3'], tripped: false, heldThrows: false, ...over });
      const beginWith = (s: Slots): NonNullable<typeof fakeGateway.builds[0]>['groups'] => {
        begin({
          createGroupKeepers: () =>
            ({
              orderGroupId: (i: number) => {
                s.calls.push(`orderGroupId ${i}`);
                return s.ids[i];
              },
              orderGroupIds: () => {
                if (s.heldThrows) throw new Error('held failed');
                return s.held;
              },
              isTripped: () => {
                if (s.tripped === 'throws') throw new Error('trip read failed');
                return s.tripped;
              },
              onUpdate: () => undefined,
              onSaved: () => undefined,
              onOrderRefused: (g: string, c: string) => void s.calls.push(`onOrderRefused ${g} ${c}`),
              keysChanged: () => undefined,
              capsChanged: () => undefined,
              stop: () => undefined,
            }) as never,
        });
        init();
        return fakeGateway.builds[0]!.groups;
      };

      it('asks the keepers for the index it is given and returns their ID', () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.orderGroupId(3)).toBe('G3');
        expect(groups.orderGroupId(0)).toBe('G0');
        expect(groups.orderGroupId(5)).toBeUndefined(); // an index with no group
        expect(s.calls).toEqual(['orderGroupId 3', 'orderGroupId 0', 'orderGroupId 5']);
      });

      it('hands out no group while the keepers say a group is tripped, and none when they cannot say', () => {
        const s = slotsFor({ tripped: true });
        const groups = beginWith(s);
        expect(groups.orderGroupId(3)).toBeUndefined();
        expect(s.calls).toEqual([]);
        s.tripped = 'throws';
        expect(groups.orderGroupId(3)).toBeUndefined();
        s.tripped = false;
        expect(groups.orderGroupId(3)).toBe('G3');
      });

      it("a trip on index 2 leaves an index-0 order's group undefined", () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.orderGroupId(0)).toBe('G0');
        s.tripped = true; // index 2's group trips: the keepers' `isTripped` covers every slot
        expect(groups.orderGroupId(0)).toBeUndefined();
        expect(groups.orderGroupId(2)).toBeUndefined();
        expect(groups.orderGroupId(3)).toBeUndefined();
      });

      it('has a group when the keepers hold any, none when they hold none, and not when they throw', () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.hasGroup?.()).toBe(true);
        s.held = [];
        expect(groups.hasGroup?.()).toBe(false);
        s.heldThrows = true;
        let answer: unknown;
        try {
          answer = groups.hasGroup?.();
        } catch {
          answer = 'threw';
        }
        expect(answer).not.toBe(true);
      });

      it("passes the keepers' trip through, true and false", () => {
        const s = slotsFor();
        const groups = beginWith(s);
        expect(groups.isTripped?.()).toBe(false);
        s.tripped = true;
        expect(groups.isTripped?.()).toBe(true);
      });

      it('passes a refusal on to the keepers once, with its group and code', () => {
        const s = slotsFor();
        const groups = beginWith(s);
        groups.onOrderRefused('g', 'code');
        expect(s.calls).toEqual(['onOrderRefused g code']);
      });
    });

    // Step 12b (KaDesk's decisions 54 point 2, 56 point 2, 57): every consumer asks the one holder of the trading account, at use time.
    describe('the trading account (step 12b)', () => {
      const consumers = (): { name: string; account: () => number | undefined }[] => [
        { name: 'the gateway', account: fakeGateway.builds[0]!.account },
        { name: 'the never-flip guard', account: fakeFlip.builds[0]!.account },
        { name: 'the one-action Close', account: fakeOneClose.builds[0]!.account },
        { name: 'the ticket service', account: fakeTicket.builds[0]!.account },
      ];

      it('gives the gateway, the guard, the Close and the ticket service the account keys\' account, asked at each use', () => {
        begin();
        init();
        // Before the first keys message: no account (fail closed), for each.
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
        for (const c of consumers()) expect(c.account(), c.name).toBe(7);
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 63 });
        for (const c of consumers()) expect(c.account(), c.name).toBe(63);
        // The same functions follow a later message: they are not read once at build.
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 64 });
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
      });

      it('is the primary account (0) when the keys message names no subaccount, for each; and the subaccount when it does (KaDesk\'s decision 59)', () => {
        begin();
        init();
        control.deliver({ type: 'keys', read: null, trading: null });
        for (const c of consumers()) expect(c.account(), c.name).toBe(0);
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: null });
        for (const c of consumers()) expect(c.account(), c.name).toBe(0);
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 3 });
        for (const c of consumers()) expect(c.account(), c.name).toBe(3);
      });

      it.each([0, 64, 1.5, '1', NaN])('a subaccount of %s in the message gives each of them no account (and says so with the fixed line)', (bad) => {
        begin();
        init();
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: bad });
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
        expect(lines('keys:')).toEqual(['keys: the subaccount from main is not a number from 1 to 63; no order or order group is made until main sends a good one']);
      });

      it('ignores a subaccount in a message before init, as it does the keys', () => {
        begin();
        control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
        init();
        for (const c of consumers()) expect(c.account(), c.name).toBeUndefined();
      });
    });

    // The replay tests' seam (step 10c-i): the order keys the gateway draws.
    it('gives it the `newOrderKey` the core was given, as it is', () => {
      const newOrderKey = (): string => 'KEY-A';
      begin({ newOrderKey });
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.newOrderKey).toBe(newOrderKey);
    });

    it('gives it no `newOrderKey` when the core was given none, so the gateway draws its own', () => {
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect('newOrderKey' in fakeGateway.builds[0]!).toBe(false);
    });

    // The lookup (step 9d-i, KaDesk's decision 45): asked once, at the later of the gateway's build and the ledger's being ready.
    it('asks it to look up the open orders once, at the build when the ledger was ready first, and a second init does not ask again', () => {
      begin();
      expect(fakeGateway.lookUpOpens).toBe(0); // not before init
      init();
      expect(fakeGateway.lookUpOpens).toBe(1);
      init();
      expect(fakeGateway.lookUpOpens).toBe(1);
    });

    it('asks for the lookup after the build, not before (the ledger ready first)', () => {
      fakeGateway.lookUpOpenImpl = async () => void order.push('look up open');
      begin();
      init();
      expect(order).toEqual(['reconciler start', 'gateway build', 'look up open']);
    });

    it('does not ask for the lookup at the build while the ledger is not ready, and asks when the ledger says it is ready', () => {
      fakeGateway.lookUpOpenImpl = async () => void order.push('look up open');
      ledgerReady = false;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(0);
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'look up open']);
    });

    it('asks only once when the ledger says ready more than once', () => {
      ledgerReady = false;
      begin();
      init();
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      ledgerSays!('ledger: ready again');
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(1);
    });

    it('asks only once when the ledger was ready at the build and says ready afterwards', () => {
      begin();
      init();
      expect(fakeGateway.lookUpOpens).toBe(1);
      ledgerSays!('ledger: ready again');
      expect(fakeGateway.lookUpOpens).toBe(1);
    });

    it('does not ask on other ledger lines, or on a ready line while the ledger answers not ready', () => {
      ledgerReady = false;
      begin();
      init();
      ledgerSays!('ledger: could not start (the worker stopped); trying again');
      ledgerReady = true;
      ledgerSays!('worker started');
      expect(fakeGateway.lookUpOpens).toBe(0);
      ledgerReady = false;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('does not ask when the ledger says ready before the gateway exists and no gateway is ever built', () => {
      fakeGateway.throwOnBuild = true;
      ledgerReady = false;
      begin();
      init();
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('does not ask when the ledger becomes ready after the shutdown began', () => {
      ledgerReady = false;
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('says the one fixed line when the lookup, asked for at the ledger ready, rejects or throws', async () => {
      fakeGateway.lookUpOpenImpl = () => Promise.reject(new Error('ZZSECRET lookup text'));
      ledgerReady = false;
      begin();
      init();
      expect(diagnostics()).not.toContain('gateway: the order lookup could not be started');
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      await until(() => diagnostics().includes('gateway: the order lookup could not be started'), 'the fixed line');
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('says the one fixed line when the lookup throws on being called at the ledger ready', () => {
      fakeGateway.lookUpOpenImpl = () => {
        throw new Error('ZZSECRET lookup text');
      };
      ledgerReady = false;
      begin();
      init();
      ledgerReady = true;
      expect(() => ledgerSays!('ledger: ready')).not.toThrow();
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(fakeGateway.builds).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('does not ask for the lookup when no gateway is built (a build that throws)', () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.lookUpOpens).toBe(0);
    });

    it('says one fixed line when the lookup rejects, keeps the gateway, and nothing escapes', async () => {
      fakeGateway.lookUpOpenImpl = () => Promise.reject(new Error('ZZSECRET lookup text'));
      begin();
      init();
      await until(() => diagnostics().includes('gateway: the order lookup could not be started'), 'the fixed line');
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(diagnostics()).not.toContain(BUILD_FAILED);
      expect(fakeGateway.builds).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('says the same line when the lookup throws on being called, keeps the gateway, and nothing escapes', () => {
      fakeGateway.lookUpOpenImpl = () => {
        throw new Error('ZZSECRET lookup text');
      };
      begin();
      expect(() => init()).not.toThrow();
      expect(diagnostics().filter((d) => d === 'gateway: the order lookup could not be started')).toHaveLength(1);
      expect(diagnostics()).not.toContain(BUILD_FAILED);
      expect(fakeGateway.builds).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
    });

    it('says nothing when the lookup is asked for and answers', async () => {
      begin();
      init();
      await new Promise((r) => setTimeout(r, 20));
      expect(diagnostics().filter((d) => d.startsWith('gateway: the order lookup'))).toEqual([]);
    });

    it("gives it the stopping state's read-only view, read at each call", () => {
      begin();
      init();
      const view = fakeGateway.builds[0]!.stopping;
      expect(Object.keys(view).sort()).toEqual(['isStopping', 'onChange']);
      expect(view.isStopping()).toBe(false);
      kill(1);
      expect(view.isStopping()).toBe(true);
      killOver(1);
      expect(view.isStopping()).toBe(false);
    });

    it('gives it an `audit` option that writes each row to the ledger as it is, in order', async () => {
      const rows: unknown[] = [];
      ledgerStub.addAudit = async (row) => {
        rows.push(row);
        return 'added' as const;
      };
      begin();
      init();
      const audit = fakeGateway.builds[0]!.audit;
      expect(typeof audit).toBe('function');
      audit!({ atMs: 11, source: 'core', kind: 'intent', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'placed' });
      audit!({ atMs: 12, source: 'core', kind: 'cancel', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'canceled', code: 'ok' });
      await until(() => rows.length === 2, 'both rows');
      expect(rows).toEqual([
        { atMs: 11, source: 'core', kind: 'intent', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'placed' },
        { atMs: 12, source: 'core', kind: 'cancel', orderKey: 'k1', ticker: 'KXTEST-1', outcome: 'canceled', code: 'ok' },
      ]);
    });

    describe('its trading lock (`tradingLocked`, step 9c-iii)', () => {
      const lockLines = (): string[] => lines('trading lock');
      const LOCKED = 'trading lock: locked';
      const UNLOCKED = 'trading lock: unlocked';
      const NOT_BOOLEAN = 'trading lock refused: the value is not a boolean, so trading is locked';

      it('is locked before main has sent any trading-lock message, and says nothing', () => {
        begin();
        init();
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([]);
      });

      it('follows a trading-lock message, both ways, read at each call, and says each', () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        control.deliver({ type: 'trading-lock', locked: true });
        expect(o.tradingLocked()).toBe(true);
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        expect(lockLines()).toEqual([UNLOCKED, LOCKED, UNLOCKED]);
      });

      it('says each lock it applies, a repeated one included', () => {
        begin();
        init();
        control.deliver({ type: 'trading-lock', locked: true });
        control.deliver({ type: 'trading-lock', locked: true });
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([LOCKED, LOCKED]);
      });

      it.each([
        ['text', 'false'],
        ['a number', 0],
        ['null', null],
        ['missing', undefined],
        ['an object', { a: 1 }],
      ])('a value that is %s locks, from an unlocked state, and says so', (_name, bad) => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        control.deliver({ type: 'trading-lock', locked: bad });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([UNLOCKED, NOT_BOOLEAN]);
      });

      it('stays locked on a bad value, and a good false unlocks only after', () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: 'false' });
        expect(o.tradingLocked()).toBe(true);
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(false);
        expect(lockLines()).toEqual([NOT_BOOLEAN, UNLOCKED]);
      });

      it('a false before init does not unlock: the gateway is built locked, and nothing is said', () => {
        begin();
        control.deliver({ type: 'trading-lock', locked: false });
        init();
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).not.toContain(UNLOCKED);
      });

      it('a false after a refused init does not unlock or say anything', () => {
        begin();
        init({ synthetic: 'yes' });
        control.deliver({ type: 'trading-lock', locked: false });
        expect(fakeGateway.builds).toEqual([]);
        expect(lockLines()).toEqual([]);
      });

      it('a bad value and then a true: locked, each said', () => {
        begin();
        init();
        control.deliver({ type: 'trading-lock', locked: null });
        control.deliver({ type: 'trading-lock', locked: true });
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([NOT_BOOLEAN, LOCKED]);
      });

      it('still locks on a true after a shutdown began, and says so', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: true });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([UNLOCKED, LOCKED]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('locks on a value that is not a boolean after a shutdown began, and says so', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: false });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: 'false' });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([UNLOCKED, NOT_BOOLEAN]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('ignores a false after a shutdown began: it stays locked, and nothing is said', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('a false after a shutdown began does not undo a lock that was set before it', async () => {
        begin();
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'trading-lock', locked: true });
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'trading-lock', locked: false });
        expect(o.tradingLocked()).toBe(true);
        expect(lockLines()).toEqual([LOCKED]);
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('says only fixed phrases, never the value it was given', () => {
        begin();
        init();
        for (const v of [true, false, 'SECRET-TEXT', { k: 'SECRET-TEXT' }, null]) control.deliver({ type: 'trading-lock', locked: v });
        const seen = lockLines();
        expect(seen.length).toBeGreaterThan(0);
        for (const l of seen) expect([LOCKED, UNLOCKED, NOT_BOOLEAN]).toContain(l);
        expect(logs.join(' | ')).not.toContain('SECRET-TEXT');
        expect(JSON.stringify(control.posted)).not.toContain('SECRET-TEXT');
      });
    });

    describe("its caps' lift (`caps-lift`, step 13b, KaDesk's decision 59 points 5 to 7)", () => {
      const capsLines = (): string[] => lines('caps');
      const LIFTED = 'caps: lifted';
      const RESTORED = 'caps: restored';
      const NOT_A_TIME = 'caps lift refused: the time is not one to come, so the caps hold';
      const NOW = 1_800_000_000_000;
      const HOUR = 3_600_000;
      let clock: ReturnType<typeof vi.spyOn> | undefined;
      let now = NOW;
      beforeEach(() => {
        now = NOW;
        clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      });
      afterEach(() => {
        clock?.mockRestore();
        clock = undefined;
      });
      const gatewayView = (): boolean => fakeGateway.builds[0]!.capsLifted!();
      const ticketView = (): number | null => fakeTicket.builds[0]!.capsLiftedUntil!();
      const keeperView = (): boolean => fakeKeeper.builds[0]!.capsLifted!();
      const keeperCalls = (): number => fakeKeeper.calls.filter((c) => c === 'capsChanged').length;
      const deliver = (until: unknown): void => control.deliver({ type: 'caps-lift', until });

      it('is given to the gateway, the ticket service and the keeper, and the caps hold before main has sent anything, saying nothing', () => {
        begin();
        init();
        expect(typeof fakeGateway.builds[0]!.capsLifted).toBe('function');
        expect(typeof fakeTicket.builds[0]!.capsLiftedUntil).toBe('function');
        expect(typeof fakeKeeper.builds[0]!.capsLifted).toBe('function');
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        expect(capsLines()).toEqual([]);
        expect(keeperCalls()).toBe(0);
      });

      it('a time to come lifts the caps for each consumer, read live, and says so; a null restores them', () => {
        begin();
        init();
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(true);
        expect(ticketView()).toBe(NOW + HOUR);
        expect(keeperView()).toBe(true);
        deliver(null);
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        deliver(NOW + 2 * HOUR);
        expect(ticketView()).toBe(NOW + 2 * HOUR);
        expect(capsLines()).toEqual([LIFTED, RESTORED, LIFTED]);
      });

      it('tells the group keeper at each change, after the state is set', () => {
        begin();
        init();
        const seen: boolean[] = [];
        fakeKeeper.onCall = (c) => {
          if (c === 'capsChanged') seen.push(keeperView());
        };
        deliver(NOW + HOUR);
        deliver(null);
        deliver(NOW + HOUR);
        deliver('bad');
        expect(keeperCalls()).toBe(4);
        expect(seen).toEqual([true, false, true, false]);
      });

      it('a keeper whose capsChanged throws harms nothing: the state is set, and the next message is delivered', () => {
        begin();
        init();
        fakeKeeper.throwOnCapsChanged = true;
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(true);
        deliver(null);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, RESTORED]);
        expect(logs).not.toContain('a control message failed: caps-lift');
      });

      it.each([
        ['a time already past', NOW - 1],
        ['now', NOW],
        ['a fraction', NOW + HOUR + 0.5],
        ['two days ahead', NOW + 48 * HOUR],
        ['a lift and a minute and a millisecond ahead', NOW + CAPS_LIFT_MS + 60_001],
        ['zero', 0],
        ['NaN', Number.NaN],
        ['Infinity', Number.POSITIVE_INFINITY],
        ['text', String(NOW + HOUR)],
        ['an object', { until: NOW + HOUR }],
        ['missing', undefined],
      ])('%s: the caps hold, from a lifted state too, and it says so', (_name, bad) => {
        begin();
        init();
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(true);
        deliver(bad);
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
      });

      it('null never lifts, and a bad value on a holding state never lifts either', () => {
        begin();
        init();
        deliver(null);
        deliver('x');
        deliver(Number.NaN);
        deliver(NOW - HOUR);
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
      });

      it('a lift before init is ignored: the gateway is built with the caps holding, and nothing is said', () => {
        begin();
        deliver(NOW + HOUR);
        init();
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(capsLines()).toEqual([]);
      });

      it('a lift after a refused init is ignored', () => {
        begin();
        init({ synthetic: 'yes' });
        deliver(NOW + HOUR);
        expect(fakeGateway.builds).toEqual([]);
        expect(capsLines()).toEqual([]);
      });

      it('ignores a lift after a shutdown began: the caps hold, and nothing is said', async () => {
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        deliver(NOW + HOUR);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([]);
        expect(keeperCalls()).toBe(0);
        clock?.mockRestore();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('a restore applies after a shutdown began', async () => {
        begin();
        init();
        deliver(NOW + HOUR);
        control.deliver({ type: 'shutdown' });
        deliver(null);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, RESTORED]);
        expect(keeperCalls()).toBe(2);
        clock?.mockRestore();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('a bad value applies after a shutdown began', async () => {
        begin();
        init();
        deliver(NOW + HOUR);
        control.deliver({ type: 'shutdown' });
        deliver('later');
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
        clock?.mockRestore();
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
      });

      it('ends by itself when its time has come, for each consumer, with no message', () => {
        begin();
        init();
        deliver(NOW + HOUR);
        now = NOW + HOUR - 1;
        expect(gatewayView()).toBe(true);
        expect(ticketView()).toBe(NOW + HOUR);
        expect(keeperView()).toBe(true);
        now = NOW + HOUR;
        expect(gatewayView()).toBe(false);
        expect(ticketView()).toBeNull();
        expect(keeperView()).toBe(false);
        now = NOW + 5 * HOUR;
        expect(gatewayView()).toBe(false);
      });

      it('lifts for a time exactly a lift and a minute ahead, and not for one a millisecond more', () => {
        begin();
        init();
        deliver(NOW + CAPS_LIFT_MS + 60_000);
        expect(gatewayView()).toBe(true);
        expect(ticketView()).toBe(NOW + CAPS_LIFT_MS + 60_000);
        deliver(NOW + CAPS_LIFT_MS + 60_001);
        expect(gatewayView()).toBe(false);
        expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
      });

      describe('its timer', () => {
        const EXPIRED = 'caps: restored (expired)';
        const fakeTimers = (): void => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // the clock stays the spy's

        it('fires at the lift\'s time, restores the caps and tells the keeper once, with no message from main', () => {
          begin();
          init();
          fakeTimers();
          deliver(NOW + HOUR);
          expect(keeperCalls()).toBe(1);
          now = NOW + HOUR - 1;
          vi.advanceTimersByTime(HOUR - 1);
          expect(keeperCalls()).toBe(1);
          expect(capsLines()).toEqual([LIFTED]);
          now = NOW + HOUR;
          const seen: boolean[] = [];
          fakeKeeper.onCall = (c) => {
            if (c === 'capsChanged') seen.push(keeperView());
          };
          vi.advanceTimersByTime(1);
          expect(keeperCalls()).toBe(2);
          expect(seen).toEqual([false]); // after the state is set
          expect(capsLines()).toEqual([LIFTED, EXPIRED]);
          vi.advanceTimersByTime(10 * HOUR);
          expect(keeperCalls()).toBe(2);
          deliver(null); // main's null, late: no change
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, EXPIRED]);
        });

        it('is one timer for a lift', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          expect(vi.getTimerCount()).toBe(before + 1);
        });

        it('is cleared by a restore, so it never fires', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          deliver(null);
          expect(vi.getTimerCount()).toBe(before);
          now = NOW + 2 * HOUR;
          vi.advanceTimersByTime(2 * HOUR);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, RESTORED]);
        });

        it('is cleared by a refused value, so it never fires', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          deliver('later');
          expect(vi.getTimerCount()).toBe(before);
          now = NOW + 2 * HOUR;
          vi.advanceTimersByTime(2 * HOUR);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, NOT_A_TIME]);
        });

        it('is replaced by a new lift: the first time passes with the caps still lifted, and the new time ends it once', () => {
          begin();
          init();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          deliver(NOW + 2 * HOUR);
          expect(vi.getTimerCount()).toBe(before + 1);
          now = NOW + HOUR;
          vi.advanceTimersByTime(HOUR);
          expect(keeperView()).toBe(true);
          expect(keeperCalls()).toBe(2);
          now = NOW + 2 * HOUR;
          vi.advanceTimersByTime(HOUR);
          expect(keeperView()).toBe(false);
          expect(keeperCalls()).toBe(3);
          expect(capsLines()).toEqual([LIFTED, LIFTED, EXPIRED]);
        });

        it('is not armed by a lift that is ignored before init', () => {
          begin();
          fakeTimers();
          const before = vi.getTimerCount();
          deliver(NOW + HOUR);
          expect(vi.getTimerCount()).toBe(before);
          expect(capsLines()).toEqual([]);
        });
      });

      describe('a change of the stored value', () => {
        it('is all that tells the keeper and says a line: a null while the caps hold says nothing, at each core ready', () => {
          begin();
          init();
          deliver(null);
          deliver(null);
          expect(keeperCalls()).toBe(0);
          expect(capsLines()).toEqual([]);
          deliver(NOW + HOUR);
          deliver(null);
          deliver(null);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, RESTORED]);
        });

        it('a refused value while the caps hold says its line but does not tell the keeper', () => {
          begin();
          init();
          deliver('x');
          expect(keeperCalls()).toBe(0);
          expect(capsLines()).toEqual([NOT_A_TIME]);
        });

        it('the same time twice is one change', () => {
          begin();
          init();
          deliver(NOW + HOUR);
          deliver(NOW + HOUR);
          expect(keeperCalls()).toBe(1);
          expect(capsLines()).toEqual([LIFTED]);
          expect(gatewayView()).toBe(true);
        });

        it('compares the stored value, not the live view: a null after the time has passed but before the timer fired is a change', () => {
          begin();
          init();
          deliver(NOW + HOUR);
          now = NOW + 2 * HOUR;
          expect(gatewayView()).toBe(false);
          deliver(null);
          expect(keeperCalls()).toBe(2);
          expect(capsLines()).toEqual([LIFTED, RESTORED]);
        });
      });

      it('is independent of the trading lock', () => {
        begin();
        init();
        deliver(NOW + HOUR);
        expect(fakeGateway.builds[0]!.tradingLocked()).toBe(true);
        control.deliver({ type: 'trading-lock', locked: false });
        control.deliver({ type: 'trading-lock', locked: true });
        expect(gatewayView()).toBe(true);
      });

      it('says only fixed phrases, never the value it was given', () => {
        begin();
        init();
        for (const v of [NOW + HOUR, null, 'SECRET-TEXT', { k: 'SECRET-TEXT' }, Number.NaN]) deliver(v);
        const seen = capsLines();
        expect(seen.length).toBeGreaterThan(0);
        for (const l of seen) expect([LIFTED, RESTORED, NOT_A_TIME]).toContain(l);
        expect(logs.join(' | ')).not.toContain('SECRET-TEXT');
        expect(JSON.stringify(control.posted)).not.toContain('SECRET-TEXT');
      });
    });

    it("reads the reconciler's `ready()` for `ordersChecked`, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      expect(o.ordersChecked()).toBe(false);
      reconcilerReady = true;
      expect(o.ordersChecked()).toBe(true);
      reconcilerReady = false;
      expect(o.ordersChecked()).toBe(false);
    });

    it("reads the live module's `privateLive()` for `privateLive`, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      expect(o.privateLive()).toBe(false);
      fakeLive.privateLiveNow = true;
      expect(o.privateLive()).toBe(true);
      fakeLive.privateLiveNow = false;
      expect(o.privateLive()).toBe(false);
    });

    it('answers false for `privateLive` when the live module could not be started (never true for a missing module)', () => {
      fakeLive.failStart = true;
      fakeLive.privateLiveNow = true; // never asked: there is no module
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1); // a real run does not depend on the live module
      expect(fakeGateway.builds[0]!.privateLive()).toBe(false);
    });

    it("reads the live module's `privateSilentMs()` for `privateSilentMs`, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      expect(o.privateSilentMs()).toBeUndefined();
      fakeLive.privateSilentNow = 1_234;
      expect(o.privateSilentMs()).toBe(1_234);
      fakeLive.privateSilentNow = 0;
      expect(o.privateSilentMs()).toBe(0);
      fakeLive.privateSilentNow = undefined;
      expect(o.privateSilentMs()).toBeUndefined();
    });

    it('answers undefined for `privateSilentMs` when the live module could not be started', () => {
      fakeLive.failStart = true;
      fakeLive.privateSilentNow = 1_234; // never asked: there is no module
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.privateSilentMs()).toBeUndefined();
    });

    it("reads the live module's `bookForOrders(ticker)` for `book`, with the ticker, at each call", () => {
      begin();
      init();
      const o = fakeGateway.builds[0]!;
      const first: BookForOrders = { feedLive: true, silentMs: 100, reliable: true, bestBid: 4_000, bestAsk: 4_200 };
      const second: BookForOrders = { feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null };
      expect(o.book('KXTEST-1')).toBeUndefined(); // not watched
      fakeLive.books['KXTEST-1'] = first;
      expect(o.book('KXTEST-1')).toBe(first);
      expect(o.book('KXTEST-2')).toBeUndefined();
      fakeLive.books['KXTEST-1'] = second;
      expect(o.book('KXTEST-1')).toBe(second);
      expect(fakeLive.bookAsked).toEqual(['KXTEST-1', 'KXTEST-1', 'KXTEST-2', 'KXTEST-1']);
    });

    it('answers undefined for `book` when the live module could not be started', () => {
      fakeLive.failStart = true;
      fakeLive.books['KXTEST-1'] = { feedLive: true, silentMs: 1, reliable: true, bestBid: 1, bestAsk: 2 }; // never asked: there is no module
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.book('KXTEST-1')).toBeUndefined();
      expect(fakeLive.bookAsked).toEqual([]);
    });

    describe('its fee lookup (`feeOf`)', () => {
      const MARKET = 'KXTEST-26JAN01-T50';
      const EVENT = 'KXTEST-26JAN01';
      /** A REST client that records each read as `[method, argument, priority]`. */
      const priorityRest = () => {
        const calls: [string, unknown, unknown][] = [];
        const client = {
          marketRaw: async (ticker: string, priority?: unknown) => {
            calls.push(['marketRaw', ticker, priority]);
            return { event_ticker: EVENT };
          },
          eventWithMarkets: async (ticker: string, priority?: unknown) => {
            calls.push(['eventWithMarkets', ticker, priority]);
            return parseEventWithMarkets({ event: { ...syntheticEvent({ event_ticker: ticker }), markets: [syntheticMarket()] } });
          },
          series: async (ticker: string, priority?: unknown) => {
            calls.push(['series', ticker, priority]);
            return parseSeries(syntheticSeries({ ticker: 'KXTEST', fee_type: 'quadratic', fee_multiplier: 0.07 }));
          },
          seriesFeeChanges: async (_o: unknown, priority?: unknown) => {
            calls.push(['seriesFeeChanges', _o, priority]);
            return Object.assign([], { skipped: 0 });
          },
          eventFeeChanges: (o: unknown, priority?: unknown) => {
            calls.push(['eventFeeChanges', o, priority]);
            return (async function* () {
              yield Object.assign([], { skipped: 0 });
            })();
          },
        };
        return { client, calls };
      };

      it("reads the given ticker's market, then the event, series and both fee-change lists, every read at the order path's priority", async () => {
        const rest = priorityRest();
        begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });
        init();
        const fee = await fakeGateway.builds[0]!.feeOf(MARKET);
        expect(fee?.eventTicker).toBe(EVENT);
        expect(rest.calls[0]).toEqual(['marketRaw', MARKET, Priority.Orders]);
        expect(rest.calls.map((c) => c[0])).toEqual(['marketRaw', 'eventWithMarkets', 'series', 'seriesFeeChanges', 'eventFeeChanges']);
        expect(rest.calls.every((c) => c[2] === Priority.Orders)).toBe(true);
        expect(Priority.Orders).toBeLessThan(Priority.Interactive); // served first
      });

      it('asks about each ticker it is given', async () => {
        const rest = priorityRest();
        begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });
        init();
        await fakeGateway.builds[0]!.feeOf('KXA-26JAN01-T1');
        await fakeGateway.builds[0]!.feeOf('KXB-26JAN01-T2');
        expect(rest.calls.filter((c) => c[0] === 'marketRaw').map((c) => c[1])).toEqual(['KXA-26JAN01-T1', 'KXB-26JAN01-T2']);
      });

      it("uses the machine's clock (`Date.now`), read at each lookup, for its reads and its fee", async () => {
        const rest = priorityRest();
        begin({ createKalshiRest: () => ({ client: rest.client as never, limiter: REST_LIMITER as never }) });
        init();
        const now = vi.spyOn(Date, 'now');
        try {
          const fee = await fakeGateway.builds[0]!.feeOf(MARKET);
          expect(now).toHaveBeenCalled();
          expect(fee?.largestSince(Date.now())).toEqual(parseExactDecimal('0.07'));
        } finally {
          now.mockRestore();
        }
      });
    });

    it("reads a market through the REST client at the order path's priority", async () => {
      const market = vi.fn(async (ticker: string) => ({ ticker }));
      begin({ createKalshiRest: () => ({ client: { market } as never, limiter: REST_LIMITER as never }) });
      init();
      const got = await fakeGateway.builds[0]!.market('KXTEST-1');
      expect(got).toEqual({ ticker: 'KXTEST-1' });
      expect(market).toHaveBeenCalledWith('KXTEST-1', Priority.Orders);
    });

    it("passes the gateway's lines to main as they are", () => {
      begin();
      init();
      fakeGateway.builds[0]!.log('gateway: an order was refused');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'gateway: an order was refused' });
    });

    it('builds none in a simulated run (nor the reconciler)', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeGateway.builds).toEqual([]);
      expect(order).not.toContain('reconciler start');
      expect(order).not.toContain('gateway build');
    });

    it('builds none without a ledger', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeGateway.builds).toEqual([]);
    });

    it('builds none without an order client', () => {
      fakeOrders.throwOnClient = true;
      begin();
      init();
      expect(fakeGateway.builds).toEqual([]);
    });

    it('builds none when the reconciler could not be built or started', () => {
      begin({
        startOrderReconciler: () => {
          throw new Error('C:\\secret\\orders is locked');
        },
      });
      init();
      expect(diagnostics()).toContain('ledger: the order check could not be started');
      expect(fakeGateway.builds).toEqual([]);
      expect(order).not.toContain('gateway build');
    });

    it('builds none when the keeper could not be built (no group can be carried)', () => {
      fakeKeeper.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toEqual([]);
    });

    it('builds none, and stops none, when init fails', async () => {
      fakeLive.throwOnFeedListen = true;
      begin();
      attach(); // its channel is built again at init, with the hub, and that throws
      init();
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeGateway.builds).toEqual([]);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeGateway.stops).toBe(0);
    });

    it('tells main one fixed line, and the core goes on, when the build throws', async () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(diagnostics().filter((d) => d === BUILD_FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(exit).not.toHaveBeenCalled();
      expect(order).toEqual(['reconciler start', 'gateway build']); // the reconciler runs on (the build was tried, and threw)
      expect(fakeOrders.clients).toHaveLength(1);
      expect(fakeKeeper.builds).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(fakeGateway.stops).toBe(0); // none to stop
      expect(order).toEqual(['reconciler start', 'gateway build', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });
  });

  // A trading key held for cancels only (the owner's decision, 2026-11-23): the `keys` case passes the flag on, and the order client and the gateway ask the keys' own answer.
  describe('a trading key for cancels only', () => {
    const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEYS = { type: 'keys', read: { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-0001', pem: pem() }, trading: { keyId: 'a1b2c3d4-0000-4000-8000-tradingkeyid-002', pem: pem() } } as const;
    const answers = () => [fakeGateway.builds[0]!.ordersAllowed!(), fakeOrders.clients[0]!.ordersAllowed!()];

    it('gives the order client and the gateway the keys own answer: false until a trading key without the flag arrives, and replaced with each message', () => {
      begin();
      init();
      expect(answers()).toEqual([false, false]); // no keys yet
      control.deliver(KEYS);
      expect(answers()).toEqual([true, true]);
      control.deliver({ ...KEYS, cancelsOnly: true });
      expect(answers()).toEqual([false, false]);
      control.deliver({ ...KEYS, cancelsOnly: false });
      expect(answers()).toEqual([true, true]);
      control.deliver({ ...KEYS, cancelsOnly: 'true' } as never);
      expect(answers()).toEqual([false, false]);
      control.deliver({ ...KEYS, cancelsOnly: undefined });
      expect(answers()).toEqual([true, true]);
      control.deliver({ ...KEYS, trading: null } as never);
      expect(answers()).toEqual([false, false]);
    });

    it('keeps the trading key for cancels with the flag set', () => {
      begin();
      init();
      control.deliver({ ...KEYS, canMove: true, cancelsOnly: true });
      expect(fakeOrders.clients[0]!.tradingKey()).toBeDefined();
      expect(answers()).toEqual([false, false]);
    });
  });

  // The shard funding (Kenning's decision 42): the gateway and the account view are given it in a real run, it starts once the ledger is ready and the read key is held, hears the
  // fills and stops in the shutdown. `funding/funding.ts` has its own tests; the stand-in here is what the wiring was given.
  describe('the shard funding (Kenning\'s decision 42)', () => {
    const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEYS = { type: 'keys', read: { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-0001', pem: pem() }, trading: { keyId: 'a1b2c3d4-0000-4000-8000-tradingkeyid-002', pem: pem() }, canMove: true };
    let builds: Parameters<NonNullable<CoreDeps['createFunding']>>[0][];
    let calls: string[];
    const standIn: NonNullable<CoreDeps['createFunding']> = (o) => {
      builds.push(o);
      return {
        assess: async () => ({ kind: 'skip' as const }), moveFor: async () => ({ kind: 'moved' as const }), status: () => ({ state: 'kept' }) as never,
        start: () => void calls.push('start'), onFill: () => void calls.push('fill'), onStopsChanged: () => void calls.push('stops'),
        onChange: (fn) => (calls.push('subscribed'), () => void calls.push(`unsubscribed ${typeof fn}`)),
        stop: () => void (order.push('funding stop'), calls.push('stop')),
      };
    };
    beforeEach(() => void ((builds = []), (calls = [])));
    // The fill catch-up's stand-in runs the start-up check (Kenning's decision 62) at its start, as its first round would: the ledger held no fills, the round brings `fills` (none: clean).
    const firstRound = (fills: readonly unknown[] = []): Partial<CoreDeps> => ({ startFillCatchUp: (r) => ({ start: () => void ((ledgerStub.fillsSince = async () => []), r.beforeFirstRound!().then(() => r.onFirstRound!(fills as never))), recheck: () => undefined, stop: () => undefined, stats: () => CATCH_UP_STATS }) });

    it('is built once in a real run and handed to the gateway and the account view, which read its status and follow its changes', () => {
      begin({ createFunding: standIn });
      init();
      expect(builds).toHaveLength(1);
      const funding = fakeGateway.builds[0]!.funding!;
      expect(funding.moveFor).toBeTypeOf('function');
      const view = fakeAccountView.builds[0]!;
      expect(view.funding?.()).toEqual({ state: 'kept' });
      const release = view.onFundingChanged!(() => undefined);
      expect(calls).toEqual(['subscribed']);
      release();
      expect(calls).toEqual(['subscribed', 'unsubscribed function']);
    });

    it('is told the money key, the trading account and the owner\'s settings as the core holds them, at each use; no start-up check settled, and no group tripped', () => {
      begin({ createFunding: standIn });
      init();
      const o = builds[0]!;
      expect([o.canMove(), o.account(), o.locked(), o.stopping(), o.shuttingDown(), o.capsLifted?.(), o.startUpSettled(), o.groupTripped()]).toEqual([false, undefined, true, false, false, false, false, false]);
      control.deliver(KEYS);
      expect([o.canMove(), o.account()]).toEqual([true, 0]);
      control.deliver({ ...KEYS, canMove: false });
      expect(o.canMove()).toBe(false);
    });

    it('is built in a simulated run never: no gateway, no funding', () => {
      begin({ createFunding: standIn });
      init({ synthetic: true });
      expect(builds).toEqual([]);
      expect(fakeGateway.builds).toEqual([]);
    });

    it('starts once the ledger is ready and the read key is held, and only once', () => {
      begin({ createFunding: standIn });
      init();
      expect(calls).toEqual([]); // ready ledger, no keys yet
      control.deliver(KEYS);
      control.deliver(KEYS);
      expect(calls).toEqual(['start']);
    });

    it('waits for a ledger that is not ready, and starts when it says it is', () => {
      ledgerReady = false;
      begin({ createFunding: standIn });
      init();
      control.deliver(KEYS);
      expect(calls).toEqual([]);
      ledgerReady = true;
      ledgerSays!('ledger: ready');
      expect(calls).toEqual(['start']);
    });

    it('hears each fill the private feed delivers, and no other event', () => {
      begin({ createFunding: standIn });
      init();
      for (const l of fakeLive.privateListeners) void l({ kind: 'fill', fill: { tsMs: Date.now() }, raw: '{}' } as unknown as PrivateEvent);
      for (const l of fakeLive.privateListeners) void l({ kind: 'order', order: { orderId: 'K-1', status: 'resting', fillCount: 0 } } as unknown as PrivateEvent);
      expect(calls).toEqual(['fill']);
    });

    it('tells the funding at each kill, kill-over and trading lock message, and when a group trips, so its floor checks at once', () => {
      begin({ createFunding: standIn });
      init();
      calls = [];
      kill();
      expect(calls).toEqual(['stops']);
      killOver(9); // another press's id: refused, nothing changed
      expect(calls).toEqual(['stops']);
      killOver();
      expect(calls).toEqual(['stops', 'stops']);
      calls = [];
      control.deliver({ type: 'trading-lock', locked: false });
      expect(calls).toEqual(['stops']);
      control.deliver({ type: 'trading-lock', locked: true });
      expect(calls).toEqual(['stops', 'stops']);
      calls = [];
      fakeKeeper.builds[0]!.tripped('live');
      expect(calls).toEqual(['stops']);
    });

    it('tells the funding only after the state changed, so the floor it kicks sees the new stop', async () => {
      const seen: string[] = [];
      let tripped = false;
      begin({
        ...firstRound(),
        createFunding: (o) => ({ ...standIn(o), onStopsChanged: () => void seen.push(`${o.stopping()} ${o.locked()} ${o.groupTripped()}`) }),
        createGroupKeepers: (o) => ({ ...fakeKeeper.create(o), isTripped: () => tripped }) as never,
      });
      init();
      await until(() => builds[0]!.startUpSettled() === true, 'the clean start-up check');
      seen.length = 0;
      control.deliver({ type: 'trading-lock', locked: false });
      kill();
      killOver();
      control.deliver({ type: 'trading-lock', locked: true });
      tripped = true;
      fakeKeeper.builds[0]!.tripped('live');
      // stopping, locked, a tripped group: each line is the state the message (or the trip) had just made.
      expect(seen).toEqual(['false false false', 'true false false', 'false false false', 'false true false', 'false true true']);
    });

    // The start-up check's clean report (`order-groups-clean`) lets main reset the groups at start; a press under way resets them itself (decision 43).
    it('tells main the order groups are clean once the start-up check is clean, with no press under way', async () => {
      begin({ ...firstRound(), createFunding: standIn });
      init();
      await until(() => control.count('order-groups-clean') > 0, 'the clean report');
      await new Promise((r) => setTimeout(r, 20));
      expect(control.count('order-groups-clean')).toBe(1);
    });

    it('does not tell main the order groups are clean while a press is under way', async () => {
      begin({ ...firstRound(), createFunding: standIn });
      init();
      kill(1);
      await until(() => builds[0]!.startUpSettled() === true, 'the clean start-up check');
      await new Promise((r) => setTimeout(r, 20));
      expect(control.count('order-groups-clean')).toBe(0);
    });

    it('is told of a stop that a funding throws on, and goes on', () => {
      begin({ createFunding: (o) => ({ ...standIn(o), onStopsChanged: () => { throw new Error('boom'); } }) });
      init();
      expect(() => control.deliver({ type: 'trading-lock', locked: true })).not.toThrow();
      expect(() => fakeKeeper.builds[0]!.tripped('live')).not.toThrow();
      expect(control.posted.some((m) => m.type === 'order-group-tripped')).toBe(true);
    });

    it('stops in the shutdown, once, right after the gateway', async () => {
      begin({ createFunding: standIn });
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(calls).toEqual(['stop']);
      expect(order).toEqual(['reconciler start', 'gateway build', 'gateway stop', 'funding stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });

    it('re-reads the core own stops at each use: the lock, the stopping state, the start-up check settled, a tripped group and the shutdown', async () => {
      let tripped = false;
      begin({ ...firstRound(), createFunding: standIn, createGroupKeepers: (o) => ({ ...fakeKeeper.create(o), isTripped: () => tripped }) as never });
      init();
      const o = builds[0]!;
      const stops = (): boolean[] => [o.locked(), o.stopping(), o.startUpSettled(), o.groupTripped(), o.shuttingDown()];
      expect(stops()).toEqual([true, false, false, false, false]); // the start-up check (Kenning's decision 62) runs after the ledger's read: not settled yet
      await until(() => o.startUpSettled() === true, 'the clean start-up check');
      expect(stops()).toEqual([true, false, true, false, false]);
      control.deliver({ type: 'trading-lock', locked: false });
      expect(stops()).toEqual([false, false, true, false, false]);
      kill();
      expect(stops()).toEqual([false, true, true, false, false]);
      tripped = true;
      expect(stops()).toEqual([false, true, true, true, false]);
      tripped = false;
      killOver();
      control.deliver({ type: 'trading-lock', locked: true });
      expect(stops()).toEqual([true, false, true, false, false]);
      control.deliver({ type: 'shutdown' });
      expect(o.shuttingDown()).toBe(true);
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
    });

    it.each([[false, true], ['yes', true], [true, false]] as const)('tells main of a trip while closed (3 contracts on shard 2 before the run) itself unless the keepers answer exactly true (%j: %j); the check settles', async (answer, told) => {
      begin({ ...firstRound([{ tradeId: 'T-1', orderId: 'K-1', tsMs: Date.now() - 60_000, count: 300, exchangeIndex: 2 }]), createFunding: standIn, createGroupKeepers: (o) => ({ ...fakeKeeper.create(o), tripWhileClosed: () => answer }) as never });
      init();
      await until(() => builds[0]!.startUpSettled() === true, 'the settled start-up check');
      expect(control.posted.filter((m) => m.type === 'order-group-tripped')).toEqual(told ? [{ type: 'order-group-tripped', why: 'while-closed' }] : []);
    });

    describe('the transfer client keys and the cash reads', () => {
      type Seen = { url: string; method: string; key: string | null };
      let seen: Seen[];
      beforeEach(() => {
        seen = [];
        vi.stubGlobal(
          'fetch',
          vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string> | Headers }) => {
            seen.push({ url: String(url), method: init?.method ?? 'GET', key: new Headers(init?.headers).get('KALSHI-ACCESS-KEY') });
            return new Response(JSON.stringify({ transfer_id: 'T-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
          }),
        );
      });
      afterEach(() => void vi.unstubAllGlobals());
      const transfers = (): Seen[] => seen.filter((r) => r.url.includes('intra_exchange_instance_transfer'));
      const move = { from: 0, to: 2, amountCenticents: 1_000, clientTransferId: 'move-1', mayStillSend: () => true };

      it('signs a move with the trading key id and a transfer read with the read key id', async () => {
        begin({ createFunding: standIn });
        init();
        control.deliver(KEYS);
        const client = builds[0]!.client;
        await client.move(move);
        await client.status('T-1');
        expect(transfers().map((r) => [r.method, r.key])).toEqual([
          ['POST', KEYS.trading.keyId],
          ['GET', KEYS.read.keyId],
        ]);
      });

      it('refuses a move with `no-money-key` and fetches nothing when the core key cannot move cash', async () => {
        begin({ createFunding: standIn });
        init();
        control.deliver({ ...KEYS, canMove: false });
        expect(await builds[0]!.client.move(move)).toEqual({ kind: 'refused', status: 0, code: 'no-money-key' });
        expect(transfers()).toEqual([]);
      });

      it('reads a shard cash at the tier asked for, and the cash on its way out at each read', async () => {
        const shardBalance = vi.fn(async (_auth: unknown, _shard: number, _priority: Priority) => ({ balance: 5_000_000, portfolioValue: 0, updatedTs: null }));
        (ledgerStub as unknown as { openOrders: () => Promise<unknown[]> }).openOrders = async () => [];
        begin({
          createFunding: standIn,
          createKalshiRest: () => ({ client: { shardBalance } as never, limiter: REST_LIMITER as never }),
          createOrderClient: () => ({ getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }) }) as never,
        });
        init();
        control.deliver(KEYS);
        const o = builds[0]!;
        const out = vi.spyOn(o.store, 'pendingOutMicro');
        await o.cash.available(0, { fresh: true });
        await o.cash.available(0, { fresh: true, background: true });
        expect(shardBalance.mock.calls.map((c) => [c[1], c[2]])).toEqual([[0, Priority.Orders], [0, Priority.Background]]);
        expect(out.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(out.mock.calls[0]![0]).toBe(0);
        expect(Number.isSafeInteger(out.mock.calls[0]![1])).toBe(true);
      });
    });

    it('the cash view says a read that failed, and says nothing once the core is shutting down', async () => {
      const shardBalance = vi.fn(async () => {
        throw new Error('cut off');
      });
      (ledgerStub as unknown as { openOrders: () => Promise<unknown[]> }).openOrders = async () => [];
      begin({
        createFunding: standIn,
        createKalshiRest: () => ({ client: { shardBalance } as never, limiter: REST_LIMITER as never }),
        createOrderClient: () => ({ getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }) }) as never,
      });
      init();
      control.deliver(KEYS);
      const cash = builds[0]!.cash;
      const LINE = "funding: a shard's cash could not be read";
      await cash.available(0, { fresh: true });
      expect(diagnostics().filter((d) => d === LINE)).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await cash.available(2, { fresh: true });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(shardBalance).toHaveBeenCalledTimes(2); // the second read ran, and failed
      expect(diagnostics().filter((d) => d === LINE)).toHaveLength(1);
    });

    it('a funding that cannot be built leaves the gateway built without it, with one fixed line', () => {
      begin({
        createFunding: () => {
          throw new Error('no funding for KXSECRET-1');
        },
      });
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.builds[0]!.funding).toBeUndefined();
      expect(diagnostics()).toContain('funding: could not be set up');
      expect(diagnostics().join('\n')).not.toContain('KXSECRET');
    });
  });

  describe('stopping it', () => {
    it('stops it in the shutdown, before the reconciler and the tracker, and once however often the shutdown is asked', async () => {
      begin();
      init();
      expect(fakeGateway.stops).toBe(0);
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(fakeGateway.stops).toBe(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'gateway stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });

    it("stops it before the live module's synchronous stop", async () => {
      begin({
        startLive: (o) => {
          const wiring = fakeLive.start(o);
          const stopSync = wiring.stopSync.bind(wiring);
          wiring.stopSync = () => {
            order.push('live stopSync');
            stopSync();
          };
          return wiring;
        },
      });
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order.indexOf('gateway stop')).toBeGreaterThan(-1);
      expect(order.indexOf('live stopSync')).toBeGreaterThan(-1);
      expect(order.indexOf('gateway stop')).toBeLessThan(order.indexOf('live stopSync'));
    });

    it('stops it before the group keeper too', async () => {
      begin();
      fakeKeeper.onCall = (call) => {
        if (call === 'stop') order.push('keeper stop');
      };
      init();
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the answer');
      expect(order.indexOf('gateway stop')).toBeGreaterThan(-1);
      expect(order.indexOf('gateway stop')).toBeLessThan(order.indexOf('keeper stop'));
    });

    it('a stop that throws is one fixed line, and the rest of the shutdown goes on', async () => {
      fakeGateway.throwOnStop = true;
      begin();
      init();
      control.deliver({ type: 'shutdown' });
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 2, 'the answers');
      expect(logs.filter((l) => l === 'the order gateway could not be stopped cleanly')).toHaveLength(1);
      expect(fakeGateway.stops).toBe(1); // not tried again
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(order).toEqual(['reconciler start', 'gateway build', 'gateway stop', 'reconciler stop', 'tracker stop', 'ledger stop']);
    });
  });

  // The gateway's portfolio reads and its latest fill (step 9b-ii, KaDesk's decision 36 point 3).
  describe('its portfolio reads and its latest fill (step 9b-ii)', () => {
    const pemText = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEY_A = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000A', pem: pemText() };
    const KEY_B = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000B', pem: pemText() };
    const POSITIONS = { sentinel: 'the positions' };
    const BALANCE = { sentinel: 'the balance' };
    /** A REST client that records each portfolio read as `[method, ...arguments]`. */
    const portfolioRest = () => {
      const calls: unknown[][] = [];
      const client = {
        positions: async (...args: unknown[]) => {
          calls.push(['positions', ...args]);
          return POSITIONS;
        },
        userDataTimestamp: async (...args: unknown[]) => {
          calls.push(['userDataTimestamp', ...args]);
          return 1_700_000_000_000;
        },
        balance: async (...args: unknown[]) => {
          calls.push(['balance', ...args]);
          return BALANCE;
        },
      };
      return { client, calls };
    };
    const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const fillAt = (tsMs: unknown) => ({ kind: 'fill', fill: { tsMs }, raw: '{}' });

    describe('the portfolio', () => {
      it('names the subaccount it is given in the positions read: each call its own, never a fixed 0', async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const portfolio = fakeGateway.builds[0]!.portfolio;
        await portfolio.positions('KXTEST-26NOV17', 7);
        await portfolio.positions('KXTEST-26NOV17', 63);
        await portfolio.positions('KXTEST-26NOV17', 0);
        expect(rest.calls.map((c) => c[2])).toEqual([
          { eventTicker: 'KXTEST-26NOV17', subaccount: 7 },
          { eventTicker: 'KXTEST-26NOV17', subaccount: 63 },
          { eventTicker: 'KXTEST-26NOV17', subaccount: 0 },
        ]);
      });

      it("reads the event's positions of the account it is given (0 here) with the read key, at the order path's priority", async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const answer = await fakeGateway.builds[0]!.portfolio.positions('KXTEST-26NOV17', 0);
        expect(answer).toBe(POSITIONS);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, query, priority] = rest.calls[0]! as [string, { keyId: string }, unknown, unknown];
        expect(method).toBe('positions');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(query).toEqual({ eventTicker: 'KXTEST-26NOV17', subaccount: 0 });
        expect(priority).toBe(Priority.Orders);
      });

      it("reads Kalshi's user-data timestamp with the read key, at the order path's priority", async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const at = await fakeGateway.builds[0]!.portfolio.userDataTimestamp();
        expect(at).toBe(1_700_000_000_000);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, priority] = rest.calls[0]! as [string, { keyId: string }, unknown];
        expect(method).toBe('userDataTimestamp');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(priority).toBe(Priority.Orders);
      });

      it("gives the ticket its own positions read: the event and account asked, the read key, at the interactive priority, and rejecting without a key", async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        const { positions } = fakeTicket.builds[0]!;
        await expect(positions('KXTEST-26NOV17', 7)).rejects.toThrow('no read key');
        expect(rest.calls).toEqual([]);
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        expect(await positions('KXTEST-26NOV17', 7)).toBe(POSITIONS);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, query, priority] = rest.calls[0]! as [string, { keyId: string }, unknown, unknown];
        expect(method).toBe('positions');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(query).toEqual({ eventTicker: 'KXTEST-26NOV17', subaccount: 7 });
        expect(priority).toBe(Priority.Interactive);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(positions('KXTEST-26NOV17', 7)).rejects.toThrow('no read key');
        expect(rest.calls).toHaveLength(1);
      });

      it('takes the read key at each call: a replaced key is used at once, and a cleared one is not', async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        const portfolio = fakeGateway.builds[0]!.portfolio;
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await portfolio.positions('KXTEST-26NOV17', 0);
        control.deliver({ type: 'keys', read: KEY_B, trading: null });
        await portfolio.positions('KXTEST-26NOV17', 0);
        await portfolio.userDataTimestamp();
        expect(rest.calls.map((c) => (c[1] as { keyId: string }).keyId)).toEqual([KEY_A.keyId, KEY_B.keyId, KEY_B.keyId]);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(portfolio.positions('KXTEST-26NOV17', 0)).rejects.toThrow();
        expect(rest.calls).toHaveLength(3);
      });

      it('rejects, without calling the REST client, when there is no read key', async () => {
        const rest = portfolioRest();
        beginWith(rest.client);
        init();
        const portfolio = fakeGateway.builds[0]!.portfolio;
        await expect(portfolio.positions('KXTEST-26NOV17', 0)).rejects.toThrow();
        await expect(portfolio.userDataTimestamp()).rejects.toThrow();
        expect(rest.calls).toEqual([]);
        // The same with only a trading key.
        control.deliver({ type: 'keys', read: null, trading: KEY_A });
        await expect(portfolio.positions('KXTEST-26NOV17', 0)).rejects.toThrow();
        await expect(portfolio.userDataTimestamp()).rejects.toThrow();
        expect(rest.calls).toEqual([]);
      });
    });

    // KaDesk's decision 60: the $30 cash ceiling is gone, so the gateway is given no balance read and the core reads no balance for it.
    it("gives the gateway no balance read, and reads no balance at build or at an order's checks (KaDesk's decision 60)", () => {
      const rest = portfolioRest();
      beginWith(rest.client);
      init();
      control.deliver({ type: 'keys', read: KEY_A, trading: null });
      expect('balance' in fakeGateway.builds[0]!).toBe(false);
      expect(rest.calls).toEqual([]);
    });

    describe('the latest fill (`lastFillMs`)', () => {
      it('is undefined before any fill', () => {
        begin();
        init();
        expect(fakeGateway.builds[0]!.lastFillMs()).toBeUndefined();
        // and its two constants: Kalshi's time trusted within 60 s of the clock, a feed gap put 5 s past it
        expect(FILL_TIME_TRUST_MS).toBe(60_000);
        expect(FEED_GAP_FLOOR_MS).toBe(5_000);
      });

      // The machine's clock is fixed, so each value below is exact.
      const NOW = 1_700_000_000_000;
      let clock: { mockReturnValue(value: number): unknown; mockRestore(): void };
      beforeEach(() => {
        clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      });
      afterEach(() => {
        clock.mockRestore();
      });
      const orderAt = (fillCount: unknown, lastUpdatedTsMs?: unknown) => ({
        kind: 'order',
        order: { orderId: 'K-1', status: 'executed', fillCount, ...(lastUpdatedTsMs === undefined ? {} : { lastUpdatedTsMs }) },
      });

      it("is the time of the fill the private feed delivered, Kalshi's time as given, when it is within 60 s of the machine's clock", () => {
        begin();
        init();
        emitAll(fillAt(NOW - 10_123));
        expect(fakeGateway.builds[0]!.lastFillMs()).toBe(NOW - 10_123);
      });

      it("takes a fill's time at 60 s from the machine's clock, either side, and the machine's now at 60 s and 1 ms", () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(NOW - FILL_TIME_TRUST_MS));
        expect(last()).toBe(NOW - FILL_TIME_TRUST_MS);
        emitAll(fillAt(NOW - FILL_TIME_TRUST_MS - 1)); // too early: counts as now
        expect(last()).toBe(NOW);
        emitAll(fillAt(NOW + FILL_TIME_TRUST_MS)); // the limit, kept
        expect(last()).toBe(NOW + FILL_TIME_TRUST_MS);
        clock.mockReturnValue(NOW + 120_000); // later, a time 60.001 s before the new now is too early
        emitAll(fillAt(NOW + 59_999));
        expect(last()).toBe(NOW + 120_000);
      });

      it('is the largest time: a later fill with an earlier time does not lower it, and a later time raises it', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(NOW - 2000));
        emitAll(fillAt(NOW - 4000));
        expect(last()).toBe(NOW - 2000);
        emitAll(fillAt(NOW - 2000));
        expect(last()).toBe(NOW - 2000);
        emitAll(fillAt(NOW - 1000));
        expect(last()).toBe(NOW - 1000);
      });

      it.each([
        ['NaN', Number.NaN],
        ['Infinity', Number.POSITIVE_INFINITY],
        ['-Infinity', Number.NEGATIVE_INFINITY],
        ['a string', String(NOW - 5000)],
        ['null', null],
        ['nothing', undefined],
        ['a time far in the past', 1000],
        ['a time an hour ahead', NOW + 3_600_000],
      ])("counts a fill whose time is %s as the machine's now", (_name, bad) => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(bad));
        expect(last()).toBe(NOW);
      });

      it("keeps the floor when a bad time counts as a now that is earlier than a time already kept", () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(fillAt(NOW + 30_000)); // ahead of the clock but within 60 s
        expect(last()).toBe(NOW + 30_000);
        emitAll(fillAt(Number.NaN)); // counts as NOW, which is lower
        emitAll(fillAt(1000));
        expect(last()).toBe(NOW + 30_000);
      });

      it("is the order update's last-updated time when the update shows a fill and the time is within 60 s of the machine's clock", () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(orderAt(1, NOW - 20_000));
        expect(last()).toBe(NOW - 20_000);
        emitAll(orderAt(3, NOW - 30_000)); // earlier: does not lower it
        expect(last()).toBe(NOW - 20_000);
        emitAll(orderAt(3, NOW - 5_000));
        expect(last()).toBe(NOW - 5_000);
      });

      it.each([
        ['absent', undefined],
        ['NaN', Number.NaN],
        ['a string', '1700000000000'],
        ['null', null],
        ['far in the past', 5000],
        ['an hour ahead', NOW + 3_600_000],
      ])("counts an order update's last-updated time that is %s as the machine's now when the update shows a fill", (_name, bad) => {
        begin();
        init();
        emitAll(orderAt(2, bad));
        expect(fakeGateway.builds[0]!.lastFillMs()).toBe(NOW);
      });

      it('is not changed by an order update with no fill, whatever its last-updated time', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(orderAt(0, NOW - 1000));
        emitAll(orderAt(0));
        emitAll({ kind: 'order', order: { orderId: 'K-1', status: 'resting', lastUpdatedTsMs: NOW - 1000 } }); // no fill count at all
        expect(last()).toBeUndefined();
        emitAll(fillAt(NOW - 3000));
        emitAll(orderAt(0, NOW - 500));
        expect(last()).toBe(NOW - 3000);
      });

      it.each([
        ['a stream start', { kind: 'stream-start', channel: 'fill' }],
        ['a stream start of no channel', { kind: 'stream-start' }],
        ['a missed message of the fill channel', { kind: 'missed', channel: 'fill', why: 'unreadable' }],
        ['a missed message of the order channel', { kind: 'missed', channel: 'order', why: 'unreadable' }],
        ['a missed message of no channel', { kind: 'missed', why: 'unreadable' }],
        ['a change of the feed state', { kind: 'state', state: 'live' }],
      ])("raises it to the machine's now plus 5 s at %s", (_name, e) => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll(e);
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
        clock.mockReturnValue(NOW + 10_000); // a later gap raises it again
        emitAll(e);
        expect(last()).toBe(NOW + 10_000 + FEED_GAP_FLOOR_MS);
      });

      it('does not lower a floor that a gap raised: a fill before it, and a gap at an earlier clock, leave it', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll({ kind: 'state', state: 'live' });
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
        emitAll(fillAt(NOW - 1000));
        emitAll(orderAt(1, NOW - 1000));
        clock.mockReturnValue(NOW - 30_000);
        emitAll({ kind: 'missed', channel: 'fill' });
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
      });

      it('is raised by a fill after a gap only when the fill is later than the gap floor', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        emitAll({ kind: 'stream-start', channel: 'fill' });
        emitAll(fillAt(NOW + 4000));
        expect(last()).toBe(NOW + FEED_GAP_FLOOR_MS);
        emitAll(fillAt(NOW + 6000));
        expect(last()).toBe(NOW + 6000);
      });

      it('is not changed by a group update or any other private event', () => {
        begin();
        init();
        const last = fakeGateway.builds[0]!.lastFillMs;
        for (const e of [
          { kind: 'group', update: { eventType: 'triggered', orderGroupId: 'G'.repeat(8), tsMs: NOW } },
          { kind: 'positions', positions: [] },
          { kind: 'something-else' },
        ]) emitAll(e);
        expect(last()).toBeUndefined();
        emitAll(fillAt(NOW - 1000));
        emitAll({ kind: 'group', update: { eventType: 'triggered', orderGroupId: 'G'.repeat(8), tsMs: NOW + 9000 } });
        expect(last()).toBe(NOW - 1000);
      });

      it('throws, and main is told in a fixed phrase, when its listener could not be registered', () => {
        fakeLive.privateListenFailsFrom = 2; // the ledger's and the order group keeper's listeners register; the fill-time listener's does not
        begin();
        init();
        expect(fakeLive.privateListeners).toHaveLength(2);
        expect(diagnostics().filter((d) => d === 'gateway: could not listen to the private feed for fills; orders are refused')).toHaveLength(1);
        expect(JSON.stringify([logs, control.posted])).not.toContain('listen failed');
        expect(fakeGateway.builds).toHaveLength(1); // the gateway is still built: it refuses, rather than guess
        expect(() => fakeGateway.builds[0]!.lastFillMs()).toThrow();
        emitAll(fillAt(Date.now()));
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(() => fakeGateway.builds[0]!.lastFillMs()).toThrow(); // and a fill or a gap heard by the others changes nothing
        expect(exit).not.toHaveBeenCalled();
      });

      it('throws too when no private listener can be registered at all, and the core goes on', () => {
        fakeLive.throwOnPrivateListen = true;
        begin();
        init();
        expect(diagnostics()).toContain('gateway: could not listen to the private feed for fills; orders are refused');
        expect(() => fakeGateway.builds[0]!.lastFillMs()).toThrow();
        expect(exit).not.toHaveBeenCalled();
      });
    });
  });

  // The gateway's exchange status, netting setting and clock (step 9c-i, KaDesk's decision 40; docs/order-entry.md checks 5 to 7).
  describe('its exchange status, netting setting and clock (step 9c-i)', () => {
    const pemText = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEY_A = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000A', pem: pemText() };
    const KEY_B = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000B', pem: pemText() };
    const STATUS = { sentinel: 'the exchange status' };
    const ON_LINE = 'gateway: netting is on for the trading account on a shard, or not listed: no order goes in an event it holds no position in there';
    const OFF_LINE = 'gateway: netting is off for the trading account';
    type Entry = { subaccount: number; enabled: boolean; exchangeIndex: number | null };
    const entry = (subaccount: number, enabled: boolean, exchangeIndex: number | null = null): Entry => ({ subaccount, enabled, exchangeIndex });
    /**
     * A REST client that records each call as `[method, ...arguments]`; `entries` is what the netting read answers, read at each call. The pause marker's
     * own reads (the background priority, step 9c-iii) are kept apart in `background`, so `calls` holds only what the gateway asked for.
     */
    const nettingRest = (entries: () => Entry[] = () => []) => {
      const calls: unknown[][] = [];
      const background: unknown[][] = [];
      const client = {
        exchangeStatus: async (...args: unknown[]) => {
          (args[0] === Priority.Background ? background : calls).push(['exchangeStatus', ...args]);
          return STATUS;
        },
        nettingConfigs: async (...args: unknown[]) => {
          calls.push(['nettingConfigs', ...args]);
          return entries();
        },
      };
      return { client, calls, background };
    };
    const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
    const nettingLines = (): string[] => diagnostics().filter((d) => d.startsWith('gateway: netting'));
    const REAL_URL = 'https://external-api.kalshi.com/trade-api/v2/x';
    const GET = { method: 'GET', headers: {}, redirect: 'error' } as never;
    /** An answer carrying a `Date` header of the PC's present time (the real transport's `fetch`, replaced, gives it). */
    const answerWithDate = (): Response => new Response('{}', { headers: { date: new Date().toUTCString() } });

    it("reads the REST client's exchange status, at the order path's priority, at each call", async () => {
      const rest = nettingRest();
      beginWith(rest.client);
      init();
      const o = fakeGateway.builds[0]!;
      expect(rest.calls).toEqual([]); // nothing is read at build
      expect(await o.exchangeStatus()).toBe(STATUS);
      expect(await o.exchangeStatus()).toBe(STATUS);
      expect(rest.calls).toEqual([['exchangeStatus', Priority.Orders], ['exchangeStatus', Priority.Orders]]);
    });

    describe("the netting setting (`netting`: the primary account's entries)", () => {
      it("reads the primary account's netting configs with the read key, at the order path's priority", async () => {
        const rest = nettingRest(() => [entry(0, true)]);
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await fakeGateway.builds[0]!.netting(0);
        expect(rest.calls).toHaveLength(1);
        const [method, auth, priority] = rest.calls[0]! as [string, { keyId: string }, unknown];
        expect(method).toBe('nettingConfigs');
        expect(auth.keyId).toBe(KEY_A.keyId);
        expect(priority).toBe(Priority.Orders);
      });

      it("answers for the subaccount it is given: only that account's entries, and the line says the trading account", async () => {
        const entries = [entry(0, false, 0), entry(7, true, 1), entry(9, false, 2)];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        expect(await o.netting(7)).toEqual([{ exchangeIndex: 1, enabled: true }]);
        expect(nettingLines()).toEqual([ON_LINE]);
        expect(await o.netting(9)).toEqual([{ exchangeIndex: 2, enabled: false }]);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]);
        expect(await o.netting(0)).toEqual([{ exchangeIndex: 0, enabled: false }]);
        expect(await o.netting(8)).toEqual([]); // not listed
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]);
        expect(JSON.stringify(nettingLines())).not.toContain('primary');
      });

      it('takes the read key at each call: a replaced key is used at once, and a cleared one is not', async () => {
        const rest = nettingRest(() => [entry(0, true)]);
        beginWith(rest.client);
        init();
        const o = fakeGateway.builds[0]!;
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await o.netting(0);
        control.deliver({ type: 'keys', read: KEY_B, trading: null });
        await o.netting(0);
        expect(rest.calls.map((c) => (c[1] as { keyId: string }).keyId)).toEqual([KEY_A.keyId, KEY_B.keyId]);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(o.netting(0)).rejects.toThrow();
        expect(rest.calls).toHaveLength(2);
      });

      it('rejects, without calling the REST client or saying anything, when there is no read key', async () => {
        const rest = nettingRest(() => [entry(0, true)]);
        beginWith(rest.client);
        init();
        const o = fakeGateway.builds[0]!;
        await expect(o.netting(0)).rejects.toThrow();
        control.deliver({ type: 'keys', read: null, trading: KEY_A }); // only a trading key
        await expect(o.netting(0)).rejects.toThrow();
        expect(rest.calls).toEqual([]);
        expect(nettingLines()).toEqual([]);
      });

      it.each([
        ['the primary account on', [entry(0, true)], [{ exchangeIndex: null, enabled: true }], ON_LINE],
        ['the primary account off', [entry(0, false)], [{ exchangeIndex: null, enabled: false }], OFF_LINE],
        ['no entries (not listed)', [], [], ON_LINE],
        [
          'the primary account off and subaccount 1 on (a subaccount is not passed on, and does not count)',
          [entry(0, false), entry(1, true)],
          [{ exchangeIndex: null, enabled: false }],
          OFF_LINE,
        ],
        ['no entry for the primary account, only subaccount 1 off (not listed)', [entry(1, false)], [], ON_LINE],
        [
          'the primary account off and on (any primary entry on makes the line "on")',
          [entry(0, false), entry(0, true)],
          [{ exchangeIndex: null, enabled: false }, { exchangeIndex: null, enabled: true }],
          ON_LINE,
        ],
        [
          'the primary account on and off (the order kept)',
          [entry(0, true), entry(0, false)],
          [{ exchangeIndex: null, enabled: true }, { exchangeIndex: null, enabled: false }],
          ON_LINE,
        ],
        [
          'the primary account off on shard 0 and on on shard 1 (their shards passed on)',
          [entry(0, false, 0), entry(0, true, 1)],
          [{ exchangeIndex: 0, enabled: false }, { exchangeIndex: 1, enabled: true }],
          ON_LINE,
        ],
        [
          'the primary account off on both shards',
          [entry(0, false, 0), entry(0, false, 1)],
          [{ exchangeIndex: 0, enabled: false }, { exchangeIndex: 1, enabled: false }],
          OFF_LINE,
        ],
        [
          'the primary account off on shard 3 and subaccount 2 on, on shard 3',
          [entry(2, true, 3), entry(0, false, 3)],
          [{ exchangeIndex: 3, enabled: false }],
          OFF_LINE,
        ],
      ] as [string, Entry[], { exchangeIndex: number | null; enabled: boolean }[], string][])('answers for %s', async (_name, entries, expected, line) => {
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        expect(await fakeGateway.builds[0]!.netting(0)).toEqual(expected);
        expect(nettingLines()).toEqual([line]);
      });

      it("passes on only an entry's shard and whether it is on: nothing else of it", async () => {
        beginWith(nettingRest(() => [entry(0, true, 2)]).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const got = await fakeGateway.builds[0]!.netting(0);
        expect(got).toHaveLength(1);
        expect(Object.keys(got[0]!).sort()).toEqual(['enabled', 'exchangeIndex']);
      });

      it('passes on a failed read as a rejection, and says nothing', async () => {
        const client = { nettingConfigs: async () => { throw new Error('netting read failed for KXSECRET-1'); } };
        beginWith(client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await expect(fakeGateway.builds[0]!.netting(0)).rejects.toThrow();
        expect(nettingLines()).toEqual([]);
      });

      it('tells main on the first read, then again only when the value changes', async () => {
        let entries: Entry[] = [entry(0, true)];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        expect(nettingLines()).toEqual([]); // not before the first read
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]);
        await o.netting(0);
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]); // the same value: not told again
        entries = [entry(0, false)];
        expect(await o.netting(0)).toEqual([{ exchangeIndex: null, enabled: false }]);
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]);
        entries = []; // not listed counts as on: a change from off
        expect(await o.netting(0)).toEqual([]);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]);
      });

      it('tells main again only when the line changes, not when the entries do: [] then [primary off] then [primary off, primary on]', async () => {
        let entries: Entry[] = [];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]); // [] : on or not listed
        entries = [entry(0, false)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]); // [primary off]: off
        entries = [entry(0, false), entry(0, false, 1)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE]); // still off: not told again
        entries = [entry(0, false), entry(0, true, 1)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]); // [primary off, primary on]: on
        entries = [entry(0, true), entry(0, true, 1), entry(1, false)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE, OFF_LINE, ON_LINE]); // still on
      });

      it('begins with off when the first read is off, and says it once', async () => {
        beginWith(nettingRest(() => [entry(0, false)]).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        await o.netting(0);
        expect(nettingLines()).toEqual([OFF_LINE]);
      });

      it('does not count a subaccount-only change as a change of the line', async () => {
        let entries: Entry[] = [entry(0, true), entry(1, true)];
        beginWith(nettingRest(() => entries).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        entries = [entry(0, true), entry(1, false)];
        await o.netting(0);
        entries = [entry(1, false)];
        await o.netting(0);
        expect(nettingLines()).toEqual([ON_LINE]);
      });

      it('says nothing for a read that fails between two that agree, and then does not repeat the line', async () => {
        let fail = false;
        const client = {
          nettingConfigs: async () => {
            if (fail) throw new Error('down');
            return [entry(0, false)];
          },
        };
        beginWith(client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        const o = fakeGateway.builds[0]!;
        await o.netting(0);
        fail = true;
        await expect(o.netting(0)).rejects.toThrow();
        fail = false;
        await o.netting(0);
        expect(nettingLines()).toEqual([OFF_LINE]);
      });

      it('tells it as a fixed line, carrying nothing of the answer', async () => {
        beginWith(nettingRest(() => [{ subaccount: 0, enabled: false, exchangeIndex: 987654 }]).client);
        init();
        control.deliver({ type: 'keys', read: KEY_A, trading: null });
        await fakeGateway.builds[0]!.netting(0);
        expect(JSON.stringify([logs, control.posted])).not.toContain('987654');
        expect(JSON.stringify([logs, control.posted])).not.toContain(KEY_A.keyId);
      });
    });

    describe("the clock (Kalshi's offset)", () => {
      let realFetch: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        realFetch = vi.spyOn(globalThis, 'fetch');
      });
      afterEach(() => {
        realFetch.mockRestore();
      });

      it('is one object for the gateway and the REST client, which is given it in a real run', () => {
        begin();
        init();
        const given = fakeCatalog.restCalls[0]!;
        const clock = fakeGateway.builds[0]!.clock;
        expect(clock).toBeInstanceOf(ClockOffset);
        expect((given as { clock?: unknown }).clock).toBe(clock);
        expect(clock.offsetMs()).toBeUndefined(); // not measured before an answer
      });

      it("is fed by the order client's answers in a real run: an answer with a `date` header gives an offset", async () => {
        const answer = answerWithDate();
        realFetch.mockResolvedValue(answer);
        begin();
        init();
        const clock = fakeGateway.builds[0]!.clock;
        expect(clock.offsetMs()).toBeUndefined();
        expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(answer); // the answer is passed on as it is
        expect(realFetch).toHaveBeenCalledTimes(1);
        expect(clock.offsetMs()).toBeDefined();
        expect(Number.isFinite(clock.offsetMs())).toBe(true);
        expect(Math.abs(clock.offsetMs()!)).toBeLessThan(5_000); // the PC's own time was in the header, to within its second
        expect((fakeCatalog.restCalls[0] as { clock?: unknown }).clock).toBe(clock); // the REST client's clock is the same one
      });

      it('gives no offset from an answer with no `date` header, which is passed on all the same', async () => {
        const answer = new Response('{}');
        answer.headers.delete('date');
        realFetch.mockResolvedValue(answer);
        begin();
        init();
        expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(answer);
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBeUndefined();
      });

      it("is not fed by the order client in a simulated run, where the client's fetch is the simulated Kalshi's, and the REST client is given no clock", async () => {
        const simAnswer = { headers: { get: (name: string) => (name === 'date' ? new Date().toUTCString() : null) } };
        const sim = { environment: 'production', fetch: vi.fn(async () => simAnswer) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        const observe = vi.spyOn(ClockOffset.prototype, 'observe');
        try {
          begin();
          init({ synthetic: true });
          await until(() => fakeOrders.clients.length === 1 && fakeCatalog.restCalls.length === 1, 'the order client and the REST client');
          expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(simAnswer);
          expect(sim.fetch).toHaveBeenCalledTimes(1);
          expect(realFetch).not.toHaveBeenCalled();
          expect(observe).not.toHaveBeenCalled();
          expect('clock' in fakeCatalog.restCalls[0]!).toBe(false);
          expect(fakeGateway.builds).toEqual([]); // and no gateway in a simulated run
        } finally {
          observe.mockRestore();
        }
      });
    });

    // The order path's REST answers are recorded in the private raw file (step 10b, KaDesk's decision 48 point 6): the order client's fetch is wrapped outermost with
    // `recordingFetch`, the REST client is given `recordRest`, and both reach the live module, looked up at each line. A request header never reaches a line.
    describe("the order path's REST answers recorded (step 10b)", () => {
      let realFetch: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        realFetch = vi.spyOn(globalThis, 'fetch');
      });
      afterEach(() => {
        realFetch.mockRestore();
      });
      const signed = {
        'KALSHI-ACCESS-KEY': 'KEYID-SECRET-0001',
        'KALSHI-ACCESS-SIGNATURE': 'SIGNATURE-LIKE-SECRET==',
        'KALSHI-ACCESS-TIMESTAMP': '1763600000000',
        'Content-Type': 'application/json',
      };
      const BODY = '{"ticker":"KXTEST-1","side":"yes","count":1}';
      const POST = { method: 'POST', headers: signed, body: BODY, redirect: 'error' } as never;
      const line: RestLine = { atMs: 1_763_600_000_000, method: 'GET', path: '/trade-api/v2/portfolio/positions', status: 200, m: '{}', ms: 12 };

      it("gives the live module an order-client request's method, path, body and status, and the caller still gets the answer", async () => {
        realFetch.mockResolvedValue(new Response('{"order":{"order_id":"o-1"}}', { status: 201 }));
        begin();
        init();
        const answer = (await fakeOrders.clients[0]!.fetch(`${REAL_URL}/portfolio/orders`, POST)) as Response;
        expect(answer.status).toBe(201);
        expect(await answer.text()).toBe('{"order":{"order_id":"o-1"}}');
        expect(fakeLive.restLines).toHaveLength(1);
        expect(fakeLive.restLines[0]).toMatchObject({ method: 'POST', path: '/trade-api/v2/x/portfolio/orders', req: BODY, status: 201, m: '{"order":{"order_id":"o-1"}}' });
      });

      it('puts no request header value on a line, a signature-like stand-in included', async () => {
        realFetch.mockResolvedValue(new Response('{}', { status: 200 }));
        begin();
        init();
        await fakeOrders.clients[0]!.fetch(REAL_URL, POST);
        expect(fakeLive.restLines).toHaveLength(1);
        const said = JSON.stringify([fakeLive.restLines, logs, control.posted]);
        for (const value of Object.values(signed)) expect(said).not.toContain(value);
        expect(said).not.toContain('KALSHI-ACCESS');
      });

      it('records nothing in a simulated run, where the fetch is the simulated Kalshi\'s, and the caller still gets its answer', async () => {
        const simAnswer = new Response('{}', { status: 200 });
        const sim = { environment: 'production', fetch: vi.fn(async () => simAnswer) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeOrders.clients.length === 1, 'the order client');
        expect(await fakeOrders.clients[0]!.fetch(REAL_URL, GET)).toBe(simAnswer);
        expect(sim.fetch).toHaveBeenCalledTimes(1);
        expect(realFetch).not.toHaveBeenCalled();
        expect(fakeLive.restLines).toEqual([]);
      });

      it('drops a line when the live module does not exist, without a throw, and the caller still gets the answer', async () => {
        realFetch.mockResolvedValue(new Response('{}', { status: 200 }));
        fakeLive.failStart = true; // the live module could not start: `live` stays undefined
        begin();
        init();
        expect(fakeOrders.clients).toHaveLength(1);
        const answer = (await fakeOrders.clients[0]!.fetch(REAL_URL, GET)) as Response;
        expect(answer.status).toBe(200);
        expect(fakeLive.restLines).toEqual([]);
      });

      it('gives the REST client `recordRest`, which reaches the live module', () => {
        begin();
        init();
        const given = fakeCatalog.restCalls[0] as { recordRest?: (l: RestLine) => void };
        expect(typeof given.recordRest).toBe('function');
        given.recordRest!(line);
        expect(fakeLive.restLines).toEqual([line]);
      });

      it('gives the REST client `recordRest` in a simulated run too', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => new Response('{}')) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeCatalog.restCalls.length === 1, 'the REST client');
        const given = fakeCatalog.restCalls[0] as { recordRest?: (l: RestLine) => void };
        expect(typeof given.recordRest).toBe('function');
        given.recordRest!(line);
        expect(fakeLive.restLines).toEqual([line]);
      });

      it("drops the REST client's line, without a throw, when the live module does not exist", () => {
        fakeLive.failStart = true;
        begin();
        init();
        const given = fakeCatalog.restCalls[0] as { recordRest?: (l: RestLine) => void };
        expect(() => given.recordRest!(line)).not.toThrow();
        expect(fakeLive.restLines).toEqual([]);
      });
    });

    // The window's subscription messages are recorded as `page` lines in the private raw file (KaDesk's decision 66 point 1): each data channel is given `onPageSubscription`, which gives the
    // live module the JSON text of the message the channel took in. Nothing in a simulated run.
    describe("the window's subscription messages recorded (KaDesk's decision 66)", () => {
      const LIVE = { type: 'live-subscribe', id: 1, ticker: 'KXTEST', periodMinutes: 60, book: false };

      it('gives the live module the text of each subscription message, in order, and none of the other messages', async () => {
        begin();
        init();
        const port = attach();
        port.send(LIVE);
        port.send({ type: 'account-subscribe', id: 2 });
        port.send({ type: 'status-subscribe', id: 3 });
        port.send({ type: 'search', id: 4, text: 'KX', limit: 5 });
        port.send({ type: 'live-unsubscribe', id: 1 });
        expect(fakeLive.pageLines.map((l) => JSON.parse(l))).toEqual([LIVE, { type: 'account-subscribe', id: 2 }, { type: 'live-unsubscribe', id: 1 }]);
      });

      it('records the message a channel took in, and not a message it refused', async () => {
        begin();
        init();
        const port = attach();
        port.send({ type: 'live-subscribe', id: 5, ticker: 'KXTEST', periodMinutes: 60 }); // no `book`: refused by the protocol
        port.send({ type: 'no-such-type', id: 6 });
        port.send('not an object');
        port.send({ type: 'account-subscribe', id: 7 });
        expect(fakeLive.pageLines.map((l) => JSON.parse(l))).toEqual([{ type: 'account-subscribe', id: 7 }]);
      });

      it("records through the live module of a page that reloaded: a new port's channel too", async () => {
        begin();
        init();
        const first = attach();
        first.send({ type: 'account-subscribe', id: 1 });
        const second = attach();
        second.send({ type: 'account-subscribe', id: 2 });
        expect(fakeLive.pageLines.map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([1, 2]);
      });

      it('records nothing in a simulated run, and the page still gets its answer', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => new Response('{}')) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        const port = attach();
        port.send({ type: 'account-subscribe', id: 1 });
        expect((await port.reply(1)).type).toBe('error');
        expect(fakeLive.pageLines).toEqual([]);
      });

      it('records nothing when the live module does not exist, without a throw, and the page still gets its answer', async () => {
        fakeLive.failStart = true;
        begin();
        init();
        const port = attach();
        port.send(LIVE);
        expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'live data is not available' });
        expect(fakeLive.pageLines).toEqual([]);
      });

      it("never lets the live module's failure reach the channel: the message is still handled, and the failure's text is not logged", () => {
        fakeLive.throwOnPage = true;
        begin();
        init();
        const port = attach();
        expect(() => port.send(LIVE)).not.toThrow();
        expect(fakeLive.hubSubscribes).toEqual([1]); // handled as before
        expect(JSON.stringify([logs, control.posted])).not.toContain('SECRET');
      });
    });

    // Main and the feeds sign with Kalshi's time too (step 9c-i, second part; KaDesk's decision 40 point 2). The PC's clock is held (Date only), so each
    // answer's sample is exact: the offset is Kalshi's `Date` header + 500 ms, less the PC's time at the middle of the request.
    describe("the clock told to main, and the time requests are signed with (step 9c-i, second part)", () => {
      const T0 = Date.UTC(2026, 10, 19, 12, 0, 0, 0);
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
      const offsetsTold = (): unknown[] => control.posted.filter((m) => m.type === 'clock-offset').map((m) => (m as { offsetMs: number }).offsetMs);
      const orderFetch = (): ((url: string, init: never) => Promise<unknown>) => fakeOrders.clients[0]!.fetch as never;
      /** One answer through the order client's measured fetch: the PC's time was `pcMs` when it was sent and `pcMs + tookMs` when it came back, and the answer's `Date` header names `kalshiMs`. */
      const answer = async (kalshiMs: number, pcMs: number, tookMs = 0): Promise<void> => {
        vi.setSystemTime(pcMs);
        realFetch.mockImplementationOnce(async () => {
          vi.setSystemTime(pcMs + tookMs);
          return new Response('{}', { headers: { date: new Date(kalshiMs).toUTCString() } });
        });
        await orderFetch()(REAL_URL, GET);
      };

      it('says nothing before an answer has been counted', () => {
        begin();
        init();
        expect(offsetsTold()).toEqual([]);
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBeUndefined();
      });

      it("tells main the offset once, on the first answer with a `date` header: Kalshi's time less the PC's", async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0); // Kalshi 3 s ahead: the header's second, taken at its middle, less the PC's time
        expect(offsetsTold()).toEqual([3_500]);
        expect(control.posted.filter((m) => m.type === 'clock-offset')).toEqual([{ type: 'clock-offset', offsetMs: 3_500 }]);
      });

      it('tells main the offset rounded to a whole millisecond', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0, 1); // the request's middle is T0 + 0.5 ms: the sample is 3499.5
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_499.5);
        expect(offsetsTold()).toEqual([3_500]);
      });

      it('tells main a negative offset too (the PC is ahead)', async () => {
        begin();
        init();
        await answer(T0 - 2_000, T0);
        expect(offsetsTold()).toEqual([-1_500]);
      });

      it('is told by an answer of the REST client\'s own fetch the same way: both feed the one clock', async () => {
        begin();
        init();
        const clock = fakeGateway.builds[0]!.clock as ClockOffset; // the gateway's view of it is narrower; it is the core's one ClockOffset
        expect((fakeCatalog.restCalls[0] as { clock?: unknown }).clock).toBe(clock); // the REST client measures into the same clock the core tells main from
        clock.observe(new Date(T0 + 1_000).toUTCString(), T0, T0); // what the REST client's measured fetch does with an answer
        expect(offsetsTold()).toEqual([1_500]);
      });

      it('says nothing for an answer with no `date` header', async () => {
        begin();
        init();
        realFetch.mockResolvedValueOnce(new Response('{}'));
        await orderFetch()(REAL_URL, GET);
        expect(offsetsTold()).toEqual([]);
      });

      it('does not tell the same offset again from further answers that agree', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0);
        await answer(T0 + 3_000, T0);
        await answer(T0 + 3_000, T0);
        expect(offsetsTold()).toEqual([3_500]);
      });

      it('tells it again only when it has moved by 250 ms or more from the last one told', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0); // 3500: told
        expect(offsetsTold()).toEqual([3_500]);
        await answer(T0 + 3_000, T0 + 100); // 3400: samples 3500 3400, median 3450
        await answer(T0 + 3_000, T0 + 300); // 3200: median 3400
        await answer(T0 + 3_000, T0 + 600); // 2900: median 3300 (200 from the figure told)
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_300);
        expect(offsetsTold()).toEqual([3_500]); // not 250 yet
        await answer(T0 + 3_000, T0 + 900); // 2600: median 3200 (300 from the figure told)
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_200);
        expect(offsetsTold()).toEqual([3_500, 3_200]);
        await answer(T0 + 3_000, T0 + 900); // 2600 again: median 3050, 150 from the 3200 told
        expect(offsetsTold()).toEqual([3_500, 3_200]);
      });

      it('tells it when it has moved by exactly 250 ms', async () => {
        begin();
        init();
        await answer(T0 + 3_000, T0); // 3500
        await answer(T0 + 3_000, T0 + 500); // 3000: median of 3500 and 3000 is 3250, exactly 250 from 3500
        expect(offsetsTold()).toEqual([3_500, 3_250]);
      });

      it("takes the received time when the headers come, before the body is read: the recording is outside `measuring` for the order client", async () => {
        begin();
        init();
        let release!: () => void;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            release = () => {
              c.enqueue(new TextEncoder().encode('{"late":true}'));
              c.close();
            };
          },
        });
        realFetch.mockResolvedValueOnce(new Response(body, { headers: { date: new Date(T0 + 3_000).toUTCString() } })); // the headers come at T0, the PC's time when it was sent
        const pending = orderFetch()(REAL_URL, GET);
        await new Promise((r) => setImmediate(r)); // the answer's headers are in; its body is not
        expect(offsetsTold()).toEqual([3_500]); // counted now, not after the body (a recording inside `measuring` would hold the answer back until it is read)
        expect(fakeLive.restLines).toEqual([]); // nothing recorded before the text is read
        vi.setSystemTime(T0 + 1_500); // the body takes 1.5 s
        release();
        const got = (await pending) as Response;
        expect(offsetsTold()).toEqual([3_500]); // not moved by the late body (received at T0 + 1500 would give 2750)
        expect(fakeGateway.builds[0]!.clock.offsetMs()).toBe(3_500);
        expect(await got.text()).toBe('{"late":true}');
        expect(fakeLive.restLines).toHaveLength(1);
        expect(fakeLive.restLines[0]).toMatchObject({ method: 'GET', status: 200, m: '{"late":true}', ms: 1_500 });
      });

      it('measures from the order client in a real run, and not at all in a simulated run', async () => {
        const simAnswer = { headers: { get: (name: string) => (name === 'date' ? new Date(T0 + 9_000).toUTCString() : null) } };
        const sim = { environment: 'production', fetch: vi.fn(async () => simAnswer) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeOrders.clients.length === 1, 'the order client');
        expect(await orderFetch()(REAL_URL, GET)).toBe(simAnswer);
        expect(offsetsTold()).toEqual([]);
      });

      it("gives the order client a `now` that is Kalshi's time once an answer is counted, and the PC's before it (real run)", async () => {
        begin();
        init();
        const given = fakeOrders.clients[0]! as { now?: () => number };
        expect(typeof given.now).toBe('function');
        vi.setSystemTime(T0 + 10_000);
        expect(given.now!()).toBe(T0 + 10_000); // no sample yet: the PC's time
        await answer(T0 + 3_000, T0); // offset 3500
        vi.setSystemTime(T0 + 20_000);
        expect(given.now!()).toBe(T0 + 20_000 + 3_500); // Kalshi's time now: it follows the PC's clock, with the offset
        vi.setSystemTime(T0 + 20_250);
        expect(given.now!()).toBe(T0 + 20_250 + 3_500);
      });

      it("gives the order client's `now` the same clock the offset is told from: it follows a move of the offset", async () => {
        begin();
        init();
        const given = fakeOrders.clients[0]! as { now?: () => number };
        await answer(T0 + 3_000, T0); // 3500
        await answer(T0 + 6_000, T0); // 6500: samples 3500 6500, median 5000
        vi.setSystemTime(T0 + 100);
        expect(given.now!()).toBe(T0 + 100 + 5_000);
      });

      it('gives the order client no `now` at all in a simulated run (the default applies)', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => ({})) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        await until(() => fakeOrders.clients.length === 1, 'the order client');
        expect('now' in fakeOrders.clients[0]!).toBe(false);
      });

      it('gives the order client a `now` in a production run too', () => {
        begin();
        init({ environment: 'production' });
        expect(typeof (fakeOrders.clients[0]! as { now?: () => number }).now).toBe('function');
      });

      it("gives `startLive` a `signNow` that follows the clock: the PC's time before an answer is counted, Kalshi's after", async () => {
        begin();
        init();
        const signNow = fakeLive.started[0]!.signNow;
        expect(typeof signNow).toBe('function');
        vi.setSystemTime(T0 + 5_000);
        expect(signNow!()).toBe(T0 + 5_000);
        await answer(T0 + 3_000, T0); // 3500
        vi.setSystemTime(T0 + 30_000);
        expect(signNow!()).toBe(T0 + 30_000 + 3_500);
        expect(signNow!()).toBe(fakeOrders.clients[0]!.now!());
      });

      it('gives `startLive` none of its test seams (the replay tests set them through `deps.startLive` only: step 10c-i)', () => {
        begin();
        init();
        const options = fakeLive.started[0]! as Record<string, unknown>;
        for (const seam of ['socketFactory', 'privateFeed', 'feedSide']) expect(seam in options, seam).toBe(false);
      });

      it('gives `startLive` a `signNow` in a simulated run too, which stays at the PC\'s time', async () => {
        const sim = { environment: 'production', fetch: vi.fn(async () => ({ headers: { get: () => new Date(T0 + 9_000).toUTCString() } })) } as unknown as SyntheticKalshi;
        fakeLive.simulatedRestImpl = async () => sim;
        begin();
        init({ synthetic: true });
        const signNow = fakeLive.started[0]!.signNow;
        expect(typeof signNow).toBe('function');
        vi.setSystemTime(T0 + 7_000);
        expect(signNow!()).toBe(T0 + 7_000);
      });
    });
  });

  // The pause marker (step 9c-iii, KaDesk's decision 43 point 5): the watch built with the REST client reads Kalshi's status at the background priority every 60 s and
  // tells main `pause-status`; each read the gateway makes is handed to it too; the shutdown stops it first. `pause-watch.test.ts` checks the watch itself.
  describe('the pause marker (step 9c-iii)', () => {
    type Answer = { exchangeActive: boolean; tradingActive: boolean } | 'fail';
    /** A REST client whose exchange status answers `answer` (read at each call) and which records the priority of each read. */
    const pauseRest = (answer: () => Answer) => {
      const priorities: unknown[] = [];
      const client = {
        exchangeStatus: async (priority: unknown) => {
          priorities.push(priority);
          const a = answer();
          if (a === 'fail') throw new Error('status read failed for KXSECRET-1');
          return a;
        },
      };
      return { client, priorities };
    };
    const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
    const tells = (): string[] => control.posted.flatMap((m) => (m.type === 'pause-status' ? [m.status] : []));
    const NONE: Answer = { exchangeActive: true, tradingActive: true };
    const TRADING: Answer = { exchangeActive: true, tradingActive: false };
    const EXCHANGE: Answer = { exchangeActive: false, tradingActive: true };
    /** A REST client whose background read (the watch's own) is held until `pending[i]` is called; interactive reads (the gateway's) answer `answer` at once. */
    const gatedRest = () => {
      const pending: ((a: Answer) => void)[] = [];
      const state = {
        answer: NONE as Answer,
        pending,
        client: {
          exchangeStatus: (priority: unknown): Promise<unknown> => {
            if (priority === Priority.Background) {
              return new Promise((resolve, reject) => {
                pending.push((a) => (a === 'fail' ? reject(new Error('status read failed for KXSECRET-1')) : resolve(a)));
              });
            }
            const a = state.answer;
            return a === 'fail' ? Promise.reject(new Error('status read failed for KXSECRET-1')) : Promise.resolve(a);
          },
        },
      };
      return state;
    };

    it.each([
      ['none', NONE],
      ['trading', TRADING],
      ['exchange', EXCHANGE],
      ['unknown', 'fail' as Answer],
    ] as [string, Answer][])("tells main `%s` from the watch's first read, which uses the background priority", async (expected, answer) => {
      const rest = pauseRest(() => answer);
      beginWith(rest.client);
      expect(tells()).toEqual([]); // nothing before init
      init();
      await until(() => tells().length > 0, 'the first pause-status');
      expect(tells()).toEqual([expected]);
      expect(rest.priorities).toEqual([Priority.Background]);
    });

    it('reads again every 60 seconds, and tells main only when the pause changes', async () => {
      vi.useFakeTimers();
      let answer: Answer = NONE;
      const rest = pauseRest(() => answer);
      beginWith(rest.client);
      init();
      await vi.advanceTimersByTimeAsync(0);
      expect(tells()).toEqual(['none']);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(rest.priorities).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(rest.priorities).toEqual([Priority.Background, Priority.Background]);
      expect(tells()).toEqual(['none']); // unchanged: not told again
      answer = EXCHANGE;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(rest.priorities).toHaveLength(3);
      expect(tells()).toEqual(['none', 'exchange']);
    });

    describe("the gateway's `exchangeStatus` option", () => {
      it('hands its read to the watch: a status that differs from the last is told to main at once', async () => {
        let answer: Answer = NONE;
        const rest = pauseRest(() => answer);
        beginWith(rest.client);
        init();
        await until(() => tells().length > 0, 'the first pause-status');
        const o = fakeGateway.builds[0]!;
        expect(await o.exchangeStatus()).toEqual(NONE);
        expect(tells()).toEqual(['none']); // the same as the last: not told again
        answer = TRADING;
        expect(await o.exchangeStatus()).toEqual(TRADING);
        expect(tells()).toEqual(['none', 'trading']); // told before the call's answer reached the caller's next step
        expect(rest.priorities).toEqual([Priority.Background, Priority.Orders, Priority.Orders]);
      });

      it('tells `unknown` when its read rejects and nothing is known yet, and still rejects with the same error', async () => {
        const gate = gatedRest();
        beginWith(gate.client);
        init();
        await until(() => gate.pending.length === 1, "the watch's own read, held");
        const o = fakeGateway.builds[0]!;
        expect(tells()).toEqual([]); // nothing known yet
        gate.answer = 'fail';
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        expect(tells()).toEqual(['unknown']);
      });

      it('keeps a known pause through failed reads, and tells `unknown` at the third in a row; the read rejects each time', async () => {
        let answer: Answer = TRADING;
        const rest = pauseRest(() => answer);
        beginWith(rest.client);
        init();
        await until(() => tells().length > 0, 'the first pause-status');
        const o = fakeGateway.builds[0]!;
        answer = 'fail';
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        expect(tells()).toEqual(['trading']); // two failed reads: the pause still shows
        await expect(o.exchangeStatus()).rejects.toThrow('status read failed for KXSECRET-1');
        expect(tells()).toEqual(['trading', 'unknown']);
      });

      it('returns the status object exactly as the REST client gave it, and rejects with the very same error, whatever the marker does', async () => {
        const status = { exchangeActive: true, tradingActive: true };
        const error = new Error('status read failed for KXSECRET-1');
        let next: 'ok' | 'fail' = 'ok';
        const client = { exchangeStatus: async () => (next === 'ok' ? status : Promise.reject(error)) };
        beginWith(client);
        init();
        await until(() => tells().length > 0, 'the first pause-status');
        const o = fakeGateway.builds[0]!;
        expect(await o.exchangeStatus()).toBe(status);
        next = 'fail';
        await expect(o.exchangeStatus()).rejects.toBe(error);
      });

      it("ignores the watch's own read when it answers after a newer gateway read: main keeps the gateway's status", async () => {
        const gate = gatedRest();
        beginWith(gate.client);
        init();
        await until(() => gate.pending.length === 1, "the watch's own read, held"); // it began first
        const o = fakeGateway.builds[0]!;
        gate.answer = TRADING;
        expect(await o.exchangeStatus()).toEqual(TRADING); // the gateway's read began later and answers first
        expect(tells()).toEqual(['trading']);
        gate.pending[0]!(NONE); // the watch's older read answers last, with a different status
        await new Promise((r) => setTimeout(r, 20));
        expect(tells()).toEqual(['trading']);
      });
    });

    it('stops the watch at the shutdown: no read after it', async () => {
      vi.useFakeTimers();
      const rest = pauseRest(() => NONE);
      beginWith(rest.client);
      init();
      await vi.advanceTimersByTimeAsync(0);
      expect(rest.priorities).toHaveLength(1);
      control.deliver({ type: 'shutdown' });
      await vi.advanceTimersByTimeAsync(10);
      expect(control.count('shutdown-complete')).toBe(1);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(rest.priorities).toHaveLength(1);
    });

    it('does not tell main of a gateway read that comes after the shutdown', async () => {
      const rest = pauseRest(() => NONE);
      beginWith(rest.client);
      init();
      await until(() => tells().length > 0, 'the first pause-status');
      const o = fakeGateway.builds[0]!;
      control.deliver({ type: 'shutdown' });
      await until(() => control.count('shutdown-complete') === 1, 'the shutdown');
      const before = tells().length;
      await o.exchangeStatus().catch(() => undefined);
      expect(tells()).toHaveLength(before);
    });

    it('builds no watch, and tells nothing, when the REST client could not be built', async () => {
      vi.useFakeTimers();
      begin({
        createKalshiRest: () => {
          throw new Error('no client for KXSECRET-1');
        },
      });
      init();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(logs).toContain('the Kalshi REST client could not be set up: the catalog does not start');
      expect(tells()).toEqual([]);
    });
  });

  // The never-flip guard (step 9d-iii, KaDesk's decision 45 point 7): built right after the gateway, fed by the private feed's events, stopped with the gateway.
  describe('the never-flip guard (step 9d-iii)', () => {
    const NOW = 1_700_000_000_000;
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const fill = (ticker: string, tsMs = NOW) => ({ kind: 'fill', fill: { ticker, tsMs }, raw: '{}' });
    const orderUpdate = (ticker: string, fillCount: unknown) => ({ kind: 'order', order: { orderId: 'K-1', ticker, status: 'resting', fillCount } });
    beforeEach(() => {
      fakeFlip.onStop = () => void order.push('flip stop');
    });

    it('is built once, right after the gateway, and a second init does not build another', () => {
      begin();
      expect(fakeFlip.builds).toEqual([]); // not before init
      init();
      expect(fakeFlip.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build']);
      init();
      expect(fakeFlip.builds).toHaveLength(1);
    });

    it("is given the order client, the ledger, the gateway's portfolio reads and cancel, and the readiness of the order check", async () => {
      begin();
      init();
      const o = fakeFlip.builds[0]!;
      expect(o.orders).toBe(ORDER_CLIENT);
      expect(o.ledger).toBe(ledgerStub);
      expect(o.portfolio).toBe(fakeGateway.builds[0]!.portfolio); // the same reads, signed with the read key at each call
      const cancel = vi.fn(async () => ({ kind: 'canceled' }) as never);
      fakeGateway.gateways[0]!.cancel = cancel;
      expect(await o.cancel('order-key-7')).toEqual({ kind: 'canceled' });
      expect(cancel).toHaveBeenCalledWith('order-key-7');
      expect(o.ordersChecked()).toBe(false);
      reconcilerReady = true;
      expect(o.ordersChecked()).toBe(true);
    });

    it("gives it the gateway's fill floor, read at each call: 0 before any fill, then the same as the gateway's", () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      try {
        begin();
        init();
        const o = fakeFlip.builds[0]!;
        expect(fakeGateway.builds[0]!.lastFillMs()).toBeUndefined();
        expect(o.lastFillMs()).toBe(0);
        emitAll(fill('KXTEST-1', NOW - 2_000));
        expect(o.lastFillMs()).toBe(NOW - 2_000);
        expect(o.lastFillMs()).toBe(fakeGateway.builds[0]!.lastFillMs());
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(o.lastFillMs()).toBe(NOW + FEED_GAP_FLOOR_MS);
      } finally {
        clock.mockRestore();
      }
    });

    it('gives it a `stopping` that follows the stopping state: set from a kill to its kill-over', () => {
      begin();
      init();
      const o = fakeFlip.builds[0]!;
      expect(o.stopping()).toBe(false);
      kill(1);
      expect(o.stopping()).toBe(true);
      killOver(1);
      expect(o.stopping()).toBe(false);
    });

    it('sends its lines to main as diagnostics', () => {
      begin();
      init();
      fakeFlip.builds[0]!.log("never-flip: 1 of improvedbroccoli's orders cancelled after a fill, so no position can flip");
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: "never-flip: 1 of improvedbroccoli's orders cancelled after a fill, so no position can flip" });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeGateway.builds).toEqual([]);
      expect(fakeFlip.builds).toEqual([]);
      emitAll(fill('KXTEST-1'));
      expect(fakeFlip.afterFills).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeFlip.builds).toEqual([]);
      expect(fakeGateway.builds).toEqual([]);
    });

    it('says one fixed line, never the error, when the builder throws, and the gateway still stands and looks up its orders', () => {
      fakeFlip.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1);
      expect(diagnostics().filter((d) => d === 'gateway: the never-flip guard could not be started')).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      emitAll(fill('KXTEST-1')); // nobody to feed
      expect(fakeFlip.afterFills).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    });

    describe('what the private feed feeds it', () => {
      it("a fill calls `afterFill` with the fill's ticker", () => {
        begin();
        init();
        emitAll(fill('KXTEST-26NOV17-T1'));
        expect(fakeFlip.afterFills).toEqual(['KXTEST-26NOV17-T1']);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('an order update with a fill count above 0 calls `afterFill` with its ticker', () => {
        begin();
        init();
        emitAll(orderUpdate('KXTEST-26NOV17-T2', 1));
        emitAll(orderUpdate('KXTEST-26NOV17-T3', 25));
        expect(fakeFlip.afterFills).toEqual(['KXTEST-26NOV17-T2', 'KXTEST-26NOV17-T3']);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('an order update with no fills calls nothing', () => {
        begin();
        init();
        emitAll(orderUpdate('KXTEST-26NOV17-T2', 0));
        emitAll({ kind: 'order', order: { orderId: 'K-1', ticker: 'KXTEST-26NOV17-T2', status: 'resting' } });
        expect(fakeFlip.afterFills).toEqual([]);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it.each(['fill', 'user_orders'] as const)('a stream start on the %s channel calls `recheckAll`', (channel) => {
        begin();
        init();
        emitAll({ kind: 'stream-start', channel });
        expect(fakeFlip.rechecks).toBe(1);
        expect(fakeFlip.afterFills).toEqual([]);
      });

      it.each(['fill', 'user_orders', undefined] as const)('a missed message on the %s channel calls `recheckAll`', (channel) => {
        begin();
        init();
        emitAll({ kind: 'missed', channel, why: 'unreadable' });
        expect(fakeFlip.rechecks).toBe(1);
        expect(fakeFlip.afterFills).toEqual([]);
      });

      it('a stream start or a missed message on the group channel, a change of state and a group update call nothing', () => {
        begin();
        init();
        emitAll({ kind: 'stream-start', channel: 'order_group_updates' });
        emitAll({ kind: 'missed', channel: 'order_group_updates', why: 'gap' });
        emitAll({ kind: 'state', state: 'live' });
        emitAll({ kind: 'group', update: { eventType: 'triggered', orderGroupId: 'G'.repeat(8), tsMs: NOW } });
        expect(fakeFlip.afterFills).toEqual([]);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('hears nothing, and throws nothing, while no guard exists', () => {
        begin({ startLedger: undefined });
        init(); // no gateway, so no guard: nothing is heard, and nothing throws
        emitAll(fill('KXTEST-1'));
        expect(fakeFlip.afterFills).toEqual([]);
        expect(exit).not.toHaveBeenCalled();
      });

      it('feeds it only after the fill floor is raised: what it reads of the floor when it hears an event already holds that event', () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
        try {
          const seen: [string, number][] = [];
          const orig = fakeFlip.create;
          fakeFlip.create = (o) => {
            const g = orig(o);
            return {
              ...g,
              afterFill: (ticker) => {
                seen.push([ticker, o.lastFillMs()]);
                g.afterFill(ticker);
              },
              recheckAll: () => {
                seen.push(['recheck', o.lastFillMs()]);
                g.recheckAll();
              },
            };
          };
          begin();
          init();
          emitAll(fill('KXTEST-1', NOW - 2_000));
          emitAll({ kind: 'order', order: { orderId: 'K-1', ticker: 'KXTEST-2', status: 'resting', fillCount: 1, lastUpdatedTsMs: NOW - 1_000 } });
          emitAll({ kind: 'stream-start', channel: 'fill' });
          expect(seen).toEqual([
            ['KXTEST-1', NOW - 2_000],
            ['KXTEST-2', NOW - 1_000],
            ['recheck', NOW + FEED_GAP_FLOOR_MS],
          ]);
        } finally {
          clock.mockRestore();
        }
      });

      it('survives a guard that throws: the fill floor is still raised and the core goes on', () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
        try {
          fakeFlip.throwOnCall = true;
          begin();
          init();
          emitAll(fill('KXTEST-1', NOW - 3_000));
          emitAll(orderUpdate('KXTEST-2', 1));
          emitAll({ kind: 'stream-start', channel: 'fill' });
          emitAll({ kind: 'missed', channel: undefined, why: 'unreadable' });
          expect(fakeFlip.afterFills).toEqual(['KXTEST-1', 'KXTEST-2']); // each was tried
          expect(fakeFlip.rechecks).toBe(2);
          expect(fakeGateway.builds[0]!.lastFillMs()).toBe(NOW + FEED_GAP_FLOOR_MS);
          expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
          expect(exit).not.toHaveBeenCalled();
        } finally {
          clock.mockRestore();
        }
      });

      it('survives a fill that has no ticker', () => {
        begin();
        init();
        emitAll({ kind: 'fill', fill: { tsMs: NOW }, raw: '{}' });
        expect(exit).not.toHaveBeenCalled();
      });

      it("does not disturb the ledger's or the gateway's own listening: the listener count is unchanged", () => {
        begin();
        init();
        expect(fakeLive.privateListeners).toHaveLength(3); // the ledger's, the keeper's, the gateway's fill-time listener (the guard has none of its own)
      });
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, ahead of the gateway, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeFlip.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeFlip.stops).toBe(1);
        expect(order.slice(0, 4)).toEqual(['reconciler start', 'gateway build', 'flip stop', 'gateway stop']);
      });

      it('hears nothing once stopped', async () => {
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        emitAll(fill('KXTEST-1'));
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(fakeFlip.afterFills).toEqual([]);
        expect(fakeFlip.rechecks).toBe(0);
      });

      it('goes on stopping the rest when the guard cannot stop, saying it without the error', async () => {
        fakeFlip.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the never-flip guard could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });
  });

  // The one-action Close (step 9e-iii, KaDesk's decision 46 point 6): built right after the never-flip guard, from the same pieces, stopped ahead of the guard and the gateway.
  describe('the one-action Close (step 9e-iii)', () => {
    const NOW = 1_700_000_000_000;
    const FAILED = 'gateway: the one-action Close could not be started';
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    /** An order of Kalshi's as the order client lists it (only what the paging reads). */
    const listed = (orderId: string, clientOrderId = `c-${orderId}`) => ({ orderId, clientOrderId, ticker: 'KXTEST-26NOV17-T1' }) as never;
    type Read = { kind: 'ok'; orders: unknown[]; cursor: string; skipped: number } | { kind: 'failed'; code: string };
    const page = (orders: unknown[], cursor = '', skipped = 0): Read => ({ kind: 'ok', orders, cursor, skipped });
    /** An order client whose `getOrders` answers the given pages in turn (a function answers each call), recording each query. */
    const listing = (answers: (Read | Error)[] | ((q: Record<string, unknown>, call: number) => Read)) => {
      const queries: Record<string, unknown>[] = [];
      const getOrders = vi.fn(async (q: Record<string, unknown>) => {
        queries.push(q);
        if (typeof answers === 'function') return answers(q, queries.length - 1);
        const next = answers[queries.length - 1] ?? page([]);
        if (next instanceof Error) throw next;
        return next;
      });
      return { client: { getOrders }, queries };
    };
    const beginListing = (client: unknown): void =>
      begin({
        createOrderClient: (o) => {
          fakeOrders.clients.push(o);
          return client as never;
        },
      });
    const built = () => fakeOneClose.builds[0]!;

    beforeEach(() => {
      fakeOneClose.onStop = () => void order.push('close stop');
      fakeFlip.onStop = () => void order.push('flip stop');
    });

    it('is built once, right after the never-flip guard, and a second init does not build another', () => {
      const flip = fakeFlip.create;
      fakeFlip.create = (o) => {
        order.push('flip build');
        return flip(o);
      };
      const close = fakeOneClose.create;
      fakeOneClose.create = (o) => {
        order.push('close build');
        return close(o);
      };
      begin();
      expect(fakeOneClose.builds).toEqual([]); // not before init
      init();
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'flip build', 'close build']);
      init();
      expect(fakeOneClose.builds).toHaveLength(1);
    });

    it('is given the gateway, the store and the portfolio reads the gateway and the guard use', () => {
      begin();
      init();
      expect(built().gateway).toBe(fakeGateway.gateways[0]); // the order gateway itself
      expect(built().ledger).toBe(ledgerStub);
      expect(built().positions).toBe(fakeGateway.builds[0]!.portfolio.positions);
      expect(built().userDataTimestamp).toBe(fakeGateway.builds[0]!.portfolio.userDataTimestamp);
    });

    it("gives it the market read through the REST client at the order path's priority, a fresh read at each call", async () => {
      const market = vi.fn(async (ticker: string) => ({ ticker }));
      begin({ createKalshiRest: () => ({ client: { market } as never, limiter: REST_LIMITER as never }) });
      init();
      expect(await built().market('KXTEST-1')).toEqual({ ticker: 'KXTEST-1' });
      expect(await built().market('KXTEST-2')).toEqual({ ticker: 'KXTEST-2' });
      expect(market.mock.calls).toEqual([
        ['KXTEST-1', Priority.Orders],
        ['KXTEST-2', Priority.Orders],
      ]);
    });

    it("gives it the gateway's fill floor, read at each call: undefined before any fill, then the same as the gateway's", () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      try {
        begin();
        init();
        expect(built().lastFillMs()).toBeUndefined();
        expect(fakeGateway.builds[0]!.lastFillMs()).toBeUndefined();
        emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-1', tsMs: NOW - 2_000 }, raw: '{}' });
        expect(built().lastFillMs()).toBe(NOW - 2_000);
        expect(built().lastFillMs()).toBe(fakeGateway.builds[0]!.lastFillMs());
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(built().lastFillMs()).toBe(NOW + FEED_GAP_FLOOR_MS);
      } finally {
        clock.mockRestore();
      }
    });

    it("gives it the live book and its watch, read at each call, with the ticker asked", () => {
      const BOOK: BookForOrders = { feedLive: true, silentMs: 50, reliable: true, bestBid: 4_000, bestAsk: 4_200 };
      begin();
      init();
      expect(built().book('KXTEST-1')).toBeUndefined(); // not watched
      fakeLive.books['KXTEST-1'] = BOOK;
      expect(built().book('KXTEST-1')).toBe(BOOK);
      expect(built().book('KXTEST-2')).toBeUndefined();
      const release = built().watchBook('KXTEST-1');
      expect(fakeLive.watched).toEqual(['KXTEST-1']);
      expect(fakeLive.releases).toBe(0);
      release();
      expect(fakeLive.releases).toBe(1);
    });

    it('gives it no book and a watch that does nothing when the live module could not be started', () => {
      fakeLive.failStart = true;
      fakeLive.books['KXTEST-1'] = { feedLive: true, silentMs: 1, reliable: true, bestBid: 1, bestAsk: 2 }; // never asked: there is no module
      begin();
      init();
      expect(built().book('KXTEST-1')).toBeUndefined();
      expect(() => built().watchBook('KXTEST-1')()).not.toThrow();
      expect(fakeLive.watched).toEqual([]);
    });

    it("sends its lines to main as they are", () => {
      begin();
      init();
      built().log('close: the close filled the whole position');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'close: the close filled the whole position' });
    });

    describe("Kalshi's resting orders for one market (`restingOrders`)", () => {
      const TICKER = 'KXTEST-26NOV17-T1';

      it('names the subaccount it is given in every page it reads, not a fixed 0', async () => {
        const l = listing([page([listed('A')], 'next-1'), page([listed('B')], '')]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(TICKER, 7))?.map((o) => o.orderId)).toEqual(['A', 'B']);
        expect(l.queries).toEqual([
          { ticker: TICKER, status: 'resting', subaccount: 7, limit: 1000 },
          { ticker: TICKER, status: 'resting', subaccount: 7, limit: 1000, cursor: 'next-1' },
        ]);
      });

      it("asks the order client for the primary account's resting orders of the market, and gives every page's orders", async () => {
        const l = listing([page([listed('A'), listed('B')], 'next-1'), page([listed('C')], '')]);
        beginListing(l.client);
        init();
        const got = await built().restingOrders(TICKER, 0);
        expect(got?.map((o) => o.orderId)).toEqual(['A', 'B', 'C']);
        expect(l.queries).toEqual([
          { ticker: TICKER, status: 'resting', subaccount: 0, limit: 1000 },
          { ticker: TICKER, status: 'resting', subaccount: 0, limit: 1000, cursor: 'next-1' },
        ]);
      });

      it('counts an order a page repeats once', async () => {
        const l = listing([page([listed('A'), listed('B')], 'next-1'), page([listed('B'), listed('C')], '')]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(TICKER, 0))?.map((o) => o.orderId)).toEqual(['A', 'B', 'C']);
      });

      it('gives an empty list for a market with nothing resting', async () => {
        const l = listing([page([])]);
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toEqual([]);
      });

      it('gives undefined, and reads no further, for a page whose cursor is not text (here or in a read-back)', async () => {
        const noText = (): Read => ({ kind: 'ok', orders: [listed('A', 'c-1')], cursor: undefined, skipped: 0 }) as never;
        const l = listing(() => noText());
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toBeUndefined();
        expect(l.queries).toHaveLength(1);
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(2); // the read-back read one page too, and stopped
      });

      it.each([
        ['a read that failed', [{ kind: 'failed', code: 'unreadable' } as Read]],
        ['an order that did not parse', [page([listed('A')], '', 1)]],
        ['an order that did not parse on a later page', [page([listed('A')], 'next-1'), page([listed('B')], '', 1)]],
        ['an order that did not parse, with more pages to come', [page([listed('A', 'c-1')], 'next-1', 2), page([listed('B')], '')]],
        ['a read that throws', [new Error('ZZSECRET read failed')]],
        ['a cursor that repeats', [page([listed('A')], 'same'), page([listed('B')], 'same')]],
        ['a failure on a later page', [page([listed('A')], 'next-1'), { kind: 'failed', code: 'unreadable' } as Read]],
      ])('gives undefined, never a partial list, for %s', async (_name, answers) => {
        const l = listing(answers as (Read | Error)[]);
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toBeUndefined();
        expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
      });

      it('gives undefined when there are more than five pages, and reads no more than five', async () => {
        const l = listing((_q, call) => page([listed(`O${call}`)], `next-${call}`));
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toBeUndefined();
        expect(l.queries).toHaveLength(5);
      });

      it('gives the whole list when it ends on the fifth page', async () => {
        const l = listing((_q, call) => page([listed(`O${call}`)], call === 4 ? '' : `next-${call}`));
        beginListing(l.client);
        init();
        expect(await built().restingOrders(TICKER, 0)).toHaveLength(5);
        expect(l.queries).toHaveLength(5);
      });
    });

    describe('an order read back by its client order ID (`readOrder`)', () => {
      it('names the subaccount it is given in every page it reads, not a fixed 0', async () => {
        const l = listing([page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], '')]);
        beginListing(l.client);
        init();
        expect((await built().readOrder('KXTEST-26NOV17-T1', 'c-2', 7))?.orderId).toBe('B');
        expect(l.queries).toEqual([
          { ticker: 'KXTEST-26NOV17-T1', subaccount: 7, limit: 1000 },
          { ticker: 'KXTEST-26NOV17-T1', subaccount: 7, limit: 1000, cursor: 'next-1' },
        ]);
      });

      const TICKER = 'KXTEST-26NOV17-T1';

      it("asks for the market's orders of the primary account with no status filter, and gives the one with that client order ID", async () => {
        const l = listing([page([listed('A', 'c-1'), listed('B', 'c-2'), listed('C', 'c-3')])]);
        beginListing(l.client);
        init();
        const got = await built().readOrder(TICKER, 'c-2', 0);
        expect(got?.orderId).toBe('B');
        expect(l.queries).toEqual([{ ticker: TICKER, subaccount: 0, limit: 1000 }]);
        expect('status' in l.queries[0]!).toBe(false);
      });

      it('goes on to the next page for it, and stops at the page that has it', async () => {
        const l = listing([page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], 'next-2'), page([listed('C', 'c-3')], '')]);
        beginListing(l.client);
        init();
        expect((await built().readOrder(TICKER, 'c-2', 0))?.orderId).toBe('B');
        expect(l.queries).toEqual([
          { ticker: TICKER, subaccount: 0, limit: 1000 },
          { ticker: TICKER, subaccount: 0, limit: 1000, cursor: 'next-1' },
        ]);
      });

      it('gives the order found on a page that also has orders that did not parse', async () => {
        const l = listing([page([listed('A', 'c-1'), listed('B', 'c-2')], 'next-1', 2), page([listed('C', 'c-3')], '')]);
        beginListing(l.client);
        init();
        expect((await built().readOrder(TICKER, 'c-2', 0))?.orderId).toBe('B');
        expect(l.queries).toHaveLength(1);
      });

      it.each([
        ['the last page', [page([listed('A', 'c-1')], '', 1)], 1],
        ['a page with more pages to come, which are not read (the order is on the next one)', [page([listed('A', 'c-1')], 'next-1', 1), page([listed('B', 'c-9')], '')], 1],
        ['a later page', [page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], '', 1)], 2],
      ])('gives undefined, not "not found", when the order is not on %s that has orders that did not parse', async (_name, answers, reads) => {
        const l = listing(answers as (Read | Error)[]);
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(reads);
      });

      it('gives undefined for an order the whole list does not have', async () => {
        const l = listing([page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2')], '')]);
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(2);
      });

      it('reads at most three pages: an order further back is not found', async () => {
        const l = listing((_q, call) => page([listed(`O${call}`, `c-${call}`)], `next-${call}`));
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(l.queries).toHaveLength(3);
      });

      it.each([
        ['a read that failed', [{ kind: 'failed', code: 'unreadable' } as Read]],
        ['an order that did not parse', [page([listed('A', 'c-1')], '', 1)]],
        ['a read that throws', [new Error('ZZSECRET read failed')]],
        ['a cursor that repeats', [page([listed('A', 'c-1')], 'same'), page([listed('B', 'c-2')], 'same')]],
      ])('gives undefined for %s', async (_name, answers) => {
        const l = listing(answers as (Read | Error)[]);
        beginListing(l.client);
        init();
        expect(await built().readOrder(TICKER, 'c-9', 0)).toBeUndefined();
        expect(JSON.stringify([logs, control.posted])).not.toContain('ZZSECRET');
      });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeGateway.builds).toEqual([]);
      expect(fakeOneClose.builds).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeGateway.builds).toEqual([]);
      expect(fakeOneClose.builds).toEqual([]);
    });

    it('builds none when the gateway could not be built', () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(fakeOneClose.builds).toEqual([]);
      expect(diagnostics()).toContain('gateway: the order gateway could not be started');
      expect(diagnostics()).not.toContain(FAILED);
    });

    it('says one fixed line, never the error, when the builder throws, and the gateway and the guard still stand', () => {
      fakeOneClose.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeFlip.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1); // the lookup of past orders still starts
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-1', tsMs: NOW }, raw: '{}' });
      expect(fakeFlip.afterFills).toEqual(['KXTEST-1']); // the guard is still fed
      expect(exit).not.toHaveBeenCalled();
    });

    it('says nothing of it when the guard could not be built: the Close is built all the same', () => {
      fakeFlip.throwOnBuild = true;
      begin();
      init();
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(diagnostics()).toContain('gateway: the never-flip guard could not be started');
      expect(diagnostics()).not.toContain(FAILED);
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, ahead of the guard and the gateway, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeOneClose.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeOneClose.stops).toBe(1);
        expect(order.slice(0, 5)).toEqual(['reconciler start', 'gateway build', 'close stop', 'flip stop', 'gateway stop']);
      });

      it('goes on stopping the rest when the Close cannot stop, saying it without the error', async () => {
        fakeOneClose.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeFlip.stops).toBe(1);
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the one-action Close could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });
  });

  // The ticket service (ticket-i, KaDesk's decision 47): built right after the one-action Close, from the same pieces, handed to the data channel, stopped ahead of the Close.
  describe('the ticket service (ticket-i)', () => {
    const NOW = 1_700_000_000_000;
    const FAILED = 'gateway: the ticket could not be started';
    const T = 'KXTEST-26NOV17-T1';
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const built = () => fakeTicket.builds[0]!;

    beforeEach(() => {
      fakeTicket.onStop = () => void order.push('ticket stop');
      fakeOneClose.onStop = () => void order.push('close stop');
      fakeFlip.onStop = () => void order.push('flip stop');
    });

    it('is built once, right after the one-action Close, and a second init does not build another', () => {
      const close = fakeOneClose.create;
      fakeOneClose.create = (o) => {
        order.push('close build');
        return close(o);
      };
      const ticket = fakeTicket.create;
      fakeTicket.create = (o) => {
        order.push('ticket build');
        return ticket(o);
      };
      begin();
      expect(fakeTicket.builds).toEqual([]); // not before init
      init();
      expect(fakeTicket.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'close build', 'ticket build']);
      init();
      expect(fakeTicket.builds).toHaveLength(1);
    });

    it('is given the gateway, the Close, the store, the portfolio reads', () => {
      begin();
      init();
      expect(built().gateway).toBe(fakeGateway.gateways[0]);
      expect(built().oneClose).toBe(fakeOneClose.closes[0]);
      expect(built().ledger).toBe(ledgerStub);
      expect(built().positions).not.toBe(fakeGateway.builds[0]!.portfolio.positions); // its own, at the interactive priority
    });

    it("gives it the order tracker the gateway has as its `steps` (Kenning's decision 46), and what it records goes to that tracker", () => {
      const record = vi.fn();
      const tracker = { onPrivate: () => undefined, record, pending: () => 0, holds: () => false, stop: () => undefined };
      begin({ startOrderTracker: () => tracker });
      init();
      expect(built().steps).toBeDefined();
      expect(built().steps).toBe(tracker);
      expect(built().steps).toBe(fakeGateway.builds[0]!.steps);
      const step = { orderKey: 'k-1', kind: 'canceled', atMs: NOW, orderId: 'o-1', count: 3 } as never;
      built().steps!.record([step]);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith([step]);
    });

    describe("what the private feed has delivered for an order (`feedFills`, the take's end waits for it)", () => {
      const fillOf = (orderId: string, tradeId: string, count: number) => ({ kind: 'fill', fill: { orderId, tradeId, count, tsMs: Date.now() }, raw: '{}' });
      const updateOf = (orderId: string, fillCount: number) => ({ kind: 'order', order: { orderId, fillCount, lastUpdatedTsMs: Date.now() } });

      it('is wired to the ticket service, and says 0 for an order the feed has not delivered anything for', () => {
        begin();
        init();
        expect(built().feedFills).toBeDefined();
        expect(built().feedFills!('O-1')).toBe(0);
      });

      it("counts a feed fill for an order ID, each trade once, and no other order's", () => {
        begin();
        init();
        emitAll(fillOf('O-1', 'T-1', 60));
        expect(built().feedFills!('O-1')).toBe(60);
        emitAll(fillOf('O-1', 'T-1', 60)); // the same trade again (a replay) counts once
        emitAll(fillOf('O-1', 'T-2', 40));
        emitAll(fillOf('O-2', 'T-3', 500));
        expect(built().feedFills!('O-1')).toBe(100);
        expect(built().feedFills!('O-2')).toBe(500);
      });

      it("counts an order update's fill count, and takes the larger of it and the fills' sum", () => {
        begin();
        init();
        emitAll(updateOf('O-1', 100));
        expect(built().feedFills!('O-1')).toBe(100);
        emitAll(updateOf('O-1', 50)); // an earlier-looking update never lowers it
        expect(built().feedFills!('O-1')).toBe(100);
        emitAll(fillOf('O-1', 'T-1', 30));
        expect(built().feedFills!('O-1')).toBe(100);
        emitAll(fillOf('O-1', 'T-2', 90));
        expect(built().feedFills!('O-1')).toBe(120);
      });

      it('a message it cannot read is not counted and never throws into the feed', () => {
        begin();
        init();
        emitAll({ kind: 'fill', fill: {}, raw: '{}' });
        emitAll({ kind: 'order', order: {} });
        emitAll({ kind: 'state', state: 'live' });
        expect(built().feedFills!('O-1')).toBe(0);
        emitAll(fillOf('O-1', 'T-1', 10));
        expect(built().feedFills!('O-1')).toBe(10);
      });

      it('a message with an order ID whose other fields throw is not counted and never throws into the feed (the note guard)', () => {
        begin();
        init();
        const boom = (): never => {
          throw new Error('x');
        };
        // the order ID is read, then the trade ID throws inside the note
        emitAll({ kind: 'fill', fill: { orderId: 'O-9', get tradeId() { return boom(); }, count: 10, tsMs: Date.now() }, raw: '{}' });
        emitAll({ kind: 'fill', fill: { orderId: 'O-9', tradeId: 'T-9', count: 'many', tsMs: Date.now() }, raw: '{}' }); // malformed count
        expect(built().feedFills!('O-9')).toBe(0);
        emitAll(fillOf('O-9', 'T-10', 10));
        expect(built().feedFills!('O-9')).toBe(10);
      });

      it("keeps an entry only for an event that carries a fill: a burst of order updates with no fill neither creates nor evicts one", () => {
        begin();
        init();
        emitAll(fillOf('O-take', 'T-1', 70));
        for (let i = 0; i < 600; i++) emitAll(updateOf(`U-${i}`, 0));
        expect(built().feedFills!('O-take')).toBe(70);
        expect(built().feedFills!('U-0')).toBe(0);
        emitAll(updateOf('O-take', 0)); // and an update with no fill adds nothing to an order that has one
        expect(built().feedFills!('O-take')).toBe(70);
        emitAll(updateOf('U-new', 5)); // an update that shows a fill makes one
        expect(built().feedFills!('U-new')).toBe(5);
      });

      it("is noted after the fill floor covers the event: when `feedFills` first reports a fill or an update's count, `lastFillMs` is already at or past that event's time", () => {
        begin();
        init();
        const floor = (): number | undefined => fakeGateway.builds[0]!.lastFillMs();
        const feed = built().feedFills!;
        // a read the note makes of the event's own fields happens after the floor was raised: it sees the floor then
        for (const kind of ['fill', 'order'] as const) {
          const at = Date.now() - 3_000;
          const orderId = `O-floor-${kind}`;
          const seenFloor: Array<number | undefined> = [];
          const tracked = {
            get tradeId() {
              seenFloor.push(floor());
              return `T-${orderId}`;
            },
          };
          if (kind === 'fill') emitAll({ kind: 'fill', fill: Object.defineProperties({ orderId, count: 40, tsMs: at }, Object.getOwnPropertyDescriptors(tracked)), raw: '{}' });
          else {
            const order = {
              orderId,
              lastUpdatedTsMs: at,
              get fillCount() {
                seenFloor.push(floor());
                return 40;
              },
            };
            emitAll({ kind: 'order', order });
          }
          expect(feed(orderId)).toBe(40);
          expect(floor()).toBeGreaterThanOrEqual(at);
          expect(seenFloor.length).toBeGreaterThan(0);
          // every read of the event's field after the floor's own (the order update's first read) saw the floor at or past the event's time
          for (const f of kind === 'fill' ? seenFloor : seenFloor.slice(1)) expect(f).toBeGreaterThanOrEqual(at);
        }
      });

      it('keeps the newest 500 order IDs: the oldest is forgotten', () => {
        begin();
        init();
        for (let i = 0; i < 501; i++) emitAll(fillOf(`O-${i}`, `T-${i}`, 10));
        expect(built().feedFills!('O-0')).toBe(0);
        expect(built().feedFills!('O-1')).toBe(10);
        expect(built().feedFills!('O-500')).toBe(10);
      });
    });

    describe("the take's read-back (`readOrder`, Kenning's decision 46)", () => {
      type Read = { kind: 'ok'; orders: unknown[]; cursor: string; skipped: number } | { kind: 'failed'; code: string };
      const listed = (orderId: string, clientOrderId: string) => ({ orderId, clientOrderId, ticker: T }) as never;
      const page = (orders: unknown[], cursor = ''): Read => ({ kind: 'ok', orders, cursor, skipped: 0 });

      it("reads the order by its client order ID on the subaccount it is given, as the Close's read-back does: the primary account's market orders, with no status filter", async () => {
        const queries: Record<string, unknown>[] = [];
        const answers = [page([listed('A', 'c-1')], 'next-1'), page([listed('B', 'c-2'), listed('C', 'c-3')])];
        const client = {
          getOrders: vi.fn(async (q: Record<string, unknown>) => {
            queries.push(q);
            return answers[queries.length - 1] ?? page([]);
          }),
        };
        begin({
          createOrderClient: (o) => {
            fakeOrders.clients.push(o);
            return client as never;
          },
        });
        init();
        expect(built().readOrder).toBeDefined();
        expect((await built().readOrder!(T, 'c-2', 7))?.orderId).toBe('B');
        expect(queries).toEqual([
          { ticker: T, subaccount: 7, limit: 1000 },
          { ticker: T, subaccount: 7, limit: 1000, cursor: 'next-1' },
        ]);
        expect('status' in queries[0]!).toBe(false);
      });
    });

    it("gives it the market read through the REST client at the interactive priority, behind the order path's reads, a fresh read at each call", async () => {
      const market = vi.fn(async (ticker: string) => ({ ticker }));
      begin({ createKalshiRest: () => ({ client: { market } as never, limiter: REST_LIMITER as never }) });
      init();
      expect(await built().market('KXTEST-1')).toEqual({ ticker: 'KXTEST-1' });
      expect(await built().market('KXTEST-2')).toEqual({ ticker: 'KXTEST-2' });
      expect(market.mock.calls).toEqual([
        ['KXTEST-1', Priority.Interactive],
        ['KXTEST-2', Priority.Interactive],
      ]);
      expect(Priority.Orders).toBeLessThan(Priority.Interactive);
    });

    it("gives it the fee lookup, which reads the given ticker's market at the interactive priority, behind the order path's reads, and answers undefined when the fee can't be known", async () => {
      const calls: [string, unknown, unknown][] = [];
      const client = {
        marketRaw: async (ticker: string, priority?: unknown) => {
          calls.push(['marketRaw', ticker, priority]);
          return { event_ticker: '' };
        },
      };
      begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });
      init();
      await expect(built().feeOf('KXA-26JAN01-T1')).resolves.toBeUndefined();
      await built().feeOf('KXB-26JAN01-T2');
      expect(calls).toEqual([
        ['marketRaw', 'KXA-26JAN01-T1', Priority.Interactive],
        ['marketRaw', 'KXB-26JAN01-T2', Priority.Interactive],
      ]);
    });

    it('gives it the live book and its watch, read at each call, with the ticker asked', () => {
      const BOOK: BookForOrders = { feedLive: true, silentMs: 50, reliable: true, bestBid: 4_000, bestAsk: 4_200 };
      begin();
      init();
      expect(built().book(T)).toBeUndefined(); // not watched
      fakeLive.books[T] = BOOK;
      expect(built().book(T)).toBe(BOOK);
      expect(built().book('KXTEST-2')).toBeUndefined();
      const release = built().watchBook(T);
      expect(fakeLive.watched).toEqual([T]);
      expect(fakeLive.releases).toBe(0);
      release();
      expect(fakeLive.releases).toBe(1);
    });

    it('gives it no book and a watch that does nothing when the live module could not be started', () => {
      fakeLive.failStart = true;
      begin();
      init();
      expect(built().book(T)).toBeUndefined();
      expect(() => built().watchBook(T)()).not.toThrow();
      expect(fakeLive.watched).toEqual([]);
    });

    it('sends its lines to main as they are', () => {
      begin();
      init();
      built().log('ticket: a line');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'ticket: a line' });
    });

    describe('what it hears of the private feed (`onOrdersChanged`)', () => {
      it("tells a listener each fill and each order update, with the market's ticker", () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
        emitAll({ kind: 'order', order: { ticker: 'KXTEST-2', fillCount: 0, lastUpdatedTsMs: NOW } });
        emitAll({ kind: 'order', order: { ticker: 'KXTEST-3', fillCount: 100, lastUpdatedTsMs: NOW } });
        expect(heard).toEqual([T, 'KXTEST-2', 'KXTEST-3']);
      });

      it('tells it with no ticker when the event has none', () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        emitAll({ kind: 'fill', fill: { ticker: '', tsMs: NOW }, raw: '{}' });
        emitAll({ kind: 'order', order: { fillCount: 0 } });
        expect(heard).toEqual([undefined, undefined]);
      });

      it('does not tell it of the other events of the feed', () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        emitAll({ kind: 'stream-start', channel: 'fill' });
        emitAll({ kind: 'missed', channel: 'user_orders', why: 'gap' });
        emitAll({ kind: 'state', state: 'live' });
        emitAll({ kind: 'group', update: {} });
        expect(heard).toEqual([]);
      });

      it('tells every listener, stops telling one that was released, and goes on when a listener throws, feeding the guard as before', () => {
        begin();
        init();
        const a: (string | undefined)[] = [];
        const b: (string | undefined)[] = [];
        built().onOrdersChanged(() => {
          throw new Error('listener failed for KXSECRET-1');
        });
        const releaseA = built().onOrdersChanged((t) => a.push(t));
        built().onOrdersChanged((t) => b.push(t));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
        releaseA();
        emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-2', tsMs: NOW }, raw: '{}' });
        expect(a).toEqual([T]);
        expect(b).toEqual([T, 'KXTEST-2']);
        expect(fakeFlip.afterFills).toEqual([T, 'KXTEST-2']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });

      it('tells nothing once the ticket is stopped', async () => {
        begin();
        init();
        const heard: (string | undefined)[] = [];
        built().onOrdersChanged((t) => heard.push(t));
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
        expect(heard).toEqual([]);
      });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeTicket.builds).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeTicket.builds).toEqual([]);
    });

    it('builds none when the gateway could not be built, and says only that', () => {
      fakeGateway.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toEqual([]);
      expect(diagnostics()).toContain('gateway: the order gateway could not be started');
      expect(diagnostics()).not.toContain(FAILED);
    });

    it('says one fixed line, never the error, when the builder throws, and the gateway, the guard and the Close still stand', () => {
      fakeTicket.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeFlip.builds).toHaveLength(1);
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1); // the lookup of past orders still starts
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      emitAll({ kind: 'fill', fill: { ticker: T, tsMs: NOW }, raw: '{}' });
      expect(fakeFlip.afterFills).toEqual([T]); // the guard is still fed
      expect(exit).not.toHaveBeenCalled();
    });

    it('builds none when the Close could not be built: the ticket needs it, and says its fixed line', () => {
      fakeOneClose.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toEqual([]);
      expect(diagnostics()).toContain('gateway: the one-action Close could not be started');
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(fakeFlip.builds).toHaveLength(1);
    });

    it('says nothing of it when the guard could not be built: the ticket is built all the same', () => {
      fakeFlip.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toHaveLength(1);
      expect(diagnostics()).not.toContain(FAILED);
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, ahead of the Close, the guard and the gateway, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeTicket.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeTicket.stops).toBe(1);
        expect(order.slice(0, 6)).toEqual(['reconciler start', 'gateway build', 'ticket stop', 'close stop', 'flip stop', 'gateway stop']);
      });

      it('goes on stopping the rest when the ticket cannot stop, saying it without the error', async () => {
        fakeTicket.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeOneClose.stops).toBe(1);
        expect(fakeFlip.stops).toBe(1);
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the ticket could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    describe('on the data channel', () => {
      const putBack = (port: FakePort, id: number) => port.send({ type: 'ticket-put-back', id, ticker: T });
      const answerTo = async (port: FakePort, id: number) => {
        await until(() => port.posted.some((m) => 'id' in m && m.id === id), `the answer to ${id}`);
        return port.posted.find((m) => 'id' in m && m.id === id);
      };

      it('answers a ticket request with the error before init, and with the service once it is built', async () => {
        begin();
        const port = attach();
        putBack(port, 1);
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the ticket is not available' });
        init();
        putBack(port, 2);
        expect(await answerTo(port, 2)).toEqual({ type: 'ticket-put-back-result', id: 2, result: { kind: 'none' } });
      });

      it('routes each request to the service the core built', async () => {
        begin();
        init();
        const s = fakeTicket.services[0]!;
        const seen: string[] = [];
        s.preview = async () => (seen.push('preview'), { kind: 'unavailable', reason: 'r' });
        s.place = async () => (seen.push('place'), { kind: 'placed' });
        s.cancel = async () => (seen.push('cancel'), { kind: 'canceled' });
        s.close = async () => (seen.push('close'), { kind: 'blocked' });
        const port = attach();
        const intent = { ticker: T, side: 'yes', action: 'buy', price: 4_000, count: 100 };
        port.send({ type: 'ticket-preview', id: 1, intent });
        port.send({ type: 'ticket-place', id: 2, intent });
        port.send({ type: 'ticket-cancel', id: 3, orderKey: '123e4567-e89b-12d3-a456-426614174000' });
        port.send({ type: 'ticket-close', id: 4, ticker: T });
        for (const id of [1, 2, 3, 4]) await answerTo(port, id);
        expect(seen.sort()).toEqual(['cancel', 'close', 'place', 'preview']);
      });

      it('never lets a close that still carries the old press reach the service (one press sends a close: fluffyfiesta\'s decision 15, cut 1)', async () => {
        begin();
        init();
        let closes = 0;
        fakeTicket.services[0]!.close = async () => (closes++, { kind: 'blocked' });
        const port = attach();
        port.send({ type: 'ticket-close', id: 1, ticker: T, press: true });
        port.send({ type: 'ticket-close', id: 2, ticker: T, press: false });
        await until(() => port.posted.length >= 2, 'the answers');
        expect(closes).toBe(0);
        expect(port.posted.every((m) => m.type === 'error')).toBe(true);
      });

      it('answers with the error when the ticket could not be built', async () => {
        fakeTicket.throwOnBuild = true;
        begin();
        init();
        const port = attach();
        putBack(port, 1);
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the ticket is not available' });
      });

      it('never reaches the stopped service once the shutdown is complete', async () => {
        begin();
        init();
        const port = attach();
        let calls = 0;
        fakeTicket.services[0]!.putBack = async () => (calls++, { kind: 'none' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        putBack(port, 1);
        await new Promise((r) => setTimeout(r, 20));
        expect(calls).toBe(0);
      });
    });
  });

  // The account-wide orders and positions panel's view (step 14): built right after the ticket service, from the same pieces, handed to the data channel, stopped with the ticket.
  describe('the account view (step 14)', () => {
    const FAILED = 'gateway: the account view could not be started';
    const T = 'KXTEST-26NOV17-T1';
    const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEY = { keyId: 'a1b2c3d4-0000-4000-8000-readkeyid-000A', pem: pem() };
    const emitAll = (e: unknown): void => {
      for (const l of fakeLive.privateListeners) void l(e as PrivateEvent);
    };
    const built = () => fakeAccountView.builds[0]!;
    type Read = { kind: 'ok'; orders: unknown[]; cursor: string; skipped: number } | { kind: 'failed'; code: string };
    const page = (ids: string[], cursor = '', skipped = 0): Read => ({ kind: 'ok', orders: ids.map((orderId) => ({ orderId, clientOrderId: `c-${orderId}`, ticker: T })), cursor, skipped });
    /** An order client whose `getOrders` answers the given pages in turn (a function answers each call), recording each query. */
    const listing = (answers: (Read | Error)[] | ((q: Record<string, unknown>, call: number) => Read)) => {
      const queries: Record<string, unknown>[] = [];
      const getOrders = vi.fn(async (q: Record<string, unknown>) => {
        queries.push(q);
        if (typeof answers === 'function') return answers(q, queries.length - 1);
        const next = answers[queries.length - 1] ?? page([]);
        if (next instanceof Error) throw next;
        return next;
      });
      return { client: { getOrders }, queries };
    };
    const beginListing = (client: unknown): void =>
      begin({
        createOrderClient: (o) => {
          fakeOrders.clients.push(o);
          return client as never;
        },
      });

    beforeEach(() => {
      fakeAccountView.onStop = () => void order.push('account stop');
      fakeTicket.onStop = () => void order.push('ticket stop');
      fakeOneClose.onStop = () => void order.push('close stop');
    });

    it('is built once, right after the ticket service, and a second init does not build another', () => {
      const ticket = fakeTicket.create;
      fakeTicket.create = (o) => {
        order.push('ticket build');
        return ticket(o);
      };
      const account = fakeAccountView.create;
      fakeAccountView.create = (o) => {
        order.push('account build');
        return account(o);
      };
      begin();
      expect(fakeAccountView.builds).toEqual([]); // not before init
      init();
      expect(fakeAccountView.builds).toHaveLength(1);
      expect(order).toEqual(['reconciler start', 'gateway build', 'ticket build', 'account build']);
      init();
      expect(fakeAccountView.builds).toHaveLength(1);
    });

    it('is given the same store as the ticket service, and the options the view reads', () => {
      begin();
      init();
      expect(built().ledger).toBe(ledgerStub);
      expect(built().ledger).toBe(fakeTicket.builds[0]!.ledger);
      expect(Object.keys(built()).sort()).toEqual(['account', 'balance', 'funding', 'ledger', 'log', 'onFundingChanged', 'onOrdersChanged', 'onReady', 'positions', 'ready', 'restingOrders', 'watchBalance']);
    });

    describe('its readiness', () => {
      it('says what is ready now, asked at each use: the ledger as the store says it and the read key as the account keys hold it', () => {
        begin();
        init();
        expect(built().ready!()).toEqual({ ledger: true, readKey: false });
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(built().ready!()).toEqual({ ledger: true, readKey: true });
        ledgerReady = false;
        expect(built().ready!()).toEqual({ ledger: false, readKey: true });
        control.deliver({ type: 'keys', read: null, trading: null });
        expect(built().ready!()).toEqual({ ledger: false, readKey: false });
      });

      it('says the ledger is not ready when the store cannot say', () => {
        begin();
        init();
        ledgerStub.isReady = () => {
          throw new Error('no answer for KXSECRET-1');
        };
        expect(built().ready!().ledger).toBe(false);
      });

      it('calls each listener on the ledger\'s ready lines and on a keys message, and on nothing else', () => {
        begin();
        init();
        let calls = 0;
        built().onReady!(() => void (calls += 1));
        ledgerSays!('ledger: worker started');
        ledgerSays!('worker started');
        expect(calls).toBe(0);
        ledgerSays!('ledger: ready');
        expect(calls).toBe(1);
        ledgerSays!('ledger: ready again');
        expect(calls).toBe(2);
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(calls).toBe(3);
        control.deliver({ type: 'keys', read: null, trading: null }); // a read key taken away is a change too
        expect(calls).toBe(4);
      });

      it('calls a listener after the new keys are in place', () => {
        begin();
        init();
        const seen: boolean[] = [];
        built().onReady!(() => void seen.push(built().ready!().readKey));
        control.deliver({ type: 'keys', read: KEY, trading: null });
        control.deliver({ type: 'keys', read: null, trading: null });
        expect(seen).toEqual([true, false]);
      });

      it('does not call a keys message before init or after the shutdown began, as the keys message is ignored then', async () => {
        begin();
        init();
        let calls = 0;
        built().onReady!(() => void (calls += 1));
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        control.deliver({ type: 'keys', read: KEY, trading: null });
        ledgerSays!('ledger: ready');
        expect(calls).toBe(0);
      });

      it('calls every listener though one throws, and not one after its release', () => {
        begin();
        init();
        const calls: string[] = [];
        built().onReady!(() => {
          calls.push('first');
          throw new Error('listener failed for KXSECRET-1');
        });
        const release = built().onReady!(() => void calls.push('second'));
        built().onReady!(() => void calls.push('third'));
        ledgerSays!('ledger: ready');
        expect(calls).toEqual(['first', 'second', 'third']);
        release();
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(calls).toEqual(['first', 'second', 'third', 'first', 'third']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    it("gives it the account keys' account, asked at each read", () => {
      begin();
      init();
      expect(built().account()).toBeUndefined();
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 7 });
      expect(built().account()).toBe(7);
      control.deliver({ type: 'keys', read: null, trading: null, subaccount: 63 });
      expect(built().account()).toBe(63);
    });

    it('sends its lines to main as they are', () => {
      begin();
      init();
      built().log('account: a line');
      expect(control.posted).toContainEqual({ type: 'diagnostic', detail: 'account: a line' });
    });

    describe('its positions read', () => {
      const POSITIONS = [{ sentinel: 'a position' }];
      const positionsRest = () => {
        const calls: unknown[][] = [];
        const client = {
          positionsAll: async (...args: unknown[]) => {
            calls.push(args);
            return POSITIONS;
          },
        };
        return { client, calls };
      };
      const beginWith = (client: unknown): void => begin({ createKalshiRest: () => ({ client: client as never, limiter: REST_LIMITER as never }) });

      it('reads every page of the given account with the read key at the background priority', async () => {
        const rest = positionsRest();
        beginWith(rest.client);
        init();
        control.deliver({ type: 'keys', read: KEY, trading: null });
        expect(await built().positions(7)).toBe(POSITIONS);
        expect(rest.calls).toHaveLength(1);
        const [auth, account, priority] = rest.calls[0]! as [{ keyId: string }, number, unknown];
        expect(auth.keyId).toBe(KEY.keyId);
        expect(account).toBe(7);
        expect(priority).toBe(Priority.Background);
      });

      it('rejects, without calling the REST client, when there is no read key, and again once it is cleared', async () => {
        const rest = positionsRest();
        beginWith(rest.client);
        init();
        await expect(built().positions(0)).rejects.toThrow();
        control.deliver({ type: 'keys', read: KEY, trading: null });
        await built().positions(0);
        control.deliver({ type: 'keys', read: null, trading: null });
        await expect(built().positions(0)).rejects.toThrow();
        expect(rest.calls).toHaveLength(1);
      });
    });

    describe("Kalshi's resting orders of the account (`restingOrders`)", () => {
      it('reads every page, the account named and no market, resting only, following the cursor', async () => {
        const l = listing([page(['A', 'B'], 'c1'), page(['C'], 'c2'), page(['D'])]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(7)).map((o) => o.orderId)).toEqual(['A', 'B', 'C', 'D']);
        expect(l.queries).toHaveLength(3);
        for (const q of l.queries) {
          expect(q.status).toBe('resting');
          expect(q.subaccount).toBe(7);
          expect('ticker' in q).toBe(false);
        }
        expect('cursor' in l.queries[0]!).toBe(false);
        expect(l.queries[1]!.cursor).toBe('c1');
        expect(l.queries[2]!.cursor).toBe('c2');
      });

      it('counts an order a page repeats once', async () => {
        const l = listing([page(['A', 'B'], 'c1'), page(['B', 'C'])]);
        beginListing(l.client);
        init();
        expect((await built().restingOrders(0)).map((o) => o.orderId)).toEqual(['A', 'B', 'C']);
      });

      it('reads ten pages at most: an eleventh page is not asked, and the read rejects', async () => {
        const l = listing((_q, call) => page([`O${call}`], `c${call}`));
        beginListing(l.client);
        init();
        await expect(built().restingOrders(0)).rejects.toThrow();
        expect(l.queries).toHaveLength(10);
      });

      it('reads a list that ends on the tenth page', async () => {
        const l = listing((_q, call) => page([`O${call}`], call === 9 ? '' : `c${call}`));
        beginListing(l.client);
        init();
        expect(await built().restingOrders(0)).toHaveLength(10);
      });

      it.each([
        ['a failed read', [page(['A'], 'c1'), { kind: 'failed', code: 'http' }]],
        ['a throw', [page(['A'], 'c1'), new Error('boom for KXSECRET-1')]],
        ['an order that did not parse', [page(['A'], '', 1)]],
        ['a cursor that repeats', [page(['A'], 'c1'), page(['B'], 'c1')]],
      ] as [string, (Read | Error)[]][])('rejects on %s', async (_name, answers) => {
        const l = listing(answers);
        beginListing(l.client);
        init();
        await expect(built().restingOrders(0)).rejects.toThrow();
      });
    });

    describe('what it hears of the private feed (`onOrdersChanged`)', () => {
      it('tells a listener each fill and each order update, and not the other events', () => {
        begin();
        init();
        let heard = 0;
        built().onOrdersChanged(() => (heard += 1));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: 1 }, raw: '{}' });
        emitAll({ kind: 'order', order: { ticker: 'KXTEST-2', fillCount: 0, lastUpdatedTsMs: 1 } });
        emitAll({ kind: 'state', state: 'live' });
        emitAll({ kind: 'stream-start', channel: 'fill' });
        expect(heard).toBe(2);
      });

      it('stops telling one that was released, and goes on when a listener throws, feeding the ticket and the guard as before', () => {
        begin();
        init();
        const a: number[] = [];
        const ticket: (string | undefined)[] = [];
        fakeTicket.builds[0]!.onOrdersChanged((t) => ticket.push(t));
        built().onOrdersChanged(() => {
          throw new Error('listener failed for KXSECRET-1');
        });
        const releaseA = built().onOrdersChanged(() => a.push(1));
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: 1 }, raw: '{}' });
        releaseA();
        emitAll({ kind: 'fill', fill: { ticker: 'KXTEST-2', tsMs: 1 }, raw: '{}' });
        expect(a).toEqual([1]);
        expect(ticket).toEqual([T, 'KXTEST-2']);
        expect(fakeFlip.afterFills).toEqual([T, 'KXTEST-2']);
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });

      it('tells nothing once the core is stopped', async () => {
        begin();
        init();
        let heard = 0;
        built().onOrdersChanged(() => (heard += 1));
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        emitAll({ kind: 'fill', fill: { ticker: T, tsMs: 1 }, raw: '{}' });
        expect(heard).toBe(0);
      });
    });

    it('builds none in a simulated run', async () => {
      fakeLive.simulatedRestImpl = async () => SIM;
      begin();
      init({ synthetic: true });
      await until(() => fakeOrders.clients.length === 1, 'the order client');
      expect(fakeAccountView.builds).toEqual([]);
    });

    it('builds none without a gateway (no ledger)', () => {
      begin({ startLedger: undefined });
      init();
      expect(fakeAccountView.builds).toEqual([]);
    });

    it('is built all the same when the Close could not be built: it reads and never places', () => {
      fakeOneClose.throwOnBuild = true;
      begin();
      init();
      expect(fakeTicket.builds).toEqual([]);
      expect(fakeAccountView.builds).toHaveLength(1);
    });

    it('is built all the same when the ticket could not be built', () => {
      fakeTicket.throwOnBuild = true;
      begin();
      init();
      expect(fakeAccountView.builds).toHaveLength(1);
    });

    it('says one fixed line, never the error, when the builder throws, and the ticket, the Close and the gateway still stand', () => {
      fakeAccountView.throwOnBuild = true;
      begin();
      init();
      expect(fakeGateway.builds).toHaveLength(1);
      expect(fakeOneClose.builds).toHaveLength(1);
      expect(fakeTicket.builds).toHaveLength(1);
      expect(fakeGateway.lookUpOpens).toBe(1);
      expect(diagnostics().filter((d) => d === FAILED)).toHaveLength(1);
      expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      expect(exit).not.toHaveBeenCalled();
    });

    describe('stopping it', () => {
      it('stops it once in the shutdown, with the ticket and ahead of the Close, however often the shutdown is asked', async () => {
        begin();
        init();
        expect(fakeAccountView.stops).toBe(0);
        control.deliver({ type: 'shutdown' });
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 2, 'the answers');
        expect(fakeAccountView.stops).toBe(1);
        expect(order.slice(0, 5)).toEqual(['reconciler start', 'gateway build', 'ticket stop', 'account stop', 'close stop']);
      });

      it('goes on stopping the rest when it cannot stop, saying it without the error', async () => {
        fakeAccountView.throwOnStop = true;
        begin();
        init();
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        expect(fakeOneClose.stops).toBe(1);
        expect(fakeGateway.stops).toBe(1);
        expect(logs).toContain('the account view could not be stopped cleanly');
        expect(JSON.stringify([logs, control.posted])).not.toContain('KXSECRET');
      });
    });

    describe('on the data channel', () => {
      const answerTo = async (port: FakePort, id: number) => {
        await until(() => port.posted.some((m) => 'id' in m && m.id === id), `the answer to ${id}`);
        return port.posted.find((m) => 'id' in m && m.id === id);
      };

      it('answers a subscription with the error before init, and starts it on the service once it is built', async () => {
        begin();
        const port = attach();
        port.send({ type: 'account-subscribe', id: 1 });
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the account view is not available' });
        init();
        let pushed: ((v: never) => void) | undefined;
        fakeAccountView.services[0]!.subscribe = (push) => {
          pushed = push as never;
          return () => undefined;
        };
        port.send({ type: 'account-subscribe', id: 2 });
        await until(() => pushed !== undefined, 'the subscription');
        pushed!({ account: 0 } as never);
        expect(await answerTo(port, 2)).toEqual({ type: 'account-state', id: 2, state: { account: 0 } });
      });

      it('answers with the error when the account view could not be built', async () => {
        fakeAccountView.throwOnBuild = true;
        begin();
        init();
        const port = attach();
        port.send({ type: 'account-subscribe', id: 1 });
        expect(await answerTo(port, 1)).toEqual({ type: 'error', id: 1, message: 'the account view is not available' });
      });

      it('never reaches the stopped service once the shutdown is complete', async () => {
        begin();
        init();
        const port = attach();
        let calls = 0;
        fakeAccountView.services[0]!.subscribe = () => (calls++, () => undefined);
        control.deliver({ type: 'shutdown' });
        await until(() => control.count('shutdown-complete') === 1, 'the answer');
        port.send({ type: 'account-subscribe', id: 1 });
        await new Promise((r) => setTimeout(r, 20));
        expect(calls).toBe(0);
      });
    });
  });
});

// The kill switch's sweep (step 9d-ii, KaDesk's decision 45 points 5 and 6; decision 43): built once in a real run beside the gateway, begun for each `kill` (and
// at its build for a `kill` that came before it), answered with `kill-swept` once a sweep begun after the newest `kill` is done, halted by its `kill-over`,
// and stopped in the shutdown's synchronous step after the quit's wait. The sweep is a stand-in here:
// `kill-switch/` has its own tests.
