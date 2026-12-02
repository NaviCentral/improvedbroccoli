/**
 * The shared harness for the tests of the core's wiring (`core-control.ts`; decision 48): the fake control port and data port, the stand-ins for
 * every part of `CoreDeps` the wiring tests stub, the `init` message and the attach.
 *
 * Every default here is inert: none does I/O, starts a timer or reaches the network (the real margin order client would send to Kalshi's
 * production address with the global `fetch`). A test file passes its own recording fakes as overrides; the block that checks a part's wiring
 * gives that part its own stand-in.
 *
 * What stays in each test file: its temp folder and its `beforeEach`/`afterEach`, and its own `vi.mock` calls and probes, except the
 * four core-control files' shared ones, which `core-control-mocks.ts` registers when it is imported first.
 */
import type { CoreToMain, CoreToUi } from '@improvedbroccoli/protocol';
import type { ControlPort, CoreDeps, DataPort, LedgerServiceLike } from '../core-control';
import type { Gateway } from '../gateway/gateway';
import type { LiveWiring } from '../live-wiring';
import { until } from './wait';

export { eventually, flushFake, settle, until } from './wait';

/** Main's side of the control channel: what the core posted, and a way to deliver main's messages. */
export class FakeControl implements ControlPort {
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

/** A page's data port: what the core posted to it, and a way to send the page's messages and close it. */
export class FakePort implements DataPort {
  posted: CoreToUi[] = [];
  started = false;
  private message: ((e: { data: unknown }) => void) | undefined;
  private closeHandler: (() => void) | undefined;
  /** How often the core closed this port. */
  closeCalls = 0;
  throwOnClose = false;
  postMessage(message: CoreToUi): void {
    this.posted.push(message);
  }
  close(): void {
    this.closeCalls += 1;
    if (this.throwOnClose) throw new Error('already closed');
  }
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.message = listener as (e: { data: unknown }) => void;
    else this.closeHandler = listener as () => void;
  }
  start(): void {
    this.started = true;
  }
  /** What the page sends. */
  send(data: unknown): void {
    this.message!({ data });
  }
  closed(): void {
    this.closeHandler!();
  }
  async reply(id: number): Promise<CoreToUi> {
    await until(() => this.posted.some((m) => 'id' in m && m.id === id), `a reply for ${id}`);
    return this.posted.find((m) => 'id' in m && m.id === id)!;
  }
}

/** Main's `init`: production, the given data folder, no simulated Kalshi unless a test says so. */
export const initMessage = (dataDir: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'init',
  environment: 'production',
  dataDir,
  synthetic: false,
  ...over,
});

/** A page attaching its data port. */
export function attachPort(control: FakeControl): FakePort {
  const port = new FakePort();
  control.deliver({ type: 'attach-data-port' }, [port]);
  return port;
}

