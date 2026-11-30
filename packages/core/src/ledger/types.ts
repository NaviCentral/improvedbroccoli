/**
 * The trade ledger's shared shapes (docs/ledger.md; KaDesk's decision 22): what a fill looks like on its way in and once stored, the methods
 * the ledger's worker thread serves, the messages between the core and that worker, and where the file lives.
 *
 * The ledger is the owner's financial record: one SQLite file per environment, `<data>/<environment>/ledger.db`, written on a worker
 * thread of its own with every write flushed to disk. A fill is kept twice over: its fields in improvedbroccoli's units (money.ts: prices in
 * $0.0001, counts in 0.01 contracts, money in $0.000001, times in Unix milliseconds), and Kalshi's message exactly as received.
 * Nothing here is logged: no ID, ticker, price, count or message text leaves the ledger except to its file.
 */
import path from 'node:path';
import type { PrivateFill } from '../live/private-messages';
import type { ExportRecord } from './ledger-export';

export type LedgerEnvironment = 'production';

/** Where a fill came from: the private feed's `fill` channel, or a REST fill read (reconciliation, step 10). */
export type FillSource = 'feed' | 'rest';

/** One fill on its way into the ledger. */
export interface LedgerFillInput {
  source: FillSource;
  /** When the core received it (the core's clock, Unix milliseconds). */
  receivedAtMs: number;
  /** The fill's fields in improvedbroccoli's units, as the private feed's parser reads them (a REST fill is read into the same shape). */
  fill: PrivateFill;
  /** Kalshi's message exactly as received: the whole frame's text for the feed, the fill's JSON for a REST read. */
  raw: string;
}

/**
 * What `addFill` did:
 *  - `added`: the first copy of this `trade_id`;
 *  - `repeat`: the same facts as the copy already kept (or as a copy already kept beside it), so nothing was written;
 *  - `extra`: no fact differs, but this copy has an optional fact the kept one lacks (its subaccount, say); the first copy stays as it
 *    was, and this one is kept beside it, so nothing it adds is lost;
 *  - `conflict`: a fact differs from the copy already kept; the first copy stays as it was, and this one is kept beside it.
 */
export type AddFillResult = 'added' | 'repeat' | 'extra' | 'conflict';

/** A fill as the ledger keeps it. */
export interface StoredFill {
  environment: LedgerEnvironment;
  source: FillSource;
  receivedAtMs: number;
  fill: PrivateFill;
  raw: string;
}

/**
 * Kalshi's account records other than fills (step 6b; KaDesk's decision 22 points 5 and 7), each stored exactly as received (its JSON):
 *  - `settlement`: an item of `GET /portfolio/settlements`, read per subaccount (an item names none);
 *  - `deposit`, `withdrawal`: items of `GET /portfolio/deposits` and `/portfolio/withdrawals` (each has an `id`; its status changes);
 *  - `credit`: an item of `GET /portfolio/credit_history` (`credit_id`);
 *  - `subaccount-transfer`: an item of `GET /portfolio/subaccounts/transfers` (`transfer_id`; KaDesk's decision 23 point 1);
 *  - `internal-transfer`: an item of `GET /portfolio/intra_exchange_instance_transfers` (`transfer_id`; KaDesk's decision 23 point 1);
 *  - `year-end`: a position held at a calendar year's end with its market's prices, and one summary per year (KaDesk's decision 22 point 7,
 *    KaDesk's decision 23 point 2);
 *  - `market-result` (the records backfill, Kenning's decision 65): improvedbroccoli's own summary of a market read during the backfill, kept for a market the
 *    owner held that settled before Kalshi's historical cutoff: key the market's ticker, no subaccount, record time the settlement time (ms),
 *    `raw` = `{ ticker, status, result, yes_payout, settled_ms, endpoint }` (`yes_payout` in $0.0001: 10000 for YES, 0 for NO, the settlement value
 *    for a scalar; `endpoint` 'live' or 'historical'; `settled_ms_from: 'close'` when the time is the close time). Never read from Kalshi by the
 *    account-records reader, and not part of the ledger export;
 *  - `interest` (the records phase's step 3, Kenning's decision 65): the interest the owner typed in from Kalshi's 1099-INT for a tax year: key the year
 *    (`"2026"`), no subaccount, record time the time it was typed in, `raw` = `{ year, amount_dollars, entered_ms }` (`amount_dollars` a string
 *    of dollars with two decimals, or null for none; `entered_ms` the time typed in, so that typing an earlier amount again is a new version). Never
 *    read from Kalshi, and not part of the ledger export.
 */
