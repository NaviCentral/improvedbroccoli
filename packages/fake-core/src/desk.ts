/**
 * The Playwright side of the fake core (KaDesk's decision 62): exposes the three bindings the page shim calls, adds the shim as an init script and
 * runs the fake core in the test's Node process. Call `startFakeDesk` before `page.goto`, and `desk.close()` when the test ends (it
 * throws the first error the desk met that wasn't the page going away).
 *
 * It stands in for main's kill switch too (decisions 41 and 43; docs/latch-removal.md, "5c-2 as designed"), as the page sees it, when `killSwitch`
 * is configured. A press (the page's button, `pressKillSwitch()` as the tray or the hotkey, `tripOrderGroup()` as the core's `order-group-tripped`)
 * ends the caps' lift, sets the core stopping (every new order, take and move refused `stopping`; the account view's funding stopped), and walks
 * the state main would broadcast: `{ stopping: true, waitingFor: 'triggers', cause }`, then `cancels`, then `resets` (the core's sweep cancels
 * every one of improvedbroccoli's resting orders as the step from `cancels` ends), each step `killSwitchStepMs` long, then
 * `{ stopping: false, cause, done: { atMs, groupsReset } }`, and the core takes orders again. A press during a press starts over with a new one.
 * `holdKillSwitchAt` holds a press at a step (the STOPPING chip stays), and `releaseKillSwitch` lets it finish. Nothing waits on the owner.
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
  TradingLockState,
} from '@improvedbroccoli/protocol';
import { FakeCore } from './fake-core';
import { FAKE_REFRESH_MS } from './fake-trading';
import { installFakePreload, SHIM_CONNECTED, SHIM_KILL_SWITCH, SHIM_RECEIVE, type LedgerExportCall, type ShimConfig, type ShimControl } from './page-shim';

/** A step of a press of the kill switch: what it waits for (`KillSwitchState.waitingFor`). */
export type FakeKillSwitchStep = NonNullable<KillSwitchState['waitingFor']>;
/** How long each of a press's three steps lasts by default, ms: short, so a press ends soon after it began (a real one takes a few seconds). */
export const FAKE_KILL_STEP_MS = 100;
/** How many order groups a press resets by default (`done.groupsReset`): one on each of the exchange shards 0, 2 and 3. */
export const FAKE_KILL_GROUPS = 3;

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
  /** What `killSwitch.press()` resolves; default true: main took the press, and the desk runs it (see above). False: refused, nothing happens. */
  killSwitchPress?: boolean;
  /** How long each step of a press lasts, ms; default FAKE_KILL_STEP_MS (100). 0: each step ends on the next turn of Node's timers. */
  killSwitchStepMs?: number;
  /** A press stops at this step until `releaseKillSwitch()` (or `holdKillSwitchAt(null)`); default null: no hold. */
  killSwitchHoldAt?: FakeKillSwitchStep | null;
  /** How many order groups a press resets (`done.groupsReset`); default FAKE_KILL_GROUPS (3). */
  killSwitchGroups?: number;
  tradingLock?: TradingLockState | 'unknown' | null;
  pause?: PauseStatus | 'unknown' | null;
  /** Not null: `window.improvedbroccoli.orderGroups` exists, with this status to begin with; default null. */
  orderGroups?: OrderGroupStatus | 'unknown' | null;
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
  /**
   * Sets the kill switch's state in the page directly, as a broadcast of main's would (null: back to unknown). The desk's press builds its next
   * state on it (its `hotkey` and `done` are kept); a press under way goes on, and its next step's state replaces it.
   */
  setKillSwitch(s: KillSwitchState | null): Promise<void>;
  setTradingLock(s: TradingLockState | null): Promise<void>;
  setPause(s: PauseStatus | null): Promise<void>;
  setOrderGroups(s: OrderGroupStatus | null): Promise<void>;
  /**
   * A press of the kill switch from the tray or the hotkey (cause `owner`), as the page's button's press is. Resolves once its first state
   * (stopping, waiting for the triggers) is set in the page. Rejects when `killSwitch` isn't configured.
   */
  pressKillSwitch(): Promise<void>;
  /**
   * An order group tripped: the core's `order-group-tripped`, which runs a press with cause `trip`, or `while-closed` (the start-up check's finding
   * of fills while improvedbroccoli was closed). Resolves and rejects as `pressKillSwitch`.
   */
  tripOrderGroup(why?: 'while-closed'): Promise<void>;
  /**
   * From now, a press stops at this step until released (the STOPPING chip stays, waiting for it): the press under way holds when it reaches it,
   * or at once when it is at that step now; a press past it isn't held. null: no hold, and a press held now goes on.
   */
  holdKillSwitchAt(step: FakeKillSwitchStep | null): void;
  /**
   * Ends the hold (`holdKillSwitchAt(null)`) and resolves once no press is under way and the last state (stopping false, `done`) has been
   * delivered to the page; at once when no press is under way.
   */
  releaseKillSwitch(): Promise<void>;
  /** The kill switch's state as the desk last set it in the page (null: unknown, or not configured). */
  killSwitchState(): KillSwitchState | null;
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
    tradingLock: options.tradingLock ?? null,
    pause: options.pause ?? null,
    orderGroups: options.orderGroups ?? null,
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
  // ---- the kill switch, as main runs it (decision 43): in memory only.
  const killConfigured = options.killSwitch !== undefined && options.killSwitch !== null;
  const stepMs = options.killSwitchStepMs ?? FAKE_KILL_STEP_MS;
  const groupsReset = options.killSwitchGroups ?? FAKE_KILL_GROUPS;
  const now = options.now ?? ((): number => Date.now());
  let holdAt: FakeKillSwitchStep | null = options.killSwitchHoldAt ?? null;
  /** What the page's kill switch holds, as the desk last set it; null: unknown. */
  let killState: KillSwitchState | null =
    !killConfigured || options.killSwitch === 'unknown' ? null : structuredClone(options.killSwitch as KillSwitchState);
  /** The press under way: why it began, its step, and the timer that ends the step (undefined while held). */
  let press: { cause: NonNullable<KillSwitchState['cause']>; step: FakeKillSwitchStep; timer: ReturnType<typeof setTimeout> | undefined } | undefined;
  /** Those waiting for the press under way to end (`releaseKillSwitch`). */
  let pressWaiters: Array<() => void> = [];

  // A call on the page's shim, in order with the core's deliveries (so `flush()` waits for it too); a failure that isn't the page going away
  // is kept for close().
  const onChain = (call: () => Promise<unknown>): Promise<void> => {
    const next = chain.then(async () => {
      if (closed) return;
      try {
        await call();
      } catch (e) {
        note(e);
      }
    });
    chain = next;
    return next;
  };
  const showKillState = (): Promise<void> => {
    const s = killState;
    return onChain(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setKillSwitch(state), s));
  };
  /** The state without the press's own fields: what a new state is built on (`hotkey` and `done` kept). */
  const killBase = (): KillSwitchState => {
    const { waitingFor: _waiting, ...rest } = killState ?? { stopping: false };
    return { ...rest, stopping: false };
  };
  const wakePressWaiters = (): void => {
    const waiters = pressWaiters;
    pressWaiters = [];
    for (const wake of waiters) wake();
  };
  const dropPress = (): void => {
    if (press?.timer !== undefined) clearTimeout(press.timer);
    press = undefined;
    wakePressWaiters();
  };
  /** Arms the timer that ends the press's step, unless the step is held. */
  const schedule = (): void => {
    const p = press;
    if (p === undefined || closed || p.timer !== undefined || holdAt === p.step) return;
    p.timer = setTimeout(() => advance(p), stepMs);
  };
  const advance = (p: NonNullable<typeof press>): void => {
    if (press !== p || closed) return;
    p.timer = undefined;
    if (p.step === 'resets') {
      // Every group reset: main records `done` and sends `kill-over`; the core takes orders again.
      press = undefined;
      core.trading.setStopping(false);
      killState = { ...killBase(), cause: p.cause, done: { atMs: now(), groupsReset } };
      void showKillState();
      wakePressWaiters();
      return;
    }
    if (p.step === 'cancels') {
      // The core's sweep: every one of improvedbroccoli's resting orders cancelled, then its `kill-swept`.
      core.trading.sweep();
      p.step = 'resets';
    } else p.step = 'cancels';
    killState = { ...killBase(), stopping: true, waitingFor: p.step, cause: p.cause };
    void showKillState();
    schedule();
  };
  const startPress = (cause: NonNullable<KillSwitchState['cause']>): Promise<void> => {
    if (!killConfigured) return Promise.reject(new Error("the kill switch is not configured in the fake desk's options"));
    if (closed) return Promise.resolve();
    // A press during a press starts over: the earlier one's step is dropped.
    if (press?.timer !== undefined) clearTimeout(press.timer);
    press = { cause, step: 'triggers', timer: undefined };
    // As main: the caps' lift ends first, then the core is told (`kill`: new orders refused from now), then the state is broadcast.
    void onChain(() => page.evaluate(() => (window as unknown as Shimmed).__improvedbroccoliFake.endCapsLift()));
    core.trading.setStopping(true);
    killState = { ...killBase(), stopping: true, waitingFor: 'triggers', cause };
    const shown = showKillState();
    schedule();
    return shown;
  };

  await page.exposeBinding(SHIM_KILL_SWITCH, () => (killConfigured ? startPress('owner') : undefined));
  await page.addInitScript(installFakePreload, config);

  page.on('close', () => {
    closed = true;
    core.stop();
    dropPress();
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
    setKillSwitch: async (s) => {
      if (killConfigured) killState = s === null ? null : structuredClone(s);
      await onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setKillSwitch(state), s));
    },
    setTradingLock: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setTradingLock(state), s)),
    setPause: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setPause(state), s)),
    setOrderGroups: (s) => onPage(() => page.evaluate((state) => (window as unknown as Shimmed).__improvedbroccoliFake.setOrderGroups(state), s)),
    pressKillSwitch: () => startPress('owner'),
    tripOrderGroup: (why) => startPress(why === 'while-closed' ? 'while-closed' : 'trip'),
    holdKillSwitchAt(step) {
      holdAt = step;
      const p = press;
      if (p === undefined) return;
      if (step !== null && p.step === step && p.timer !== undefined) {
        clearTimeout(p.timer);
        p.timer = undefined;
      }
      schedule();
    },
    async releaseKillSwitch() {
      holdAt = null;
      schedule();
      if (press !== undefined) await new Promise<void>((resolve) => pressWaiters.push(resolve));
      await chain;
    },
    killSwitchState: () => (killState === null ? null : structuredClone(killState)),
    bridgeCalls: async () => (await onPage(() => page.evaluate(() => (window as unknown as Shimmed).__improvedbroccoliFake.calls()))) ?? [],
    ledgerExportCalls: async () =>
      (await onPage(() => page.evaluate(() => (window as unknown as { __improvedbroccoliLedgerExportCalls?: LedgerExportCall[] }).__improvedbroccoliLedgerExportCalls ?? []))) ?? [],
    recordsFileOpens: async () =>
      (await onPage(() => page.evaluate(() => (window as unknown as { __improvedbroccoliRecordsFileOpens?: number }).__improvedbroccoliRecordsFileOpens ?? 0))) ?? 0,
    async close() {
      closed = true;
      core.stop();
      dropPress();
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