/** The live module as an inert stand-in: no feed, recorder or simulated Kalshi starts. */
export const standInLive = (): LiveWiring =>
  ({
    hub: { subscribe: () => () => undefined, onFeedState: () => () => undefined },
    setReadKey: () => undefined,
    resume: () => undefined,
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

/**
 * A storage that starts, with a stand-in service, so the core builds what it builds once storage is up. Not a default: the core's start-up
 * differs with storage, so a file opts in by spreading this into its overrides.
 */
export const standInStorage = (): Pick<CoreDeps, 'storageWorkerPath' | 'startStorage'> => ({
  storageWorkerPath: 'storage-worker.cjs',
  startStorage: () => ({ service: { api: {} } as never, stop: async () => undefined }),
});

/** An inert ledger: ready, empty, every write accepted. Not a default (it goes with `standInStorage`); a file passes it as `startLedger`. */
export const ledgerStub = (): LedgerServiceLike => ({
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

/** The fill catch-up's stats as the inert stand-in reports them. */
export const CATCH_UP_STATS = { rounds: 0, failed: 0, read: 0, lastOkMs: undefined };

/**
 * The inert stand-ins for every part of the core a wiring test stubs. Each has its own tests elsewhere; a wiring test checks only how the core
 * wires it, and overrides the part it checks.
 */
export function standInParts(): Partial<CoreDeps> {
  return {
    startLive: standInLive,
    // Neither the real REST client nor the real catalog runs (the real catalog would sync over the network).
    createKalshiRest: () => ({ client: { sentinel: 'the REST client' } as never, limiter: {} as never }),
    startCatalog: () => ({
      services: () => undefined,
      marketReads: () => undefined,
      status: { subscribe: () => () => undefined },
      storageReady: () => undefined,
      stopSync: () => undefined,
      stop: async () => undefined,
    }) as never,
    createPerpsRest: () => ({ client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }), // the perps' list read never answers: no test reads Kalshi
    createMarginFeed: () => ({ setKey: () => undefined, isLive: () => false, stop: () => undefined }) as never, // no test connects to Kalshi's margin feed
    // Nor the perps side's real parts (step 5e-2): the real margin order client would send to Kalshi's production address with the global `fetch`. These
    // stand-ins do no I/O; core-control-perps.test.ts checks the wiring.
    createMarginOrderClient: () => ({}) as never,
    createPerpsReads: () => ({}) as never,
    // The perps cash move (decision 50) sends to Kalshi: a stand-in that sends nothing.
    createPerpsSubaccountTransfer: () => ({ move: async () => ({ kind: 'refused', reason: 'synthetic' }) }),
    createPerpsSide: () => ({
      place: async () => ({ kind: 'refused', reason: 'failed' }),
      close: async () => ({ kind: 'stopped' }),
      positionsIn: async () => [],
      onFill: () => undefined,
      onOrderUpdate: () => undefined,
      onGroupUpdate: () => undefined,
      onFeedState: () => undefined,
      onSaved: () => undefined,
      onHeldKnown: () => undefined,
      onKeysChanged: () => undefined,
      // Nothing of the app's perps rests here: a press's perps sweep ends at once (decision 52's 143a).
      pressSweep: (onDone: () => void) => onDone(),
      stop: () => undefined,
    }),
    // Neither the real order client nor its write queue runs.
    createOrderClient: () => ({ getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }) }) as never,
    createPriorityWriter: () => ({ stop: () => undefined }) as never,
    // Nor the real order group's keeper (it would try to make a group on the stand-in client, and keep timers).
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
    // Nor the real order gateway.
    createGateway: () => {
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
    // Nor the real never-flip guard (it would read Kalshi's portfolio on a stand-in client).
    createFlipGuard: () => ({ afterFill: () => undefined, recheckAll: () => undefined, stop: () => undefined }),
    // Nor the real one-action Close.
    createOneActionClose: () => ({ close: async () => ({ kind: 'flat', fractionLeft: false }), putBack: async () => ({ kind: 'none' }), offered: () => 0, stop: () => undefined }),
    // Nor the real ticket service.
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
    // Nor the real account view.
    createAccountView: () => ({ subscribe: () => () => undefined, stop: () => undefined }),
    // Nor the real shard funding (it would read cash and the exchange's status on a stand-in client).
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
    // Nor the real sweep (it would cancel on a stand-in client).
    createSweep: () => ({ start: () => undefined, nudge: () => undefined, halt: () => undefined, sweeping: () => false, current: () => undefined, stop: () => undefined }),
    // The real account-records reader would start an hourly timer on a stand-in client.
    startAccountRecords: () => ({ start: () => undefined, stop: () => undefined }),
    // Likewise the year-end recorder.
    startYearEnd: () => ({ start: () => undefined, stop: () => undefined }),
    // Likewise the ledger's daily backup schedule (the real one would start a timer on a stand-in ledger).
    startLedgerBackups: () => ({ start: () => undefined, stop: () => undefined }),
    // Likewise the order tracker (the real one would write steps into a stand-in ledger).
    startOrderTracker: () => ({ onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => undefined }),
    // Likewise the order reconciler (the real one would run timers against a stand-in ledger).
    startOrderReconciler: () => ({ start: () => undefined, stop: () => undefined, onLacked: () => undefined, onUpdate: () => undefined, recheck: () => undefined, ready: () => false }),
    // Likewise the fill catch-up (the real one would start a timer on a stand-in ledger and order client).
    startFillCatchUp: () => ({ start: () => undefined, recheck: () => undefined, stop: () => undefined, stats: () => CATCH_UP_STATS }),
  };
}

/** What a harness gives the core besides its parts: main's port, and where the core's exit and log lines go. */
export interface HarnessBase {
  control: FakeControl;
  exit?: (code: number) => void;
  /** The core's log lines are pushed here; without it they are dropped. */
  logs?: string[];
}

/**
 * The core's deps for a wiring test: the fixed start-up values (parent 4242 there, pid 777, no heartbeat), every inert stand-in, and the
 * test's overrides last.
 */
export function coreDeps(base: HarnessBase, over: Partial<CoreDeps> = {}): CoreDeps {
  const logs = base.logs;
  return {
    control: base.control,
    parentPid: 4242,
    exit: base.exit ?? (() => undefined),
    heartbeat: false,
    log: logs ? (line) => logs.push(line) : () => undefined,
    pid: 777,
    parentProbe: () => undefined, // the parent is there
    parentWatchMs: 60_000,
    ...standInParts(),
    ...over,
  };
}
