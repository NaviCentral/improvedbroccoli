/**
 * Checks the day's orders against Kalshi (step 7b-ii; KaDesk's decision 24 point 4, KaDesk's decision 26 points 1 and 2), so the day's cost counts every
 * order of the day and the store's open orders are caught up with what Kalshi reports.
 *
 * **The check** (a while after start, again after every start of the private feed's order stream, every message it missed and every
 * step the order tracker dropped, and every minute until it succeeds; rounds asked for that way start at least 2 s apart):
 *  1. Kalshi's orders from a minute before local midnight (`GET /portfolio/orders?min_ts=<Unix seconds>`, every subaccount, every
 *     page); if Kalshi's historical cutoff for orders is after local midnight, also `GET /historical/orders` from then (an order canceled
 *     or executed before the cutoff is only there). A page with an order that can't be read, a cursor that comes again, or more pages
 *     than the limit fails the check. Kalshi's docs don't say whether `min_ts` filters by creation or last update, in what unit, or
 *     whether it is strict (unverified, 2026-11-18): either way the list holds every order created today, and orders created before local
 *     midnight are told apart by their own creation time.
 *  2. Each order listed is settled: the store's order for its Kalshi order ID, whatever its key, else the one its key names (its
 *     client order ID, or `kalshi:<order ID>`), gets the step Kalshi reports (order-steps.ts `stepsFromOrderRead`), through the order
 *     tracker so it stays in order with the feed's steps. A client order ID the store holds for another Kalshi order (a reused one) is
 *     kept apart under `kalshi:<order ID>`. An order the store lacks and created today is added (KaDesk's decision 26 point 1) as source `kalshi`
 *     (its subaccount as Kalshi gives it, else 0; the day's cost counts each order under its own subaccount, KaDesk's decision 58 point 1), at its maximum cost and fee (order-cost.ts,
 *     the fee from the order's creation on, from order-fee.ts), dated by its creation (no later than now), and then gets its step. One
 *     created before local midnight is left: it is not the day's. One that can't be priced (its fee) or recorded (a price or count the
 *     store can't take) is kept as lacking, with a line, and tried again at the next round ("The rounds", below). A failure (a read or a
 *     write) doesn't stop the
 *     others; it fails the check at the end.
 *  3. Each order the store holds as open and the list doesn't name is read by its Kalshi order ID and gets the step Kalshi reports (this
 *     catches up the steps a shutdown dropped); one not found is left to the gateway's lookup (step 9), and one with no Kalshi order ID
 *     (committed but never sent) too.
 * **During a run** the order tracker hands over any step for an order the store doesn't hold (`onLacked`): the order is read by its
 * Kalshi order ID and settled the same way, and the feed's own steps for it are written after the read's (a read can lag the feed).
 *
 * **An order changed on Kalshi** (KaDesk's decision 28; step 7b-iii): every read of an order (the check's list, an order known to lack, an open
 * order caught up) and every private-feed update of one (`onUpdate`) is noted at once: the largest price paid at its limit and the
 * largest count seen for it (a count is the larger of Kalshi's initial count and its filled plus remaining count). For an order the store
 * holds, that is compared with what the store counts for it, read again each time: its largest price paid, its largest count, and its
 * counted cost against the two multiplied. More is re-priced at the largest of each (what is seen and what the store holds), with the fee
 * from the order's commit on (order-cost.ts), and written as an `amended` row through the tracker; the store then counts the order at its
 * largest. A feed update is compared at once (its fee read fresh), the others in their round (the round's fee reads); one order's
 * comparisons run one at a time. One that can't be priced or recorded is kept, with its line, and tried again at the next round. An order
 * still to add is compared once it is added; one that isn't the day's and isn't held is forgotten. A held order from an earlier day is
 * compared too; a raise counts against the day it is counted (KaDesk's decision 28 point 2: the day the row is written), never before the
 * order's own day.
 *
 * **What its fills have cost** (step 7b-iv; KaDesk's decision 28 point 3): Kalshi's order reads and the private feed's updates give what an order's
 * fills have cost and the fees charged on them. A YES buy is counted at least at that cost plus its remaining count at its limit (a NO
 * buy's or a sell's fill cost may be in YES terms, which Kalshi's docs don't say: a production check settles it first), and every order
 * at those fees plus the most fee the remaining count can still pay: so fills at a price improvedbroccoli never saw (placed, partly filled and
 * lowered while it was closed) are counted. A part Kalshi doesn't give is unknown, and the floor then counts only what it does give; a
 * fill cost above $1 a contract filled is taken as unreadable.
 * **An order Kalshi's read can't find yet** (KaDesk's decision 29): the private feed reports a new order before Kalshi's single-order read has it,
 * so an order known to lack whose read finds nothing (or fails) is added from the feed's latest update of it, when the update gives its
 * creation time (else the next round reads it again); its later updates are compared as they come, and Kalshi's reads at the next check
 * (a start, a restart or miss of the order stream, a dropped step) confirm it.
 *
 * **The rounds.** The check runs `firstDelayMs` after start and, until it has succeeded, every `retryMs` (and at once, at most every
 * `MIN_ROUND_GAP_MS`, when asked). Once it has, a round that leaves an order known to lack, or a change still to price, brings the next one
 * `waitingRetryMs` later (5 s, KaDesk's decision 38 point 3: the gateway refuses every order meanwhile; never longer than `retryMs`). While the same
 * orders keep waiting, round after round, the wait doubles, up to `retryMs` (5, 10, 20, 40, then 60 s: KaDesk's decision 39), so an order that can never
 * be counted isn't read every 5 s for hours. Only a round its timer started, and that got past the ledger's readiness check, counts; a round
 * asked for by an event (a step, a rerun) doesn't. It starts again at `waitingRetryMs` when the orders waiting change (a request between
 * rounds for a changed set gets `waitingRetryMs` at once, and starts its count), when none wait, and at a `recheck`. A sooner round replaces a later timer, judged on a monotonic clock (`monotonicNow`), so a clock change or a sleep can't swap them.
 *
 * **Ready** (`ready()`, for the gateway, step 9) only while the check has succeeded since the order stream last started, no order is
 * known to lack, no change is being compared or waits to be priced, the tracker holds no step still to write, and the private feed is
 * live (an order placed elsewhere meanwhile would be missed). A failed step is tried again; nothing is assumed. Each order is settled with the time it is settled at (its day, and whether it
 * is the day's), so a check that runs across local midnight dates each order by the day it is settled in. Lines are fixed phrases; the only
 * numbers are counts.
 */