export type RecordKind =
  | 'settlement'
  | 'deposit'
  | 'withdrawal'
  | 'credit'
  | 'subaccount-transfer'
  | 'internal-transfer'
  | 'year-end'
  | 'market-result'
  | 'interest';
export const RECORD_KINDS: readonly RecordKind[] = [
  'settlement',
  'deposit',
  'withdrawal',
  'credit',
  'subaccount-transfer',
  'internal-transfer',
  'year-end',
  'market-result',
  'interest',
];

/** A fill the ledger holds, in brief (for the late year-end record, KaDesk's decision 23 point 2). */
export interface FillBrief {
  tradeId: string;
  ticker: string;
  /** The fill's subaccount, 0 when it names none. */
  subaccount: number;
  tsMs: number;
}

/** One account record on its way into the ledger. */
export interface LedgerRecordInput {
  kind: RecordKind;
  /**
   * The record's identity within its kind (1 to 300 characters): Kalshi's own ID for a deposit or a withdrawal (`id`) and a credit
   * (`credit_id`); `<subaccount>|<ticker>|<settled_time>` for a settlement, which has no ID; `<year>|<subaccount>|<ticker>` for a year-end value.
   */
  key: string;
  /** The subaccount the record belongs to, when known (settlements and year-end values are read per subaccount); left out otherwise. */
  subaccount?: number;
  /** The record's own time in Unix milliseconds, when it has one (a settlement's `settled_time`, a deposit's `created_ts`, a credit's `created_time`). */
  recordTimeMs?: number;
  /** When the core received it (the core's clock, Unix milliseconds). */
  receivedAtMs: number;
  /** Kalshi's item exactly as received: its JSON (1 to 65,536 characters). */
  raw: string;
}

/**
 * What `addRecord` did:
 *  - `added`: the first copy of this kind and key;
 *  - `repeat`: the same `raw` as a version already kept, so nothing was written;
 *  - `changed`: a new version of a record already kept (a deposit that went from pending to applied, say): kept beside the earlier ones,
 *    which are never changed.
 */
export type AddRecordResult = 'added' | 'repeat' | 'changed';

/** One kept version of an account record. */
export interface StoredRecord {
  kind: RecordKind;
  key: string;
  environment: LedgerEnvironment;
  subaccount?: number;
  recordTimeMs?: number;
  receivedAtMs: number;
  raw: string;
}

/**
 * The committed orders (step 7a; KaDesk's decision 24 points 2 and 3): an order is committed before it's sent, and each later step is a row of
 * its own. `improvedbroccoli`: committed by the gateway; `kalshi`: an order of the day that Kalshi lists and the store lacked (step 7b).
 */
export type OrderSource = 'improvedbroccoli' | 'kalshi';
/**
 * A later step of a committed order: `accepted` (Kalshi placed it; with its order ID), `refused` (nothing was placed; with the reason's
 * code), `unknown` (it may or may not have been placed: looked up before any resend), `cancel-asked`, `canceled` (the cancel is
 * confirmed) and `executed`. `refused`, `canceled` and `executed` end the order. `amended` (KaDesk's decision 28) carries the order's new
 * maximum after it grew on Kalshi; it only raises what the order counts, never its state.
 */
export type OrderStepKind = 'accepted' | 'refused' | 'unknown' | 'cancel-asked' | 'canceled' | 'executed' | 'amended';
export const ORDER_STEP_KINDS: readonly OrderStepKind[] = ['accepted', 'refused', 'unknown', 'cancel-asked', 'canceled', 'executed', 'amended'];
/**
 * An order's state: its latest row but an amended one, or, once it has ended (a refused, canceled or executed row), its latest ending row
 * (KaDesk's decision 25). An amended row (KaDesk's decision 28) only raises what the order counts, never its state.
 */
export type OrderState = 'committed' | Exclude<OrderStepKind, 'amended'>;

