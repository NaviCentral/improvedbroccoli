/**
 * The kill switch's sweep (GUARDED: the kill switch and the order gateway's neighbour; step 9d-ii, KaDesk's decision 45 points 5 and 6; decisions 41
 * and 43; docs/latch-removal.md, "5c-2 as designed"). While a press of the kill switch is under way (main's `kill`), the core cancels every resting
 * order of improvedbroccoli's, in rounds, until Kalshi's own list, caught up with the sweep's start, shows none of them. That done ends the press's
 * cancels: the core answers main `kill-swept`.
 *
 * - **It runs while a press is under way.** `start()` begins it (its start time `startedAt` is `now()`) and runs a round at once; a start while one
 *   is under way does nothing. It ends when a round finds nothing left (done), when `stopping()` turns false (the press ended: it says so once and
 *   arms nothing), or at `stop()`. `halt()` is the press ended as the core hears it: it clears the armed timer, says the press-ended line once and
 *   lets a round under way finish without a step, a line or a timer; unlike `stop()` it doesn't end the sweep for good, and the next `start()`
 *   begins a fresh one (a new start time, the batch size from `batchSize()` again), whose first round runs once a halted round still under way
 *   has ended. `nudge()` runs the armed round now (the quit's retry).
 * - **A round** reads the store's open orders of improvedbroccoli's (source `improvedbroccoli`), then Kalshi's resting list (`SWEEP_PAGES` pages of
 *   1000). KaDesk's decision 57 point 1: the sweep is limited to the trading account, which `account()` gives at each round. An
 *   account of 1 to 63 is named as `subaccount` in the list read; account 0 (the primary, or a run whose main named none while a restricted
 *   key is held) and anything else, as when no account is set, read every subaccount, as before 12b, so the group and ID matching sees every
 *   such order. The restricted trading key can't cancel in another account, so when the account is an integer 0 to 63 the store-derived targets
 *   (below) are only the rows whose `subaccount` is that account, so a stale row of another account can't keep the sweep from finishing (a batch
 *   entry names no subaccount: Kalshi refuses the whole batch when one names another). The targets are the listed orders whose client order ID is one of the store's keys or whose
 *   order ID is one of the store's; one whose `orderGroupId` is one of the order groups main holds (`groupIds()`; a throw counts as none); one
 *   whose client order ID is a lower-case UUID that the store holds as improvedbroccoli's (read with `ledger.getOrder`, ended rows included, so an order
 *   the store wrongly ended is still found; a read that fails makes the round not done); and the store's orders of improvedbroccoli's in the trading
 *   account (any account when none is set) in state `accepted` or `cancel-asked` with an order ID that the list doesn't show (Kalshi's reads lag
 *   its writes). An order Kalshi lists that isn't improvedbroccoli's is never a target (KaDesk's decision 15 point 6). A row `committed` or `unknown`
 *   in any account still holds `done` back: the order lookup settles it in its own account and a later round cancels it.
 * - **The cancels** go in batches of `batchSize()` entries, each with its market, at the `kill` priority; `stopping()` is read before every
 *   batch. A `canceled` entry writes the cancel's step; a `not-found` one is checked with `getOrder` (canceled or executed writes that step and
 *   counts the order gone; resting, not found or a failed read proves nothing, so it stays for the next round); a refused or unknown entry
 *   stays for the next round. A batch refused whole for a reason about the batch itself (`SPLIT_ON`: its size, or one odd entry) halves the
 *   batch size for the rest of this sweep (down to 1) and its entries are sent again in the smaller batches in the same round (Kalshi's batch
 *   limit is unverified, and one odd entry must not hold the rest back); at size 1 an entry still refused stays for the next round. Any other
 *   refusal (a pause, a rate limit, a missing key), or a batch unknown or thrown, stays whole for the next round. The order client gives up after 3 attempts, so the rounds
 *   are the loop.
 * - **Done** only when the list was complete; Kalshi's `user_data_timestamp` (read before the list) is at or after the start plus the clock
 *   offset plus `SWEEP_CAUGHT_UP_MARGIN_MS` (an offset not measured, or a read that fails, isn't caught up); the list shows none of improvedbroccoli's
 *   orders; every target of the round was cancelled or proved gone; and the store holds none of improvedbroccoli's in state `committed` or `unknown`
 *   (one may still land: the lookup settles it and a later round cancels it). Otherwise the next round is armed: 1 s, doubling to 30 s. A sweep
 *   done calls `onDone(startedAt)` once, with its start time, after it has ended (`sweeping()` false, `current()` undefined), so a `start()` from
 *   inside it begins a fresh sweep with a new start time: only a sweep that began after the newest `kill` counts, so the core starts one when
 *   the newest `kill` came after that start time. A throw from it harms nothing. It isn't called for a sweep ended by `halt()`, `stop()`,
 *   `stopping()` turning false or a round that couldn't be armed.
 * - **The quit** (KaDesk's decision 45 point 6) calls `nudge()`, then waits on `current()` for up to `QUIT_WAIT_MS` before the gateway and the write queue stop.
 * - **Lines** are fixed phrases with counts only, never a key, an ID, a ticker or Kalshi's text. The lines are: `nothing of improvedbroccoli's rests` (done),
 *   `the press ended, so the sweep stopped`, `the next round could not be armed, so the sweep stopped`, the round line (`N of improvedbroccoli's orders
 *   cancelled, M still to cancel or check[ (K not found on Kalshi)]; again in S s`, with K the count of targets both the cancel and Get Order
 *   found absent) and, for a round with no targets that isn't done only because Kalshi's portfolio hadn't caught up or the resting list wasn't
 *   read whole (none of the store's orders unsettled), the waiting line (`nothing left to cancel; waiting for Kalshi's lists to catch up; again in
 *   S s`). A round or waiting line is said only when what it would say differs from the last one said in this sweep (the same waiting line twice
 *   in a row is said once). Nothing here throws: a round that throws counts as failed and the next round is armed.
 */