import type { ExactDecimal } from '../kalshi/decimal';
import type { KalshiOrder, OrderClient, OrdersRead } from '../kalshi/orders';
import type { PrivateOrderUpdate } from '../live/private-messages';
import { maxOrderCost, maxOrderFee, paidLimit, worstFeePrice } from './order-cost';
import { BAD_ORDER, MAX_COUNT, MAX_MONEY } from './order-events';
import type { MarketFee } from './order-fee';
import { orderKeyOf, stepsFromOrderRead } from './order-steps';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from './types';

/** The part of the ledger service the reconciler uses. */
export type ReconcilerLedger = {
  isReady(): boolean;
  getOrder(orderKey: string): Promise<CommittedOrder | undefined>;
  orderKeyFor(orderId: string): Promise<string | undefined>;
  commitOrder(input: OrderCommitInput): Promise<OrderCommitResult>;
  openOrders(): Promise<CommittedOrder[]>;
};

export type ReconcilerOrders = Pick<OrderClient, 'getOrders' | 'getOrder' | 'getHistoricalOrders' | 'historicalCutoff'>;

/** Where the steps go (the order tracker), so they are written in order with the feed's; `pending` counts those still to write. */
export type ReconcilerSteps = { record(steps: readonly OrderStepInput[]): void; pending(): number };

export interface OrderReconcilerOptions {
  ledger: ReconcilerLedger;
  orders: ReconcilerOrders;
  steps: ReconcilerSteps;
  /** A market's event and fees (order-fee.ts `feeOfMarket` on the REST client); read once a round per market. */
  feeOf: (ticker: string) => Promise<MarketFee | undefined>;
  /** Whether the private feed is live now (its order updates reach the tracker). */
  feedLive: () => boolean;
  log: (line: string) => void;
  now?: () => number;
  /** The first check after start (default 30 s), and the wait before trying again (default 60 s). */
  firstDelayMs?: number;
  retryMs?: number;
  /**
   * Once the check has succeeded, the wait before the next round while an order waits to be added or priced (default 5 s; never longer
   * than `retryMs`; a value that isn't a positive finite number is taken as the default).
   */
  waitingRetryMs?: number;
  /** A clock that never steps back, for when the next round is due (default `performance.now()`). */
  monotonicNow?: () => number;
  /** Pages per list (default 200, each of up to 1,000 orders). */
  maxPages?: number;
  /** The local date (`YYYY-MM-DD`) of an instant, and the local midnight that starts its day: the PC's time zone by default. */
  localDate?: (ms: number) => string;
  localMidnight?: (ms: number) => number;
}

export const DEFAULT_FIRST_DELAY_MS = 30_000;
export const DEFAULT_RETRY_MS = 60_000;
/** KaDesk's decision 38 point 3: while an order waits to be added or priced (and the check has succeeded), the next round comes this soon. */
export const DEFAULT_WAITING_RETRY_MS = 5_000;
export const DEFAULT_MAX_PAGES = 200;
/** The lists are read from this many seconds before local midnight (whether `min_ts` is strict isn't documented). */
export const MIN_TS_MARGIN_S = 60;
/** The feed's steps kept for one order known to lack (the newest). */
export const MAX_KEPT_STEPS = 20;
/** Kalshi order IDs remembered as not the day's, so their updates aren't read again (the set starts over when full). */
export const MAX_OLD_IDS = 10_000;
/** Rounds asked for by `onLacked` and `recheck` start at least this far apart (a burst of missed messages reads the orders once). */
export const MIN_ROUND_GAP_MS = 2_000;
/**
 * The most orders whose largest price and count are kept, seen (`seen`) and counted (`known`, so a feed update that raises neither isn't
 * compared with the store), and whose latest feed update is kept to add them from (`lastUpdates`, KaDesk's decision 29); each map starts over when
 * full (`seen` and `lastUpdates` keep the orders still in work).
 */
export const MAX_KNOWN_IDS = 10_000;
/** The most times one comparison starts over because more was seen of the order while it ran; past that the change waits for the next round. */
export const MAX_PASSES = 10;
const DOLLAR = 10_000;
const LINE_EVERY_MS = 600_000;

const CHECK_FAILED = "ledger: today's orders on Kalshi could not be checked yet; trying again";
const UNPRICED = 'ledger: an order placed elsewhere could not be priced (its fee is unknown); no new order goes until it is';
const UNRECORDABLE = "ledger: an order placed elsewhere could not be recorded (improvedbroccoli can't take its price or count); no new order goes until it is";
const UNREAD = 'ledger: an order placed elsewhere could not be read from Kalshi yet; trying again';
const NOT_ADDED = 'ledger: an order placed elsewhere could not be added yet; trying again';
const ADDED = 'ledger: an order placed elsewhere is added to the day';
const AMENDED = 'ledger: an order changed on Kalshi is counted at its new maximum';
const AMEND_UNPRICED = 'ledger: an order changed on Kalshi could not be priced (its fee is unknown); no new order goes until it is';
const AMEND_UNRECORDABLE = "ledger: an order changed on Kalshi could not be recorded (improvedbroccoli can't take its price or count); no new order goes until it is";
const AMEND_FAILED = 'ledger: an order update could not be compared with the store yet; trying again';