/** An order, committed before it's sent. Units are improvedbroccoli's (money.ts). */
export interface OrderCommitInput {
  /** Its `client_order_id` (a lower-case UUID, as improvedbroccoli makes them), or `kalshi:<order ID>` for one Kalshi lists without one. */
  orderKey: string;
  source: OrderSource;
  /** 0 for the primary account. */
  subaccount: number;
  ticker: string;
  eventTicker: string;
  bookSide: 'bid' | 'ask';
  /** $0.0001 units, 1 to 9999. */
  yesPrice: number;
  /** 0.01-contract units, 1 to 1,000,000. */
  count: number;
  /** A `reduce_only` close that fills at once: its fee alone counts in the day's cost (KaDesk's decision 12 point 2). */
  immediateClose: boolean;
  /** $0.000001 units, the order's most it can cost, fee apart. */
  maxCost: number;
  /** $0.000001 units, the most fee it can be charged. */
  maxFee: number;
  /** The local date (`YYYY-MM-DD`) its cost counts against. */
  localDate: string;
  /** When it was committed (the core's clock, Unix milliseconds). */
  atMs: number;
}
/** `committed`: written; `repeat`: committed already with the same facts and source, and awaiting a resend (its state the commit or an unknown outcome, not ended), nothing written. */
export type OrderCommitResult = 'committed' | 'repeat';

/** A later step of a committed order. `accepted` must name Kalshi's order ID, `refused` its code. */
export interface OrderStepInput {
  orderKey: string;
  kind: OrderStepKind;
  atMs: number;
  orderId?: string;
  /** Kalshi's error code, or improvedbroccoli's own reason for not sending (lower case, digits, `_` and `-`). */
  code?: string;
  /**
   * An `amended` row's, and only its (KaDesk's decision 28): the largest price the order has had (as a yes price, $0.0001) and its largest count
   * (0.01 contracts), its new maximum cost and fee ($0.000001) worked out over them, and the local date the raise counts against (the
   * day it was seen, never before the commit's).
   */
  yesPrice?: number;
  /**
   * An `amended` row's largest count (above), or, on a `canceled` row only (KaDesk's decision 58 point 2), the contracts the cancel took off (the
   * unfilled part), 0.01 contracts, an integer 0 to 1,000,000: the day's cost gives that part of the order's cost back. Any other kind
   * carrying one is refused.
   */
  count?: number;
  maxCost?: number;
  maxFee?: number;
  localDate?: string;
}
/**
 * `added`; `other-order-id` (added, but an earlier row of the order named a different Kalshi order ID: one key may stand for two orders
 * on Kalshi; it takes precedence); `after-end` (added, but the order had already ended, so its state doesn't change: KaDesk's decision 25; an
 * amended row written so still counts in the day's cost); `repeat` (the same as the order's latest row, in kind, order ID, code and count;
 * or a `canceled` step with a count when the order already has a `canceled` row with a count at most as large; or an amended row that
 * raises nothing the order counts: nothing written); `not-committed` (no such order, nothing written).
 */
export type OrderStepResult = 'added' | 'other-order-id' | 'after-end' | 'repeat' | 'not-committed';

/** A committed order with its state. */
export interface CommittedOrder {
  orderKey: string;
  source: OrderSource;
  subaccount: number;
  ticker: string;
  eventTicker: string;
  bookSide: 'bid' | 'ask';
  yesPrice: number;
  count: number;
  immediateClose: boolean;
  maxCost: number;
  maxFee: number;
  localDate: string;
  committedAtMs: number;
  state: OrderState;
  /** The time of the state's row (the latest ending row, once the order has ended). */
  stateAtMs: number;
  /**
   * The largest maximum cost and fee among its commit and its amended rows (KaDesk's decision 28): what the day's cost counts. `maxCost` and
   * `maxFee` stay the commit's (a resend uses the commit's facts).
   */
  countedCost: number;
  countedFee: number;
  /** The largest price paid at its limit ($0.0001: the yes price for a bid, $1 less it for an ask) and the largest count among its commit and amended rows. */
  largestPaid: number;
  largestCount: number;
  /** The latest Kalshi order ID any of its rows names. */
  orderId?: string;
  /** The state row's code. */
  code?: string;
}

/** An order that has ended as `executed` or `canceled` (step 14), with whether improvedbroccoli asked for its cancel (a `cancel-asked` step). */
export interface EndedOrder {
  order: CommittedOrder;
  cancelAsked: boolean;
}

/** One row of an order's history. */
export interface OrderEvent {
  kind: OrderState | 'amended';
  atMs: number;
  orderId?: string;
  code?: string;
  /** An amended row's amounts and the local date its raise counts against (KaDesk's decision 28). */
  yesPrice?: number;
  count?: number;
  maxCost?: number;
  maxFee?: number;
  localDate?: string;
}