import type { BatchCancelOutcome, BatchCancelResult, KalshiOrder, OrderClient, OrderRead, OrdersRead } from '../kalshi/orders';
import { LOWER_UUID } from '../ledger/order-events';
import { stepsFromBatchCancel, stepsFromOrderRead } from '../ledger/order-steps';
import type { CommittedOrder, OrderStepInput } from '../ledger/types';

export const SWEEP_RETRY_FIRST_MS = 1_000;
export const SWEEP_RETRY_CAP_MS = 30_000;
export const SWEEP_CAUGHT_UP_MARGIN_MS = 2_000;
/** The resting list's pages of 1000 a round reads at most. */
export const SWEEP_PAGES = 20;
/** KaDesk's decision 45 point 6: how long the quit waits for a round. */
export const QUIT_WAIT_MS = 2_000;

const PAGE_LIMIT = 1000;
const PREFIX = 'kill switch: sweep: ';
const DONE = `${PREFIX}nothing of improvedbroccoli's rests`;
const PRESS_ENDED = `${PREFIX}the press ended, so the sweep stopped`;
const NOT_ARMED = `${PREFIX}the next round could not be armed, so the sweep stopped`;

export interface SweepOptions {
  orders: Pick<OrderClient, 'batchCancel' | 'getOrder' | 'getOrders'>;
  ledger: {
    openOrders(): Promise<CommittedOrder[]>;
    /** One row by its key, ended rows included (undefined when the store holds none). */
    getOrder(orderKey: string): Promise<CommittedOrder | undefined>;
  };
  /** The order groups main holds; a throw counts as none. */
  groupIds: () => readonly string[];
  /**
   * The trading account (KaDesk's decision 57 point 1), asked at each round: the resting list is read for it when it is an integer 1 to 63, else (0 included)
   * for every subaccount; when it is an integer 0 to 63 the store-derived targets are only the rows of that subaccount. A throw counts as undefined.
   */
  account: () => number | undefined;
  /** The order tracker's `record`: the steps Kalshi's answers prove. */
  record: (steps: readonly OrderStepInput[]) => void;
  /** Kalshi's user_data_timestamp, Unix ms; may reject. */
  userDataTimestamp: () => Promise<number>;
  /** Kalshi's clock less the PC's, ms; undefined until measured. */
  offsetMs: () => number | undefined;
  /** Entries a batch may hold: half the write bucket (the core passes floor(writer.capacity() / CANCEL_COST), at least 1). */
  batchSize: () => number;
  /** Whether a press of the kill switch is under way now (anything but a plain false is stopping; a throw is stopping). */
  stopping: () => boolean;
  /**
   * Called once when a sweep ends done (a round found nothing left), with its start time (`now()` at `start()`), after the sweep has ended:
   * `sweeping()` is false and `current()` undefined, so a `start()` from inside it begins a fresh sweep. A throw harms nothing. Not called for a
   * sweep ended by `halt()`, `stop()`, `stopping()` turning false or a round that couldn't be armed.
   */
  onDone?: (startedAtMs: number) => void;
  log: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface Sweep {
  /** A press is under way: sweep now, unless a sweep is under way. Never throws. */
  start(): void;
  /** Whether a sweep is under way (a round running or the next one armed). */
  sweeping(): boolean;
  /** The round under way, for the quit to wait on (resolves when it ends, never rejects); undefined when none runs. */
  current(): Promise<void> | undefined;
  /** Ends it: no round, timer or step after this. Idempotent. */
  stop(): void;
  /** When the next round is armed and none runs: clears the timer and runs the round now. Otherwise nothing. Never throws. */
  nudge(): void;
  /**
   * The press ended: clears the armed timer, says the press-ended line once, and lets a round under way finish without arming another. The next
   * `start()` begins a fresh sweep, whose first round runs once a halted round still under way has ended. Unlike `stop()`, it doesn't end the
   * sweep for good. Never throws.
   */
  halt(): void;
}

interface Target {
  orderId: string;
  marketTicker: string;
  /** The store's key of the order, when the store holds it. */
  key?: string;
}

type RoundOutcome =
  | { kind: 'cut' } // stopped meanwhile: nothing more is done
  | { kind: 'press-ended' }
  | { kind: 'failed' }
  | { kind: 'ran'; done: boolean; cancelled: number; pending: number; absent: number; waiting: boolean };

/** A whole-batch refusal that is a pause: the batch stays for the next round, it is not split. */
/**
 * The whole-batch refusals that are about the batch itself (its size or one odd entry), so a smaller batch may go: only these split it. A rate
 * limit, a missing key, a pause and the like say nothing about the batch, and the entries simply wait for the next round (the re-check's finding).
 */
const SPLIT_ON: ReadonlySet<string> = new Set(['bad-request', 'too-large', 'too_many_orders_in_batch', 'invalid_parameters', 'invalid_order', 'other']);

export function createSweep(o: SweepOptions): Sweep {
  const now = o.now ?? Date.now;
  const defaultSetTimer = (fn: () => void, ms: number): unknown => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  };
  const setTimer = o.setTimer ?? defaultSetTimer;
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  let stopped = false;
  let active = false;
  let startedAt = 0;
  let delayMs = SWEEP_RETRY_FIRST_MS;
  let timer: unknown;
  let hasTimer = false;
  let running: Promise<void> | undefined;
  /** Counts up at each `halt()`: a round of an earlier sweep sees it changed and ends without a step, a line or a timer. */
  let epoch = 0;
  /** The batch size this sweep was halved to by whole-batch refusals (undefined: `batchSize()` as it is). */
  let sizeCap: number | undefined;
  /** The counts of the last round line of this sweep. */
  let lastCounts: string | undefined;

  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost
    }
  };
  /** Anything but a plain false is stopping. */
  const stoppingNow = (): boolean => {
    try {
      return o.stopping() !== false;
    } catch {
      return true;
    }
  };
  const batchLimit = (): number => {
    try {
      const n = o.batchSize();
      return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
    } catch {
      return 1;
    }
  };
  const write = (key: string | undefined, steps: readonly OrderStepInput[]): void => {
    if (key === undefined || steps.length === 0) return;
    try {
      o.record(steps);
    } catch {
      // the answer stands; the next round finds the order again if the store still holds it open
    }
  };

  /**
   * `not-found` proves nothing alone: Kalshi's own read of the order decides. `gone` when the order is proved gone, `absent` when Kalshi's read
   * doesn't find it either (it proves nothing), else `no`.
   */
  const proveGone = async (t: Target, cut: () => boolean): Promise<'gone' | 'absent' | 'no'> => {
    let read: OrderRead;
    try {
      read = await o.orders.getOrder(t.orderId);
    } catch {
      return 'no';
    }
    if (cut()) return 'no';
    if (read.kind === 'not-found') return 'absent';
    if (read.kind !== 'ok') return 'no';
    const order = read.order;
    if (order.status !== 'canceled' && order.status !== 'executed') return 'no';
    write(t.key, t.key === undefined ? [] : stepsFromOrderRead(t.key, order, now()));
    return 'gone';
  };

  const round = async (): Promise<RoundOutcome> => {
    if (!stoppingNow()) return { kind: 'press-ended' };
    const myEpoch = epoch;
    /** Stopped for good, or halted (and maybe started again) meanwhile: nothing more is done. */
    const cut = (): boolean => stopped || epoch !== myEpoch;

    // improvedbroccoli's own orders from the store.
    let open: CommittedOrder[];
    try {
      open = await o.ledger.openOrders();
    } catch {
      return { kind: 'failed' };
    }
    if (cut()) return { kind: 'cut' };
    if (!Array.isArray(open)) return { kind: 'failed' };
    const mine = open.filter((held) => held.source === 'improvedbroccoli');
    const byKey = new Map<string, CommittedOrder>();
    const byId = new Map<string, CommittedOrder>();
    for (const held of mine) {
      byKey.set(held.orderKey, held);
      if (typeof held.orderId === 'string' && held.orderId !== '' && !byId.has(held.orderId)) byId.set(held.orderId, held);
    }
    // The order groups main holds (a throw counts as none).
    const groups = new Set<string>();
    try {
      const ids = o.groupIds();
      if (Array.isArray(ids)) for (const g of ids as unknown[]) if (typeof g === 'string' && g !== '') groups.add(g);
    } catch {
      groups.clear();
    }

    // Kalshi's clock first: the list read after it is at least as fresh.
    let caughtUp = false;
    let offset: number | undefined;
    try {
      offset = o.offsetMs();
    } catch {
      offset = undefined;
    }
    if (typeof offset === 'number' && Number.isFinite(offset)) {
      try {
        const ts = await o.userDataTimestamp();
        caughtUp = typeof ts === 'number' && Number.isFinite(ts) && ts >= startedAt + offset + SWEEP_CAUGHT_UP_MARGIN_MS;
      } catch {
        caughtUp = false;
      }
      if (cut()) return { kind: 'cut' };
    }

    // The trading account, asked once for the round: an integer 0 to 63 limits the store's targets to its rows, and 1 to 63 is named in the list
    // read (0 and anything else read every subaccount).
    let account: number | undefined;
    try {
      const a: unknown = o.account();
      account = typeof a === 'number' && Number.isInteger(a) && a >= 0 && a <= 63 ? a : undefined;
    } catch {
      account = undefined;
    }

    // Kalshi's resting list, every page.
    let complete = true;
    const listed = new Map<string, { order: KalshiOrder; key?: string }>();
    /** Whether the store holds a client order ID as improvedbroccoli's (ended rows included), once each. */
    const keptAsImprovedbroccolis = new Map<string, boolean>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= SWEEP_PAGES) {
        complete = false;
        break;
      }
      let read: OrdersRead;
      try {
        read = await o.orders.getOrders(
          account === undefined || account === 0
            ? { status: 'resting', limit: PAGE_LIMIT, cursor }
            : { status: 'resting', limit: PAGE_LIMIT, cursor, subaccount: account },
        );
      } catch {
        complete = false;
        break;
      }
      if (cut()) return { kind: 'cut' };
      if (read.kind !== 'ok' || !Array.isArray(read.orders)) {
        complete = false;
        break;
      }
      if (read.skipped > 0) complete = false;
      for (const order of read.orders) {
        if (order.status !== 'resting') continue;
        const heldRow = byId.get(order.orderId) ?? byKey.get(order.clientOrderId);
        if (heldRow !== undefined) {
          listed.set(order.orderId, { order, key: heldRow.orderKey });
        } else if (typeof order.orderGroupId === 'string' && groups.has(order.orderGroupId)) {
          listed.set(order.orderId, { order });
        } else if (typeof order.clientOrderId === 'string' && LOWER_UUID.test(order.clientOrderId)) {
          // Not matched yet: the store may hold the key as improvedbroccoli's though it ended the row (or the open read missed it).
          let kept = keptAsImprovedbroccolis.get(order.clientOrderId);
          if (kept === undefined) {
            try {
              const row = await o.ledger.getOrder(order.clientOrderId);
              kept = row !== undefined && row !== null && row.source === 'improvedbroccoli';
            } catch {
              kept = false;
              complete = false; // a read that failed proves nothing: the round is not done
            }
            if (cut()) return { kind: 'cut' };
            keptAsImprovedbroccolis.set(order.clientOrderId, kept);
          }
          // The row is ended, so no step is written for it: the cancel is what counts.
          if (kept) listed.set(order.orderId, { order });
        }
      }
      if (typeof read.cursor !== 'string') {
        complete = false;
        break;
      }
      if (read.cursor === '') break;
      if (seen.has(read.cursor)) {
        complete = false;
        break;
      }
      seen.add(read.cursor);
      cursor = read.cursor;
    }
    // A read that threw leaves the loop with no look at a stop or a halt meanwhile (a failed answer had its look): nothing more is done then.
    if (cut()) return { kind: 'cut' };

    // The targets, once each.
    const targets = new Map<string, Target>();
    for (const { order, key } of listed.values()) {
      targets.set(order.orderId, { orderId: order.orderId, marketTicker: order.ticker, key });
    }
    for (const held of mine) {
      if (typeof held.orderId !== 'string' || held.orderId === '') continue;
      if (held.state !== 'accepted' && held.state !== 'cancel-asked') continue;
      // The trading key can't cancel in another account (its batch would be refused whole): only the trading account's rows are targets.
      if (account !== undefined && held.subaccount !== account) continue;
      if (typeof held.ticker !== 'string' || held.ticker === '') continue;
      if (targets.has(held.orderId)) continue;
      targets.set(held.orderId, { orderId: held.orderId, marketTicker: held.ticker, key: held.orderKey });
    }

    // The cancels.
    const gone = new Set<string>();
    let absent = 0;
    const queue = [...targets.values()];
    while (queue.length > 0) {
      if (!stoppingNow()) return { kind: 'press-ended' };
      const limit = batchLimit();
      const size = sizeCap === undefined ? limit : Math.min(sizeCap, limit);
      const batch = queue.splice(0, size);
      let outcome: BatchCancelOutcome | undefined;
      try {
        outcome = await o.orders.batchCancel(
          batch.map((t) => ({ orderId: t.orderId, marketTicker: t.marketTicker })),
          'kill',
        );
      } catch {
        outcome = undefined;
      }
      if (cut()) return { kind: 'cut' };
      if (outcome !== undefined && outcome.kind === 'refused' && SPLIT_ON.has(outcome.code) && batch.length > 1) {
        // Refused whole, for the batch itself: halve the size for the rest of this sweep and send these entries again in smaller batches.
        sizeCap = Math.max(1, Math.floor(Math.min(size, batch.length) / 2));
        queue.unshift(...batch);
        continue;
      }
      if (outcome === undefined || outcome.kind !== 'done' || !Array.isArray(outcome.results)) continue; // the whole batch stays
      const results = new Map<string, BatchCancelResult>();
      for (const r of outcome.results) if (!results.has(r.orderId)) results.set(r.orderId, r);
      for (const t of batch) {
        const r = results.get(t.orderId);
        if (r === undefined) continue;
        if (r.kind === 'canceled') {
          write(t.key, t.key === undefined ? [] : stepsFromBatchCancel(t.key, r, now()));
          gone.add(t.orderId);
        } else if (r.kind === 'not-found') {
          const proved = await proveGone(t, cut);
          if (cut()) return { kind: 'cut' };
          if (proved === 'gone') gone.add(t.orderId);
          else if (proved === 'absent') absent++;
        }
        // refused and unknown: it stays for the next round
      }
    }

    const pending = targets.size - gone.size;
    const unsettled = mine.some((held) => held.state === 'committed' || held.state === 'unknown');
    const done = complete && caughtUp && listed.size === 0 && pending === 0 && !unsettled;
    // Nothing to cancel or check, and none of the store's orders unsettled: what keeps it from done is only Kalshi's lists (not caught up, or the
    // resting list not read whole).
    const waiting = !done && targets.size === 0 && !unsettled;
    return { kind: 'ran', done, cancelled: gone.size, pending, absent, waiting };
  };

  const end = (): void => {
    active = false;
  };

  /** Arms the next round; false when no timer could be set. */
  const arm = (ms: number): boolean => {
    const setters = o.setTimer === undefined ? [setTimer] : [setTimer, defaultSetTimer];
    for (const set of setters) {
      try {
        timer = set(onTimer, ms);
        hasTimer = true;
        return true;
      } catch {
        // try the next way
      }
    }
    return false;
  };

  const onTimer = (): void => {
    hasTimer = false;
    timer = undefined;
    try {
      runRound();
    } catch {
      // a timer callback never throws
    }
  };

  const runRound = (): void => {
    if (stopped || !active || running !== undefined) return;
    const startEpoch = epoch;
    const p: Promise<void> = (async (): Promise<void> => {
      let outcome: RoundOutcome;
      try {
        outcome = await round();
      } catch {
        outcome = { kind: 'failed' };
      }
      running = undefined;
      if (stopped) return;
      if (epoch !== startEpoch) {
        // Halted meanwhile: this round's sweep is over. A sweep started since had no round of its own while this one ran, so it gets one now.
        if (active) runRound();
        return;
      }
      if (outcome.kind === 'cut') return;
      if (outcome.kind === 'press-ended') {
        end();
        log(PRESS_ENDED);
        return;
      }
      if (outcome.kind === 'ran' && outcome.done) {
        const doneStartedAt = startedAt;
        end();
        log(DONE);
        // After the sweep has ended (not sweeping, no round under way), so a start from inside it begins a fresh sweep.
        if (o.onDone === undefined) return;
        try {
          o.onDone(doneStartedAt);
        } catch {
          // a throwing onDone harms nothing
        }
        return;
      }
      if (!stoppingNow()) {
        end();
        log(PRESS_ENDED);
        return;
      }
      const cancelled = outcome.kind === 'ran' ? outcome.cancelled : 0;
      const pending = outcome.kind === 'ran' ? outcome.pending : 0;
      const absent = outcome.kind === 'ran' ? outcome.absent : 0;
      const ms = delayMs;
      delayMs = Math.min(delayMs * 2, SWEEP_RETRY_CAP_MS);
      // Said only when what it would say differs from the last round's line of this sweep.
      const waiting = outcome.kind === 'ran' && outcome.waiting;
      const counts = waiting ? 'waiting' : `${cancelled}/${pending}/${absent}`;
      if (counts !== lastCounts) {
        lastCounts = counts;
        if (waiting) {
          log(`${PREFIX}nothing left to cancel; waiting for Kalshi's lists to catch up; again in ${ms / 1000} s`);
        } else {
          const notFound = absent > 0 ? ` (${absent} not found on Kalshi)` : '';
          log(`${PREFIX}${cancelled} of improvedbroccoli's orders cancelled, ${pending} still to cancel or check${notFound}; again in ${ms / 1000} s`);
        }
      }
      if (stopped) return;
      if (!arm(ms)) {
        end();
        log(NOT_ARMED);
      }
    })().catch(() => undefined);
    running = p;
  };

  return {
    start(): void {
      try {
        if (stopped || active) return;
        active = true;
        startedAt = now();
        delayMs = SWEEP_RETRY_FIRST_MS;
        sizeCap = undefined;
        lastCounts = undefined;
        runRound();
      } catch {
        // never throws; a start that failed leaves no sweep under way
        active = false;
      }
    },
    sweeping(): boolean {
      return !stopped && active;
    },
    current(): Promise<void> | undefined {
      return stopped ? undefined : running;
    },
    stop(): void {
      stopped = true;
      active = false;
      if (hasTimer) {
        hasTimer = false;
        try {
          clearTimer(timer);
        } catch {
          // a timer that fires later finds the sweep stopped
        }
        timer = undefined;
      }
    },
    nudge(): void {
      try {
        if (stopped || !active || running !== undefined || !hasTimer) return;
        const handle = timer;
        hasTimer = false;
        timer = undefined;
        try {
          clearTimer(handle);
        } catch {
          // a timer that fires later finds a round under way or the sweep ended
        }
        runRound();
      } catch {
        // never throws
      }
    },
    halt(): void {
      try {
        if (stopped || !active) return;
        active = false;
        epoch++;
        if (hasTimer) {
          hasTimer = false;
          try {
            clearTimer(timer);
          } catch {
            // a timer that fires later finds no sweep under way
          }
          timer = undefined;
        }
        log(PRESS_ENDED);
      } catch {
        // never throws
      }
    },
  };
}