const pad = (n: number): string => String(n).padStart(2, '0');
/** The PC's local date of an instant. */
export function pcLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** The PC's local midnight that starts the day of an instant. */
export function pcLocalMidnight(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

type Settled = { kind: 'held' | 'added'; key: string } | { kind: 'old' | 'unpriced' | 'unrecordable' | 'stopped' };
type Limited =
  | 'check'
  | 'unpriced'
  | 'unrecordable'
  | 'unread'
  | 'not-added'
  | 'added'
  | 'amended'
  | 'amend-unpriced'
  | 'amend-unrecordable'
  | 'amend-failed';

/** What a read or an update says of an order's price and size, and of what its fills have cost (KaDesk's decision 28). */
interface Facts {
  orderId: string;
  clientOrderId: string;
  bookSide: 'bid' | 'ask';
  yesPrice: number;
  /** The larger of Kalshi's initial count and its filled plus remaining count. */
  count: number;
  /** Its filled and remaining counts (0.01 contracts). */
  filled: number;
  remaining: number;
  /** What its fills have cost so far and the fees charged on them ($0.000001), when Kalshi gives either part; else undefined. */
  paidSoFar: number | undefined;
  feesSoFar: number | undefined;
}

/** What is seen of one order (KaDesk's decision 28): the largest price paid ($0.0001) and count (0.01 contracts), and what its fills say it can cost. */
interface Seen {
  clientOrderId: string;
  paid: number;
  count: number;
  /** The most what its fills have cost plus its remaining count at its limit came to, among what was seen (0 when no fill cost was given). */
  costFloor: number;
  /**
   * The largest fees charged so far and the largest remaining count seen, with the limit (as a yes price) whose worst fee price
   * (`worst`, $0.0001) was the largest: together they are at least every fee floor seen.
   */
  feeFloor: { fees: number; yesPrice: number; remaining: number; worst: number } | undefined;
}

/** The sum of the parts Kalshi gave (a part it didn't give is left out), or undefined when it gave neither. */
function knownSum(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function factsOf(o: {
  orderId: string;
  clientOrderId: string;
  bookSide: 'bid' | 'ask';
  yesPrice: number;
  initialCount: number;
  fillCount: number;
  remainingCount: number;
  takerFillCost?: number;
  makerFillCost?: number;
  takerFees?: number;
  makerFees?: number;
}): Facts {
  return {
    orderId: o.orderId,
    clientOrderId: o.clientOrderId,
    bookSide: o.bookSide,
    yesPrice: o.yesPrice,
    count: Math.max(o.initialCount, o.fillCount + o.remainingCount),
    filled: o.fillCount,
    remaining: o.remainingCount,
    paidSoFar: knownSum(o.takerFillCost, o.makerFillCost),
    feesSoFar: knownSum(o.takerFees, o.makerFees),
  };
}

/**
 * What a YES buy's fills have cost plus its remaining count at its limit (step 7b-iv, KaDesk's decision 28 point 3), or 0: for a NO buy or a sell
 * (Kalshi's docs don't say whether their fill cost is in YES terms, which would count up to nine times their cost: a production check
 * settles it first), when no fill cost was given, or when it is above $1 a contract filled (taken as unreadable).
 */
function costFloorOf(f: Facts): number {
  if (f.bookSide !== 'bid' || f.paidSoFar === undefined || f.paidSoFar > Math.max(0, f.filled) * DOLLAR) return 0;
  return f.paidSoFar + Math.max(0, f.remaining) * paidLimit(f.bookSide, f.yesPrice);
}

/** Two fee floors as one at least as large as each: the larger fees, the larger remaining count, the limit with the larger worst fee price. */
function largerFees(a: Seen['feeFloor'], b: Seen['feeFloor']): Seen['feeFloor'] {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const top = b.worst > a.worst ? b : a;
  return { fees: Math.max(a.fees, b.fees), yesPrice: top.yesPrice, remaining: Math.max(a.remaining, b.remaining), worst: top.worst };
}

/**
 * The fees charged so far plus the most fee the remaining count can still pay at its limit (step 7b-iv), or 0 when no fee was given;
 * undefined when that can't be worked out.
 */
function feeFloorOf(multiplier: ExactDecimal, bookSide: 'bid' | 'ask', ff: Seen['feeFloor']): number | undefined {
  if (ff === undefined) return 0;
  if (ff.remaining <= 0) return ff.fees;
  const rest = maxOrderFee(multiplier, bookSide, ff.yesPrice, ff.remaining);
  return rest === undefined ? undefined : ff.fees + rest;
}

/**
 * An order as the private feed's update tells it, for adding it while Kalshi's read of it lags (KaDesk's decision 29); undefined for an unknown
 * status, or with no creation time (an order from an earlier day would otherwise be dated today: the next round's read decides).
 */
function orderOfUpdate(u: PrivateOrderUpdate): KalshiOrder | undefined {
  if (u.status === 'unknown' || u.createdTsMs === undefined) return undefined;
  const order: KalshiOrder = {
    orderId: u.orderId,
    clientOrderId: u.clientOrderId,
    ticker: u.ticker,
    bookSide: u.bookSide,
    status: u.status,
    yesPrice: u.yesPrice,
    fillCount: u.fillCount,
    remainingCount: u.remainingCount,
    initialCount: u.initialCount,
  };
  if (u.orderGroupId !== undefined) order.orderGroupId = u.orderGroupId;
  order.createdTimeMs = u.createdTsMs;
  if (u.subaccount !== undefined) order.subaccount = u.subaccount;
  if (u.takerFillCost !== undefined) order.takerFillCost = u.takerFillCost;
  if (u.makerFillCost !== undefined) order.makerFillCost = u.makerFillCost;
  if (u.takerFees !== undefined) order.takerFees = u.takerFees;
  if (u.makerFees !== undefined) order.makerFees = u.makerFees;
  return order;
}

/** Whether what is seen is within what was counted: no larger price paid, count or cost floor. */
function covered(s: { paid: number; count: number; costFloor: number }, k: { paid: number; count: number; costFloor: number }): boolean {
  return s.paid <= k.paid && s.count <= k.count && s.costFloor <= k.costFloor;
}

export class OrderReconciler {
  private readonly o: OrderReconcilerOptions;
  private readonly now: () => number;
  private readonly firstDelayMs: number;
  private readonly retryMs: number;
  private readonly waitingRetryMs: number;
  private readonly monotonicNow: () => number;
  private readonly maxPages: number;
  private readonly localDate: (ms: number) => string;
  private readonly localMidnight: (ms: number) => number;
  private checked = false;
  private stopped = false;
  /** Counts the order stream's starts and misses: a check begun before the latest one doesn't count. */
  private generation = 0;
  /** A round was asked for while one was in flight: another runs as soon as it ends. */
  private rerun = false;
  /** Orders known to lack, by Kalshi order ID, with the feed's steps for them still to write. */
  private readonly lacked = new Map<string, OrderStepInput[]>();
  private readonly old = new Set<string>();
  /** The largest price paid and count seen of each order (KaDesk's decision 28). */
  private readonly seen = new Map<string, Seen>();
  /** Held orders' largest price paid, count and cost floor, as last counted (written or queued). */
  private readonly known = new Map<string, { paid: number; count: number; costFloor: number }>();
  /** The latest private-feed update of each order not yet counted, to add it from while Kalshi's read of it lags (KaDesk's decision 29). */
  private readonly lastUpdates = new Map<string, PrivateOrderUpdate>();
  /** Held orders whose change is still to count (unpriced, unrecordable, or a comparison that failed), by Kalshi order ID. */
  private readonly grown = new Set<string>();
  /** Feed updates being compared with the store now. */
  private comparing = 0;
  /** Each order's comparisons, chained so they run one at a time. */
  private readonly chains = new Map<string, Promise<void>>();
  /** The fee reads of the round, by market. */
  private fees = new Map<string, Promise<MarketFee | undefined>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the timer is due (`monotonicNow()` time), so a sooner round can replace it. */
  private timerDueAt = 0;
  /** The orders waiting after the last round that left some (KaDesk's decision 39): their IDs, and how many rounds in a row have left those same ones. */
  private waitingIds = '';
  private sameWaiting = 0;
  /** Whether the round in flight got past the ledger's readiness check (only such a round counts toward the backoff). */
  private roundRan = false;
  /** A round asked for within `MIN_ROUND_GAP_MS` of the last one's start waits on this. */
  private soon: ReturnType<typeof setTimeout> | undefined;
  private lastRoundAt: number | undefined;
  private inFlight: Promise<void> | undefined;
  private readonly lastLineAt = new Map<Limited, number>();

  constructor(o: OrderReconcilerOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.monotonicNow = o.monotonicNow ?? ((): number => performance.now());
    this.firstDelayMs = o.firstDelayMs ?? DEFAULT_FIRST_DELAY_MS;
    this.retryMs = o.retryMs ?? DEFAULT_RETRY_MS;
    const waiting = o.waitingRetryMs;
    this.waitingRetryMs = Math.min(typeof waiting === 'number' && Number.isFinite(waiting) && waiting > 0 ? waiting : DEFAULT_WAITING_RETRY_MS, this.retryMs);
    this.maxPages = o.maxPages ?? DEFAULT_MAX_PAGES;
    this.localDate = o.localDate ?? pcLocalDate;
    this.localMidnight = o.localMidnight ?? pcLocalMidnight;
  }

  start(): void {
    if (this.stopped) return;
    this.schedule(this.firstDelayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.soon !== undefined) clearTimeout(this.soon);
    this.soon = undefined;
  }

  /** The day's orders are known (see the header): the gateway may count the day's cost (step 9). Never throws. */
  ready(): boolean {
    if (!this.checked || this.lacked.size > 0 || this.grown.size > 0 || this.comparing > 0) return false;
    try {
      return this.o.steps.pending() === 0 && this.o.feedLive();
    } catch {
      return false;
    }
  }

  /** A step came for an order the store doesn't hold: the order is read by its Kalshi order ID and added, then the step written. Never throws. */
  onLacked(step: OrderStepInput): void {
    if (this.stopped) return;
    const orderId = step.orderId;
    if (typeof orderId !== 'string' || orderId === '' || this.old.has(orderId)) return;
    const kept = this.lacked.get(orderId) ?? [];
    kept.push(step);
    if (kept.length > MAX_KEPT_STEPS) kept.shift();
    this.lacked.set(orderId, kept);
    this.kick();
  }

  /**
   * The private feed's update of an order (KaDesk's decision 28): noted at once; one that may raise what the store counts for an order it holds
   * is compared with the store at once, and re-priced if it does. Never throws.
   */
  onUpdate(update: PrivateOrderUpdate): void {
    try {
      if (this.stopped) return;
      const f = factsOf(update);
      if (typeof f.orderId !== 'string' || f.orderId === '' || this.old.has(f.orderId)) return;
      const s = this.observe(f); // an order still to add, or whose change waits, is compared later with all that is seen
      const k = this.known.get(f.orderId);
      if (k === undefined) {
        // not counted yet: kept, so the order can be added from it while Kalshi's read of it lags (KaDesk's decision 29)
        if (!this.lastUpdates.has(f.orderId) && this.lastUpdates.size >= MAX_KNOWN_IDS) {
          for (const id of [...this.lastUpdates.keys()]) if (!this.lacked.has(id) && !this.grown.has(id)) this.lastUpdates.delete(id);
        }
        this.lastUpdates.set(f.orderId, update);
      }
      if (this.lacked.has(f.orderId) || this.grown.has(f.orderId)) return;
      if (k !== undefined && covered(s, k)) return;
      this.comparing += 1;
      void this.serially(f.orderId, () => this.compare(f.orderId)).finally(() => {
        this.comparing -= 1;
      });
    } catch {
      // a malformed update: the next check reads the order
    }
  }

  /** The order stream started again or missed a message: the day's orders are checked again, from a read made after now. Never throws. */
  recheck(): void {
    if (this.stopped) return;
    this.checked = false;
    this.resetWaiting();
    this.generation += 1;
    this.kick();
  }

  /** Runs one round (the check until it has succeeded, then the orders known to lack), or returns the one in flight. Never rejects. */
  runNow(fromTimer = false): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.lastRoundAt = this.now();
    this.roundRan = false;
    const done: Promise<void> = this.round()
      .catch(() => undefined)
      .finally(() => {
        if (this.inFlight === done) this.inFlight = undefined;
        if (this.stopped) return;
        if (this.rerun) {
          this.rerun = false;
          this.kick();
          return;
        }
        if (!this.checked) this.schedule(this.retryMs);
        // A round its timer started, that ran, counts toward the backoff (KaDesk's decision 39); one asked for by an event doesn't.
        else if (this.lacked.size > 0 || this.grown.size > 0) this.schedule(this.waitingDelay(fromTimer && this.roundRan));
        else this.resetWaiting();
      });
    this.inFlight = done;
    return done;
  }

  /** A round now, or right after the one in flight, or once `MIN_ROUND_GAP_MS` has passed since the last one started. */
  private kick(): void {
    if (this.stopped) return;
    if (this.inFlight) {
      this.rerun = true;
      return;
    }
    if (this.soon !== undefined) return;
    const since = this.lastRoundAt === undefined ? Infinity : this.now() - this.lastRoundAt;
    if (since >= MIN_ROUND_GAP_MS || since < 0) {
      void this.runNow();
      return;
    }
    this.soon = setTimeout(() => {
      this.soon = undefined;
      void this.runNow();
    }, MIN_ROUND_GAP_MS - since);
    this.soon.unref?.();
  }

  /**
   * The wait before the next round while orders wait to be counted (KaDesk's decision 39): `waitingRetryMs`, doubled for each round in a row that has left
   * the same orders waiting, never longer than `retryMs`. A set that differs from the last one seen starts again at `waitingRetryMs`, whatever
   * asked; `advance` (a round its timer started, that ran) counts one more round of the same set, and nothing else does.
   */
  private waitingDelay(advance: boolean): number {
    const ids = `${[...this.lacked.keys()].sort().join(',')}|${[...this.grown].sort().join(',')}`;
    if (ids !== this.waitingIds) {
      // A changed set starts again, whatever started the round or the request.
      this.waitingIds = ids;
      this.sameWaiting = 0;
    } else if (advance) this.sameWaiting += 1;
    return Math.min(this.waitingRetryMs * 2 ** Math.min(this.sameWaiting, 20), this.retryMs);
  }

  /**
   * No orders waiting, or the day's orders checked again: the next wait for waiting orders starts again at `waitingRetryMs` (KaDesk's decision 39). Only
   * the orders remembered are forgotten: the next set seen then differs from them, and `waitingDelay` starts its count at zero.
   */
  private resetWaiting(): void {
    this.waitingIds = '';
  }

  /** The next round `ms` from now, unless one is due sooner already (a later one is replaced). */
  private schedule(ms: number): void {
    if (this.stopped) return;
    const dueAt = this.monotonicNow() + ms;
    if (this.timer !== undefined) {
      if (this.timerDueAt <= dueAt) return;
      clearTimeout(this.timer);
    }
    this.timerDueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runNow(true);
    }, ms);
    this.timer.unref?.();
  }

  private async round(): Promise<void> {
    if (this.stopped) return;
    let ready = false;
    try {
      ready = this.o.ledger.isReady();
    } catch {
      ready = false;
    }
    if (!ready) return;
    this.roundRan = true;
    this.fees = new Map();
    if (!this.checked) {
      let result: 'ok' | 'failed' | 'stale';
      try {
        result = await this.check(this.generation);
      } catch {
        result = 'failed'; // a read or a write that failed: the whole check is tried again
      }
      if (this.stopped || result === 'stale') return;
      if (result === 'failed') {
        this.sayLimited('check', CHECK_FAILED);
        return;
      }
    }
    await this.addLacked();
    await this.reprice();
  }

  /** The check (see the header). `stale` when the order stream started again or the reconciler stopped meanwhile. */
  private async check(generation: number): Promise<'ok' | 'failed' | 'stale'> {
    const stale = (): boolean => this.stopped || generation !== this.generation;
    const nowMs = this.now();
    const midnight = this.localMidnight(nowMs);
    const minTs = Math.floor(midnight / 1000) - MIN_TS_MARGIN_S;
    const listed = new Map<string, KalshiOrder>();
    if (!(await this.readAll((cursor) => this.o.orders.getOrders({ minTs, cursor, limit: 1000 }), listed))) return 'failed';
    const cutoff = await this.o.orders.historicalCutoff();
    if (cutoff.kind !== 'ok') return 'failed';
    if (cutoff.ordersUpdatedMs > midnight) {
      if (!(await this.readAll((cursor) => this.o.orders.getHistoricalOrders({ minTs, cursor, limit: 1000 }), listed))) return 'failed';
    }
    let added = 0;
    let failed = false;
    for (const order of listed.values()) {
      if (stale()) return 'stale';
      let r: Settled;
      try {
        r = await this.settle(order);
      } catch {
        failed = true; // the others are still settled; the check fails at the end
        continue;
      }
      if (r.kind === 'added') added += 1;
      this.after(order.orderId, r);
    }
    if (stale()) return 'stale';
    for (const held of await this.o.ledger.openOrders()) {
      if (stale()) return 'stale';
      if (held.orderId === undefined || listed.has(held.orderId)) continue;
      try {
        const read = await this.o.orders.getOrder(held.orderId);
        if (read.kind === 'ok') {
          this.o.steps.record(stepsFromOrderRead(held.orderKey, read.order, this.now()));
          this.observe(factsOf(read.order));
          await this.growth(held.orderKey, held.orderId);
        }
        else if (read.kind === 'failed') failed = true;
        // not found: left to the gateway's lookup (step 9)
      } catch {
        failed = true;
      }
    }
    if (stale()) return 'stale';
    if (failed) return 'failed';
    this.checked = true;
    this.say(`ledger: today's orders on Kalshi are checked (${added} added from elsewhere, ${this.lacked.size} still to add)`);
    return 'ok';
  }

  /** Every page of a list into `into` (by order ID). False when a page fails, holds an order that can't be read, a cursor comes again, or the pages run out. */
  private async readAll(page: (cursor: string | undefined) => Promise<OrdersRead>, into: Map<string, KalshiOrder>): Promise<boolean> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let i = 0; i < this.maxPages; i++) {
      const read = await page(cursor);
      if (read.kind !== 'ok' || read.skipped > 0) return false;
      for (const order of read.orders) into.set(order.orderId, order);
      if (read.cursor === '') return true;
      if (seen.has(read.cursor)) return false; // it would page for ever
      seen.add(read.cursor);
      cursor = read.cursor;
    }
    return false;
  }

  /** The orders known to lack: each read by its Kalshi order ID and settled; one still unpriced, unrecordable or unread stays. */
  private async addLacked(): Promise<void> {
    for (const orderId of [...this.lacked.keys()]) {
      if (this.stopped) return;
      let r: Settled;
      try {
        const read = await this.o.orders.getOrder(orderId);
        if (this.stopped) return;
        // Kalshi's read lags its writes: an order it can't find (or read) yet is added from the private feed's update of it (KaDesk's decision 29).
        const order = read.kind === 'ok' ? read.order : this.fromFeed(orderId);
        if (order === undefined) {
          this.sayLimited('unread', UNREAD); // not found or failed, with no update to add it from: tried again next round
          continue;
        }
        r = await this.settle(order);
      } catch {
        if (!this.stopped) this.sayLimited('not-added', NOT_ADDED);
        continue;
      }
      this.after(orderId, r);
      if (r.kind === 'added') this.sayLimited('added', ADDED);
    }
  }

  /** After an order is settled: held or added, the feed's steps kept for it are written (after the read's); not the day's, it is forgotten; else it stays, with its line. */
  private after(orderId: string, r: Settled): void {
    if (r.kind === 'held' || r.kind === 'added') {
      const kept = this.lacked.get(orderId);
      this.lacked.delete(orderId);
      this.lastUpdates.delete(orderId);
      if (kept !== undefined && kept.length > 0) this.o.steps.record(kept.map((s) => ({ ...s, orderKey: r.key })));
    } else if (r.kind === 'old') {
      this.lacked.delete(orderId);
      this.lastUpdates.delete(orderId);
      this.seen.delete(orderId);
      this.grown.delete(orderId);
      if (this.old.size >= MAX_OLD_IDS) this.old.clear();
      this.old.add(orderId);
    } else if (r.kind === 'unpriced' || r.kind === 'unrecordable') {
      if (!this.lacked.has(orderId)) this.lacked.set(orderId, []);
      this.sayLimited(r.kind, r.kind === 'unpriced' ? UNPRICED : UNRECORDABLE);
    }
  }

  /** One order Kalshi reports: its step if the store holds it, else added (if today's, by the time it is settled) at its maximum cost and fee, then its step. */
  private async settle(order: KalshiOrder): Promise<Settled> {
    const found = await this.find(order.orderId, order.clientOrderId);
    const key = found.key;
    if (found.held !== undefined) return this.held(key, order, found.held);
    const nowMs = this.now();
    const midnight = this.localMidnight(nowMs);
    if (order.createdTimeMs !== undefined && order.createdTimeMs < midnight) return { kind: 'old' };
    const at = Math.min(order.createdTimeMs ?? nowMs, nowMs);
    const facts = factsOf(order);
    const count = facts.count; // an order amended before improvedbroccoli saw it may have grown past its initial count
    let maxCost: number;
    try {
      // Never below what its fills have cost plus the rest at its limit: fills at a price it had before improvedbroccoli saw it (KaDesk's decision 28 point 3).
      maxCost = Math.max(maxOrderCost(order.bookSide, order.yesPrice, count), costFloorOf(facts));
    } catch {
      return { kind: 'unrecordable' };
    }
    const market = await this.feeOfMarket(order.ticker);
    let maxFee: number | undefined;
    try {
      const multiplier = market?.largestSince(order.createdTimeMs === undefined ? midnight : at);
      const bound = multiplier === undefined ? undefined : maxOrderFee(multiplier, order.bookSide, order.yesPrice, count);
      const floor =
        multiplier === undefined || facts.feesSoFar === undefined
          ? 0
          : feeFloorOf(multiplier, order.bookSide, {
              fees: facts.feesSoFar,
              yesPrice: order.yesPrice,
              remaining: facts.remaining,
              worst: worstFeePrice(order.bookSide, order.yesPrice),
            });
      maxFee = bound === undefined || floor === undefined ? undefined : Math.max(bound, floor);
    } catch {
      maxFee = undefined;
    }
    if (market === undefined || maxFee === undefined) return { kind: 'unpriced' };
    if (this.stopped) return { kind: 'stopped' };
    let result: OrderCommitResult;
    try {
      result = await this.o.ledger.commitOrder({
        orderKey: key,
        source: 'kalshi',
        subaccount: order.subaccount ?? 0,
        ticker: order.ticker,
        eventTicker: market.eventTicker,
        bookSide: order.bookSide,
        yesPrice: order.yesPrice,
        count,
        immediateClose: false,
        maxCost,
        maxFee,
        localDate: this.localDate(at),
        atMs: at,
      });
    } catch (err) {
      if (err instanceof Error && err.message === BAD_ORDER) return { kind: 'unrecordable' }; // a count or a ticker the store can't take
      throw err;
    }
    if (result === 'repeat') return this.held(key, order, await this.o.ledger.getOrder(key));
    this.o.steps.record(stepsFromOrderRead(key, order, this.now()));
    // An update seen while the order was being added may say more than the read it was added from.
    this.observe(factsOf(order));
    await this.growth(key, order.orderId);
    return { kind: 'added', key };
  }

  /**
   * The store's order for a Kalshi order: the one whose rows named its order ID, whatever its key, else the one its key names (its
   * client order ID, or `kalshi:<order ID>`); a client order ID the store holds for another Kalshi order is kept apart under
   * `kalshi:<order ID>`. `held` is undefined when the store has none (`key` is then the key to add it under).
   */
  private async find(orderId: string, clientOrderId: string): Promise<{ key: string; held: CommittedOrder | undefined }> {
    const byId = await this.o.ledger.orderKeyFor(orderId);
    if (byId !== undefined) return { key: byId, held: await this.o.ledger.getOrder(byId) };
    let key = orderKeyOf(clientOrderId, orderId);
    let held = await this.o.ledger.getOrder(key);
    if (held !== undefined && held.orderId !== undefined && held.orderId !== orderId) {
      key = `kalshi:${orderId}`; // its client order ID is another order's: this one is kept apart
      held = await this.o.ledger.getOrder(key);
    }
    return { key, held };
  }

  /** A held order's step from a read, then what is seen of it compared with what the store counts for it (KaDesk's decision 28). */
  private async held(key: string, order: KalshiOrder, committed: CommittedOrder | undefined): Promise<Settled> {
    this.o.steps.record(stepsFromOrderRead(key, order, this.now()));
    this.observe(factsOf(order));
    if (committed !== undefined) await this.growth(key, order.orderId);
    return { kind: 'held', key };
  }

  /**
   * Notes what a read or an update says of an order's price and size: the largest price paid and the largest count seen for it, kept
   * at once (before any wait), so every comparison works from all of it (KaDesk's decision 28). When full, the map starts over but for the
   * orders whose change waits to be priced.
   */
  private observe(f: Facts): Seen {
    const paid = paidLimit(f.bookSide, f.yesPrice);
    const costFloor = costFloorOf(f);
    const seenFees =
      f.feesSoFar === undefined ? undefined : { fees: f.feesSoFar, yesPrice: f.yesPrice, remaining: f.remaining, worst: worstFeePrice(f.bookSide, f.yesPrice) };
    const was = this.seen.get(f.orderId);
    const next: Seen =
      was === undefined
        ? { clientOrderId: f.clientOrderId, paid, count: f.count, costFloor, feeFloor: seenFees }
        : {
            clientOrderId: was.clientOrderId === '' ? f.clientOrderId : was.clientOrderId,
            paid: Math.max(was.paid, paid),
            count: Math.max(was.count, f.count),
            costFloor: Math.max(was.costFloor, costFloor),
            feeFloor: largerFees(was.feeFloor, seenFees),
          };
    if (was === undefined && this.seen.size >= MAX_KNOWN_IDS) {
      for (const id of [...this.seen.keys()]) if (!this.grown.has(id) && !this.lacked.has(id) && !this.chains.has(id)) this.seen.delete(id);
    }
    this.seen.set(f.orderId, next);
    return next;
  }

  /** Runs one order's comparisons one at a time, in the order asked. Never rejects. */
  private serially(orderId: string, work: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(orderId) ?? Promise.resolve();
    const next = prev.then(work, work).catch(() => undefined);
    this.chains.set(orderId, next);
    void next.then(() => {
      if (this.chains.get(orderId) === next) this.chains.delete(orderId);
    });
    return next;
  }

  /** A feed update's comparison with the store (KaDesk's decision 28), the fee read fresh. A failure keeps the change to try again in a round. Never rejects. */
  private async compare(orderId: string): Promise<void> {
    const s = this.seen.get(orderId);
    if (s === undefined || this.stopped) return;
    const k = this.known.get(orderId);
    if (k !== undefined && covered(s, k)) return; // an earlier comparison counted it
    try {
      const found = await this.find(orderId, s.clientOrderId);
      if (this.stopped || found.held === undefined) return; // not held: the order is added with what is seen (settle)
      await this.growthNow(found.key, orderId, true);
    } catch {
      if (this.stopped) return;
      this.grown.add(orderId);
      this.sayLimited('amend-failed', AMEND_FAILED);
    }
    if (this.grown.has(orderId)) this.schedule(this.checked ? this.waitingDelay(false) : this.retryMs);
  }

  /** The changes still to count, each found in the store again and compared. */
  private async reprice(): Promise<void> {
    for (const orderId of [...this.grown]) {
      if (this.stopped) return;
      const s = this.seen.get(orderId);
      if (s === undefined) {
        this.grown.delete(orderId);
        continue;
      }
      try {
        const found = await this.find(orderId, s.clientOrderId);
        if (this.stopped) return;
        if (found.held === undefined) {
          this.grown.delete(orderId); // not held: the order is added with what is seen (settle)
          continue;
        }
        await this.growth(found.key, orderId);
      } catch {
        if (!this.stopped) this.sayLimited('amend-failed', AMEND_FAILED);
      }
    }
  }

  /** `growthNow` in turn with the order's other comparisons, the fee from the round's reads. */
  private growth(key: string, orderId: string): Promise<void> {
    return this.serially(orderId, () => this.growthNow(key, orderId, false));
  }

  /**
   * Compares what is seen of an order with what the store counts for it now (read again), writes an amended row when it is more, and
   * keeps the change when that can't be done yet. When more was seen of the order while it ran (an update the early return in `onUpdate`
   * left to it), it starts over, up to `MAX_PASSES` times; past that the change is kept for the next round. Never throws.
   */
  private async growthNow(key: string, orderId: string, freshFee: boolean): Promise<void> {
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const s = this.seen.get(orderId);
      if (s === undefined) return;
      let r: 'same' | 'amended' | 'unpriced' | 'unrecordable' | 'stopped' | 'failed';
      try {
        const held = await this.o.ledger.getOrder(key);
        if (held === undefined) return; // the store doesn't hold it (yet): the add compares it
        r = await this.amendIfGrown(key, orderId, held, s, freshFee);
      } catch {
        r = 'failed'; // a store read that failed: kept, and tried again
      }
      if (r === 'stopped') return;
      if (r === 'same' || r === 'amended') {
        if (r === 'amended') this.sayLimited('amended', AMENDED);
        const after = this.seen.get(orderId);
        if (after !== undefined && !covered(after, s)) continue; // more was seen meanwhile
        this.grown.delete(orderId);
        return;
      }
      this.grown.add(orderId);
      if (r === 'failed') this.sayLimited('amend-failed', AMEND_FAILED);
      else this.sayLimited(r === 'unpriced' ? 'amend-unpriced' : 'amend-unrecordable', r === 'unpriced' ? AMEND_UNPRICED : AMEND_UNRECORDABLE);
      return;
    }
    this.grown.add(orderId); // still changing after MAX_PASSES: the next round counts it
  }

  /**
   * The amended row (KaDesk's decision 28) when the order's largest price paid or count seen is above what the store counts, or the store counts
   * less than the largest price paid times the largest count: re-priced at the largest of each (what is seen and what the store holds),
   * the fee from its commit on. The row holds that largest price (as a yes price) and count, and the new maximum cost and fee.
   */
  private async amendIfGrown(
    key: string,
    orderId: string,
    held: CommittedOrder,
    s: Seen,
    freshFee: boolean,
  ): Promise<'same' | 'amended' | 'unpriced' | 'unrecordable' | 'stopped'> {
    const largestPaid = Math.max(s.paid, held.largestPaid);
    const largestCount = Math.max(s.count, held.largestCount);
    const yesAtLargest = held.bookSide === 'bid' ? largestPaid : DOLLAR - largestPaid;
    let maxCost: number;
    try {
      // Never below what its fills have cost plus the rest at its limit (KaDesk's decision 28 point 3).
      maxCost = Math.max(maxOrderCost(held.bookSide, yesAtLargest, largestCount), s.costFloor);
    } catch {
      return 'unrecordable'; // a price not between $0 and $1, or a count that isn't positive
    }
    if (s.paid <= held.largestPaid && s.count <= held.largestCount && held.countedCost >= maxCost) {
      this.remember(orderId, largestPaid, largestCount, s.costFloor);
      return 'same';
    }
    if (largestCount > MAX_COUNT || maxCost > MAX_MONEY) return 'unrecordable'; // the store would refuse the row
    const market = await (freshFee ? this.readFee(held.ticker) : this.feeOfMarket(held.ticker));
    let maxFee: number | undefined;
    try {
      const multiplier = market?.largestSince(held.committedAtMs);
      const bound = multiplier === undefined ? undefined : maxOrderFee(multiplier, held.bookSide, yesAtLargest, largestCount);
      const floor = multiplier === undefined ? undefined : feeFloorOf(multiplier, held.bookSide, s.feeFloor);
      maxFee = bound === undefined || floor === undefined ? undefined : Math.max(bound, floor);
    } catch {
      maxFee = undefined;
    }
    if (maxFee === undefined) return 'unpriced';
    if (maxFee > MAX_MONEY) return 'unrecordable';
    if (this.stopped) return 'stopped';
    const atMs = this.now();
    // The raise counts against the day it is counted (KaDesk's decision 28 point 2), never before the order's own day.
    const day = this.localDate(atMs);
    const localDate = day < held.localDate ? held.localDate : day;
    this.o.steps.record([{ orderKey: key, kind: 'amended', atMs, yesPrice: yesAtLargest, count: largestCount, maxCost, maxFee, localDate }]);
    this.remember(orderId, largestPaid, largestCount, s.costFloor);
    return 'amended';
  }

  private remember(orderId: string, paid: number, count: number, costFloor: number): void {
    if (!this.known.has(orderId) && this.known.size >= MAX_KNOWN_IDS) this.known.clear();
    this.known.set(orderId, { paid, count, costFloor });
    this.lastUpdates.delete(orderId);
  }

  /** The order the private feed's latest update of it tells, while Kalshi's read of it lags (KaDesk's decision 29), or undefined. */
  private fromFeed(orderId: string): KalshiOrder | undefined {
    const u = this.lastUpdates.get(orderId);
    return u === undefined ? undefined : orderOfUpdate(u);
  }

  /** A market's fees read now, for a feed update's comparison between rounds (a round's reads may be old by then). Never rejects. */
  private readFee(ticker: string): Promise<MarketFee | undefined> {
    return Promise.resolve()
      .then(() => this.o.feeOf(ticker))
      .catch(() => undefined);
  }

  /** The market's fees, read once a round. Never rejects. */
  private feeOfMarket(ticker: string): Promise<MarketFee | undefined> {
    let read = this.fees.get(ticker);
    if (read === undefined) {
      read = Promise.resolve()
        .then(() => this.o.feeOf(ticker))
        .catch(() => undefined);
      this.fees.set(ticker, read);
    }
    return read;
  }

  private sayLimited(which: Limited, line: string): void {
    const t = this.now();
    const last = this.lastLineAt.get(which);
    if (last !== undefined && t >= last && t - last < LINE_EVERY_MS) return;
    this.lastLineAt.set(which, t);
    this.say(line);
  }

  private say(line: string): void {
    try {
      this.o.log(line);
    } catch {
      // a failing log must not stop the check
    }
  }
}