/**
 * What `backUpDaily` did (step 6c; KaDesk's decision 21 point 4):
 *  - `made`: a daily backup was made and checked, and the oldest daily backups beyond 3 were deleted;
 *  - `made-kept`: a daily backup was made and checked, but another daily backup that would have been deleted was kept, because the
 *    live file lacks some of its rows or it couldn't be read (or the folder couldn't be listed, and none was deleted): KaDesk's decision 24
 *    point 1 (the ledger only grows, so the live file was replaced or damaged);
 *  - `not-due`: a daily backup made in the 24 hours before `nowMs` is there, so nothing was done.
 */
export type DailyBackupResult = 'made' | 'made-kept' | 'not-due';

/** The methods the ledger's worker serves (the only way to reach the file). All are synchronous inside the worker. */
export interface LedgerApi {
  addFill(input: LedgerFillInput): AddFillResult;
  fillCount(): number;
  conflictCount(): number;
  getFill(tradeId: string): StoredFill | undefined;
  /** The subaccounts the ledger's fills name, ascending, with a fill that names none counted as the primary account (0); always includes 0. */
  fillSubaccounts(): number[];
  /** The fills with `tsMs` at or after `fromMs`, oldest first, in brief. */
  fillsSince(fromMs: number): FillBrief[];
  /**
   * A read only (the page's chart markers): the NEWEST `limit` (1 to 10,000) fills of one market and one account (`subaccount`, 0 to 63) with
   * `tsMs` at or after `fromMs`, returned oldest first (then by trade ID), each as the ledger holds its facts (not its raw text). Throws
   * 'a request could not be read' for a bad argument.
   */
  marketFills(ticker: string, fromMs: number, limit: number, subaccount: number): PrivateFill[];
  /**
   * Everything the ledger export needs (Kenning's decision 66): every fill, every subaccount, oldest first (by time, then trade ID), each with its subaccount
   * resolved as `marketFills` does (always set); and the latest version of every account record (any kind; the mapper picks), each with its kind,
   * key, its own time and Kalshi's item as received. Writes nothing.
   */
  exportSource(): { fills: PrivateFill[]; records: ExportRecord[] };
  /**
   * The markets the ledger's fills name (every subaccount, production rows; ascending), and those with a settlement record (its JSON's `ticker`) or a
   * market-result record (its key) (ascending, no repeats): what the records backfill reads to know which markets still need a result. Writes nothing.
   */
  backfillTickers(): { held: string[]; settled: string[] };
  /** The earliest of the fills' `tsMs` and the order events' own times, or undefined when the ledger holds neither (conflict copies and audit rows don't count). */
  earliestHeldMs(): number | undefined;
  /** The fill catch-up's mark (Kalshi's time, Unix ms, kept in the file's `meta`), or undefined when there is none or it can't be read. */
  fillMarkMs(): number | undefined;
  /** Keeps the catch-up's mark; throws 'a request could not be read' (writing nothing) for anything but a safe whole number above 0. */
  setFillMarkMs(ms: number): void;
  addRecord(input: LedgerRecordInput): AddRecordResult;
  /** Records kept (every version counted) of one kind, or of every kind. */
  recordCount(kind?: RecordKind): number;
  /** Every kept version of one record, oldest first. */
  getRecordVersions(kind: RecordKind, key: string): StoredRecord[];
  /** The latest `recordTimeMs` kept for a kind (and a subaccount, when given), or undefined when none has one. */
  latestRecordTimeMs(kind: RecordKind, subaccount?: number): number | undefined;
  schemaVersion(): number;
  /** SQLite's `PRAGMA quick_check` came back `ok`. */
  quickCheck(): boolean;
  /** Makes the daily backup when none was made in the 24 hours before `nowMs` (the core's clock, Unix milliseconds); keeps the newest 3. */
  backUpDaily(nowMs: number): DailyBackupResult;
  /** Commits an order before it's sent (step 7a). */
  commitOrder(input: OrderCommitInput): OrderCommitResult;
  /** Adds a later step to a committed order. */
  addOrderStep(input: OrderStepInput): OrderStepResult;
  /** The day's cost for a local date, $0.000001 units, counting the given subaccount's orders only (KaDesk's decision 58 point 1). */
  dayCost(localDate: string, subaccount: number): number;
  /** The latest local date any order was committed for. */
  latestLocalDate(): string | undefined;
  /** The orders not yet done, oldest commit first. */
  openOrders(): CommittedOrder[];
  /**
   * The orders whose state is `executed` or `canceled` with `stateAtMs` at or after `sinceMs`, newest end first, at most `limit` (1 to 1000);
   * `cancelAsked` is whether the order has a `cancel-asked` step. Throws 'a request could not be read' for a bad argument.
   */
  endedOrdersSince(sinceMs: number, limit: number): EndedOrder[];
  getOrder(orderKey: string): CommittedOrder | undefined;
  /** Every row of one order, oldest first. */
  orderSteps(orderKey: string): OrderEvent[];
  /** The key of the order whose rows first named this Kalshi order ID, or undefined. */
  orderKeyFor(orderId: string): string | undefined;
  /** Adds one row to the audit log (step 9c-iii). */
  addAudit(input: AuditInput): AuditAddResult;
  /** The audit rows, oldest first (`afterId` and `limit` bound the page). */
  auditRows(afterId?: number, limit?: number): AuditRow[];
  auditCount(): number;
}

