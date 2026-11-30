/**
 * The Playwright side of the fake core (KaDesk's decision 62): exposes the two bindings the page shim calls, adds the shim as an init script and
 * runs the fake core in the test's Node process. Call `startFakeDesk` before `page.goto`, and `desk.close()` when the test ends (it
 * throws the first error the desk met that wasn't the page going away).
 */
import type { Page } from '@playwright/test';
import type {
  CapsLiftState,
  CoreState,
  CoreToUi,
  Environment,
  KeysOutcome,
  KeyStatus,
  KillSwitchState,
  OrderGroupStatus,
  PauseStatus,
  ProductionOrdersState,
  RearmOutcome,
  TradingLockState,
} from '@improvedbroccoli/protocol';
import { FakeCore } from './fake-core';
import { FAKE_REFRESH_MS } from './fake-trading';
import { installFakePreload, SHIM_CONNECTED, SHIM_RECEIVE, type LedgerExportCall, type ShimConfig, type ShimControl } from './page-shim';

export interface FakeDeskOptions {
  environment?: Environment;
  synthetic?: boolean;
  coreState?: CoreState;
  connect?: boolean;
  capsLift?: CapsLiftState | null;
  /** Each of these, when not null, makes its API on `window.improvedbroccoli` (see ShimConfig); default null: absent. */
  keys?: KeyStatus | 'unknown' | null;
  /**
   * What the keys' actions resolve; default null: `{ ok: false, message: 'not in the fake core' }`. An ok outcome first sets the keys' status
   * (listeners hear it). 'unknown' (here and for the four below): the API is there and answers null until a setter sets a state.
   */
  keysOutcome?: KeysOutcome | null;
  killSwitch?: KillSwitchState | 'unknown' | null;
  /** What `killSwitch.press()` resolves; default true. */
  killSwitchPress?: boolean;
  /** Not null: `press()` first sets this kill-switch state (listeners hear it), as a press main carries out would; default null. */
  pressState?: KillSwitchState | null;
  /** What `killSwitch.rearm()` resolves; default null. */
  rearmOutcome?: RearmOutcome | null;
  /** Not null: `rearm()` first sets this kill-switch state (listeners hear it), as a re-arm main carries out would; default null. */
  rearmState?: KillSwitchState | null;
  tradingLock?: TradingLockState | 'unknown' | null;
  pause?: PauseStatus | 'unknown' | null;
  /** Not null: `window.improvedbroccoli.orderGroups` exists, with this status to begin with; default null. */
  orderGroups?: OrderGroupStatus | 'unknown' | null;
  productionOrders?: ProductionOrdersState | 'unknown' | null;
  /** Not null: `window.improvedbroccoli.ledgerExport` exists (Kenning's decision 66), as `ShimConfig.ledgerExport` says; default null. */
  ledgerExport?: ShimConfig['ledgerExport'];
  /** Not null: `window.improvedbroccoli.recordsFile` exists (the records phase's step 4), as `ShimConfig.recordsFile` says; default null. */
  recordsFile?: ShimConfig['recordsFile'];
  now?: () => number;
  /** How long `connect()` waits for the page to report its new port; default 2000 ms. */
  connectTimeoutMs?: number;
  /**
   * How long after a change the ticket's and the account's states are pushed again, as the real core reads again after a place, a cancel or
   * a feed change (TICKET_REFRESH_MS, ACCOUNT_REFRESH_MS); default FAKE_REFRESH_MS (300 ms), so the window's short-lived notes show as they
   * do against the real core. 0 pushes at once.
   */
  refreshMs?: number;
}