export const LEDGER_METHODS = [
  'addFill',
  'fillCount',
  'conflictCount',
  'getFill',
  'fillSubaccounts',
  'fillsSince',
  'marketFills',
  'exportSource',
  'backfillTickers',
  'earliestHeldMs',
  'fillMarkMs',
  'setFillMarkMs',
  'addRecord',
  'recordCount',
  'getRecordVersions',
  'latestRecordTimeMs',
  'schemaVersion',
  'quickCheck',
  'backUpDaily',
  'commitOrder',
  'addOrderStep',
  'dayCost',
  'latestLocalDate',
  'openOrders',
  'endedOrdersSince',
  'getOrder',
  'orderSteps',
  'orderKeyFor',
  'addAudit',
  'auditRows',
  'auditCount',
] as const;
export type LedgerMethod = (typeof LEDGER_METHODS)[number];

/** What the worker thread is started with (`workerData`). */
export interface LedgerWorkerData {
  file: string;
  environment: LedgerEnvironment;
}

/** From the core to the worker. */
export type LedgerRequest = { type: 'call'; id: number; method: LedgerMethod; args: unknown[] } | { type: 'close' };

/**
 * From the worker to the core. `failed` and every `error` carry a fixed phrase only (never SQLite's text, which can hold a path or data).
 * After `failed` or `closed` the worker exits.
 */
export type LedgerReply =
  | { type: 'ready'; schemaVersion: number }
  | { type: 'failed'; reason: string }
  | { type: 'result'; id: number; ok: true; value: unknown }
  | { type: 'result'; id: number; ok: false; error: string }
  | { type: 'closed' };

/** The part of a `worker_threads` Worker the client uses (a test can supply its own). */
export interface LedgerWorkerLike {
  postMessage(message: LedgerRequest): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): unknown;
}

/** The ledger file of an environment, inside the run's data folder (a simulated run has a data folder of its own). */
export function ledgerFile(dataDir: string, environment: LedgerEnvironment): string {
  return path.join(dataDir, environment, 'ledger.db');
}

/**
 * The audit log (step 9c-iii, KaDesk's decision 40 point 5, KaDesk's decision 43 point 6): one row per order action and per stop the owner sets or clears, kept in
 * the ledger's append-only `audit_log` table. Fixed words and codes only: never a price, a count, an ID other than the order's key, or Kalshi's
 * text; a ticker only on an order's own row (an intent or a cancel).
 */
export type AuditKind = 'intent' | 'cancel' | 'lock' | 'unlock' | 'latch' | 'rearm';
export type AuditSource = 'core' | 'main';
export interface AuditInput {
  /** When it happened, Unix milliseconds by the source's clock (main's rows may come late, after a core restart). */
  atMs: number;
  source: AuditSource;
  kind: AuditKind;
  /** The order's key (its `client_order_id`): an intent that was given one, and a cancel. */
  orderKey?: string;
  /** The market: an intent's and a cancel's only. */
  ticker?: string;
  /**
   * What came of it, one fixed word (lower case, `-`): an intent `placed`, `not-placed`, `unknown` or `refused`; a cancel `canceled`,
   * `not-confirmed` or `refused`; main's `locked`, `unlocked`, `latched`, `rearmed` or `refused`.
   */
  outcome: string;
  /** The gateway's reason or Kalshi's error code (lower case, digits, `_` and `-`; `other` for one that isn't), `tripped` for a latch an order group's trip set, or `not-unlocked`. */
  code?: string;
}
export type AuditAddResult = 'added';
export interface AuditRow extends AuditInput {
  id: number;
  /** When the ledger's worker took it, Unix milliseconds. */
  receivedAtMs: number;
}