export interface FakeDesk {
  readonly core: FakeCore;
  /**
   * A barrier. Resolves when, in this order and repeated until nothing changed: the Node-to-page queue is drained (every batch the core
   * sent was delivered to the page), and the page's `idle()` returned (every message the page sent to the core has been handled by the
   * core, and two further turns of the page's event loop brought no new one). So a click, then `flush()`, then `core.received` holds the
   * messages the click made, and the core's replies to them are in the page. It does not wait for rendering, animation frames or the
   * page's timers: assert on the screen with Playwright's auto-waiting. Throws when it can't settle in 50 rounds.
   */
  flush(): Promise<void>;
  /** A new port, as when the core restarts: resolves once the core has been reset for it and the feed's state delivered. Throws after the timeout. */
  connect(): Promise<void>;
  setCoreState(s: CoreState): Promise<void>;
  setCapsLift(s: CapsLiftState): Promise<void>;
  /** Each of the next five rejects when its API was not configured in the options (a mistake in the test); null: back to unknown. */
  setKeys(s: KeyStatus | null): Promise<void>;
  setKillSwitch(s: KillSwitchState | null): Promise<void>;
  setTradingLock(s: TradingLockState | null): Promise<void>;
  setPause(s: PauseStatus | null): Promise<void>;
  setOrderGroups(s: OrderGroupStatus | null): Promise<void>;
  setProductionOrders(s: ProductionOrdersState | null): Promise<void>;
  /**
   * The bridge actions the page invoked, in order, by name (`ShimControl.calls`): 'keys.bootstrap', 'killSwitch.press', 'quit.request', ... Never their
   * arguments. An empty list once the page has closed.
   */
  bridgeCalls(): Promise<string[]>;
  /** The ledger export bridge's calls, in order (`LedgerExportCall`: no rows, only a row count); empty when it isn't configured or the page has closed. */
  ledgerExportCalls(): Promise<LedgerExportCall[]>;
  /** How many times the page opened the fake `recordsFile` bridge's dialog; 0 when it isn't configured or the page has closed. */
  recordsFileOpens(): Promise<number>;
  /**
   * Stops the core and ends delivery. Throws the first delivery or binding error that wasn't the page going away, and the first fault the
   * fake core caught (`core.faults`, named as the fake core's fault); both when both, the earlier first. Each is thrown once.
   */
  close(): Promise<void>;
}

const FLUSH_ROUNDS = 50;
const goingAway = /closed|context was destroyed|detached/i;

// The functions given to page.evaluate run in the page, serialized: they can't call a helper from this module, so each names the
// shim's control on the window itself.
type Shimmed = { __improvedbroccoliFake: ShimControl };

/**
 * Before `page.goto`: exposes the two bindings, adds the init script, and makes the fake core. Defaults: production, not synthetic, 'ready',
 * connect true, capsLift null.
 */
export async function startFakeDesk(page: Page, options: FakeDeskOptions = {}): Promise<FakeDesk> {
  const config: ShimConfig = {
    environment: options.environment ?? 'production',
    synthetic: options.synthetic ?? false,
    coreState: options.coreState ?? 'ready',
    connect: options.connect ?? true,
    capsLift: options.capsLift ?? null,
    keys: options.keys ?? null,
    keysOutcome: options.keysOutcome ?? null,
    killSwitch: options.killSwitch ?? null,
    killSwitchPress: options.killSwitchPress ?? true,
    pressState: options.pressState ?? null,
    rearmOutcome: options.rearmOutcome ?? null,
    rearmState: options.rearmState ?? null,
    tradingLock: options.tradingLock ?? null,
    pause: options.pause ?? null,
    orderGroups: options.orderGroups ?? null,
    productionOrders: options.productionOrders ?? null,
    ...(options.ledgerExport ? { ledgerExport: options.ledgerExport } : {}),
    ...(options.recordsFile ? { recordsFile: options.recordsFile } : {}),
  };
  const connectTimeoutMs = options.connectTimeoutMs ?? 2000;

  let closed = false;
  let firstError: Error | null = null;
  // The order the first error and the first fault were met in, so close() says which came first; faultsReported is how many of
  // core.faults close() has already thrown.
  let order = 0;
  let errorAt = 0;
  let faultAt: number | null = null;
  let faultsReported = 0;
  const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  // Each queued message carries the port id Node had last seen when the core sent it: the page drops a batch for any other port.
  let currentId: string | null = null;
  let queue: Array<{ id: string; message: CoreToUi }> = [];
  let chain: Promise<void> = Promise.resolve();
  const seenIds = new Set<string>();
  const waiting = new Map<string, () => void>();

  const note = (e: unknown): void => {
    const error = e instanceof Error ? e : new Error(String(e));
    if (closed || goingAway.test(error.message)) return;
    if (firstError === null) {
      firstError = error;
      errorAt = ++order;
    }
  };

  // The core's `send` queues; one promise chain posts each run of messages for one port to the page, in order.
  const drain = (): void => {
    chain = chain.then(async () => {
      while (!closed && queue.length > 0) {
        const id = (queue[0] as { id: string }).id;
        const batch: CoreToUi[] = [];
        while (queue.length > 0 && (queue[0] as { id: string }).id === id) batch.push((queue.shift() as { message: CoreToUi }).message);
        try {
          await page.evaluate(({ ms, port }) => (window as unknown as Shimmed).__improvedbroccoliFake.deliver(ms, port), { ms: batch, port: id });
        } catch (e) {
          note(e);
        }
      }
    });
  };

  const core = new FakeCore({
    send: (message) => {
      // Nothing to deliver to before the page has told its first port.
      if (closed || currentId === null) return;
      queue.push({ id: currentId, message });
      drain();
    },
    refreshMs: options.refreshMs ?? FAKE_REFRESH_MS,
    ...(options.now ? { now: options.now } : {}),
  });

  await page.exposeBinding(SHIM_RECEIVE, (_source, data: unknown) => {
    try {
      core.receive(data);
    } catch (e) {
      note(e);
    }
    if (faultAt === null && core.faults.length > faultsReported) faultAt = ++order;
  });
  await page.exposeBinding(SHIM_CONNECTED, (_source, id: string) => {
    currentId = id;
    seenIds.add(id);
    core.reset();
    waiting.get(id)?.();
  });
  await page.addInitScript(installFakePreload, config);

  page.on('close', () => {
    closed = true;
    core.stop();
    for (const wake of [...waiting.values()]) wake();
  });

  const flush = async (): Promise<void> => {
    for (let round = 0; round < FLUSH_ROUNDS; round++) {
      const seen = chain;
      await seen;
      if (seen !== chain || queue.length > 0) continue;
      if (closed) return;
      try {
        const error = await page.evaluate(async () => {
          const s = (window as unknown as Shimmed).__improvedbroccoliFake;
          await s.idle();
          return s.error();
        });
        if (error !== null) note(new Error(error));
      } catch (e) {
        note(e);
        if (closed || goingAway.test(String(e instanceof Error ? e.message : e))) return;
        throw e;
      }
      // The core's replies to what the page just sent are queued by now; if there are any, deliver them and go round again.
      if (seen === chain && queue.length === 0) return;
    }
    throw new Error(`flush: the core and the page did not settle in ${FLUSH_ROUNDS} rounds`);
  };

  // A call on the page; undefined when the page is going away.
  const onPage = async <T>(call: () => Promise<T>): Promise<T | undefined> => {
    if (closed) return undefined;
    try {
      return await call();
    } catch (e) {
      if (closed || goingAway.test(String(e instanceof Error ? e.message : e))) return undefined;
      throw e;
    }
  };

  return {
    core,
    flush,
    async connect() {
      if (closed) return;
      const mine = await onPage(() => page.evaluate(() => (window as unknown as Shimmed).__improvedbroccoliFake.connect()));
      if (mine === undefined) return;
      if (!seenIds.has(mine)) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            waiting.delete(mine);
            reject(new Error(`connect: the page did not report its new port ${mine} within ${connectTimeoutMs} ms`));
          }, connectTimeoutMs);
          waiting.set(mine, () => {
            clearTimeout(timer);
            waiting.delete(mine);
            resolve();
          });
        });
      }
      await flush();
    },
    setCoreState: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setCoreState(state), s)),
    setCapsLift: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setCapsLift(state), s)),
    setKeys: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setKeys(state), s)),
    setKillSwitch: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setKillSwitch(state), s)),
    setTradingLock: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setTradingLock(state), s)),
    setPause: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setPause(state), s)),
    setOrderGroups: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setOrderGroups(state), s)),
    setProductionOrders: (s) =>
      onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setProductionOrders(state), s)),
    bridgeCalls: async () => (await onPage(() => page.evaluate(() => (window as unknown as Shimmed).__improvedbroccoliFake.calls()))) ?? [],
    ledgerExportCalls: async () =>
      (await onPage(() => page.evaluate(() => (window as unknown as { __improvedbroccoliLedgerExportCalls?: LedgerExportCall[] }).__improvedbroccoliLedgerExportCalls ?? []))) ?? [],
    recordsFileOpens: async () =>
      (await onPage(() => page.evaluate(() => (window as unknown as { __improvedbroccoliRecordsFileOpens?: number }).__improvedbroccoliRecordsFileOpens ?? 0))) ?? 0,
    async close() {
      closed = true;
      core.stop();
      await chain;
      const error = firstError;
      firstError = null;
      const fault: Error | null =
        core.faults.length > faultsReported
          ? new Error(`the fake core's fault: ${describe(core.faults[faultsReported])}`, { cause: core.faults[faultsReported] })
          : null;
      faultsReported = core.faults.length;
      // Both: the earlier first (a fault whose time wasn't seen, raised by a direct call to core.receive, counts as the later).
      const faultFirst = fault !== null && (error === null || (faultAt !== null && faultAt < errorAt));
      faultAt = null;
      if (error && fault) {
        const [first, second] = faultFirst ? [fault, error] : [error, fault];
        throw new Error(`${first.message}; and then: ${second.message}`, { cause: first });
      }
      if (fault) throw fault;
      if (error) throw error;
    },
  };
}
