/**
 * The committed orders (step 7a; KaDesk's decision 24 points 2 and 3; docs/order-entry.md, "The caps" and "The order ID and the retry rule"):
 * the ledger's `order_events` table, which is only ever added to. Before an order is sent the gateway commits it: its key, where it
 * came from, its subaccount, market and event, side, price and count, whether it's an immediate close, its maximum cost and fee, and the
 * local date it counts against. Each later step (accepted, refused, outcome unknown, cancel asked, canceled, executed) is a row of its
 * own, and an order's state is its latest row, until it ends: once a refused, canceled or executed row is written the order has ended
 * for good (KaDesk's decision 25). A later row is still kept but doesn't reopen it, and is answered `after-end` so the caller can tell; the
 * order's state is its latest ending row (a later ending report is Kalshi's newer word; two ending rows shouldn't happen when ending
 * steps are written only when sure, and the second one is answered `after-end`), and its `stateAtMs` that row's time. So a caller
 * writes an ending step only when it is sure.
 *
 * What the gateway (step 9) reads from here:
 *  - the day's cost: for a local date, the orders committed for it at their largest maximum cost plus largest maximum fee among their
 *    rows dated up to it, plus each earlier order's rise that day from its amended rows (an immediate close counts its fee only). It counts
 *    what can still cost money (KaDesk's decision 58 point 2): an order whose first ending row is `refused`, with no `unknown` or `accepted` row
 *    before it, counts nothing (a refusal after an unknown outcome may be only inferred: the order may have been placed), and one whose
 *    first ending row is `canceled` gets back the part of its cost that didn't fill (a `canceled` row's `count`: the contracts the cancel
 *    took off; never its fee; nothing when the order has an `amended` row); every other order counts in full. A commit of an order already committed with the same facts and source
 *    is a repeat, nothing written and counted once, but only while the order awaits a resend (its state is the commit or an unknown
 *    outcome, and it hasn't ended); in any other state it is refused ('the order is not awaiting a resend'), since Kalshi refuses a reused ID only while the
 *    first order is open. The same key with other facts is refused ('the order key is taken by another order'). A resend must use the
 *    stored facts (`getOrder`), never facts worked out again: a resend after local midnight would otherwise carry another date;
 *  - the orders not yet done: committed, and not ended (no refused, canceled or executed row): an order counts until its cancel is
 *    confirmed, and an unknown outcome counts;
 *  - the latest local date committed, so a clock set back never reopens an earlier day: the gateway takes the later of it and today.
 *    The store holds to it too: a new order's local date must be within a day of its time's UTC date (every time zone is), and not before
 *    the latest date committed ('the order is dated before the latest day committed'), so one wrongly dated row can't skew the days.
 *
 * The key is the order's `client_order_id` (a lower-case UUID, as improvedbroccoli makes them) or, for an order Kalshi lists without one (step 7b),
 * `kalshi:<Kalshi's order ID>`. A step names the order by its key and must follow its commit. A step the same as the order's latest row
 * (the same kind, order ID, code and count) is a repeat, and nothing is written; so is a `canceled` step with a count when the order
 * already has a `canceled` row (the same order ID and code) with a count at most as large, since the smallest count is what the day's cost
 * gives back (a smaller count is written). A step naming a Kalshi order ID when an earlier row of the
 * order named a different one is written, and answered `other-order-id`, so the caller hears that one key may stand for two orders on
 * Kalshi (once two IDs are named, every later step naming one is answered so).
 *
 * An order changed on Kalshi after it was committed (amended to a higher price or count, from the website say) gets an `amended` row
 * (KaDesk's decision 28): the largest price (as a yes price) and count the order has had, its new maximum cost and fee worked out by the caller
 * over them, and the local date the raise counts against (the day it was seen; never before the commit's date, and within a day of its
 * time's UTC date). It names no order ID or code, never changes the order's state (the state, the repeat rule and a resend look past
 * amended rows), and is written only when it raises the order's largest maximum cost or fee, or its largest price paid or count (else it
 * is a `repeat`, nothing written; after the end it is written and answered `after-end`). Each day counts how much each order's largest
 * maximum cost and largest maximum fee grew that day (KaDesk's decision 28 point 2): the commit's day counts its largest among the rows dated up to
 * it, and a later day with an amended row counts the rise over the rows dated before it; summed over the days, an order counts at its
 * largest once. The latest local date (and the date rule for a new commit) takes amended rows' dates too.
 *
 * Every function takes the store's open connection and runs inside one of the store's calls (one at a time, on the ledger's worker),
 * each write in one `BEGIN IMMEDIATE` transaction. Input is checked before anything is written; anything malformed throws
 * 'an order could not be read' and writes nothing. Integers stay integers (improvedbroccoli's units, money.ts). Nothing here logs.
 */
import type { DatabaseSync } from 'node:sqlite';
import { ORDER_STEP_KINDS } from './types';
import type {
  CommittedOrder,
  EndedOrder,
  LedgerEnvironment,
  OrderCommitInput,
  OrderCommitResult,
  OrderEvent,
  OrderSource,
  OrderState,
  OrderStepInput,
  OrderStepKind,
  OrderStepResult,
} from './types';

export const BAD_ORDER = 'an order could not be read';
export const ORDER_KEY_TAKEN = 'the order key is taken by another order';
export const NOT_AWAITING_RESEND = 'the order is not awaiting a resend';
export const DATED_BEFORE = 'the order is dated before the latest day committed';
/** What the store says for a bad argument to a query (the same phrase `fillsSince` and `auditRows` use; the worker passes it through). */
const BAD_REQUEST = 'a request could not be read';
/** The most orders `endedOrdersSince` hands back at once. */
const ENDED_LIMIT_MAX = 1000;

/** Version 3 adds `order_events`. No CHECK on `kind` or `source`: the code checks them, so a later kind needs no table rebuild. */
export const ORDER_TABLES = `
CREATE TABLE order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_key TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('demo','production')),
  kind TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  source TEXT,
  subaccount INTEGER,
  ticker TEXT,
  event_ticker TEXT,
  book_side TEXT,
  yes_price INTEGER,
  count INTEGER,
  immediate_close INTEGER,
  max_cost INTEGER,
  max_fee INTEGER,
  local_date TEXT,
  order_id TEXT,
  code TEXT
);
CREATE UNIQUE INDEX order_events_one_commit ON order_events (order_key) WHERE kind = 'committed';
CREATE INDEX order_events_by_key ON order_events (order_key, id);
CREATE INDEX order_events_by_date ON order_events (local_date) WHERE kind = 'committed';
CREATE INDEX IF NOT EXISTS order_events_by_order_id ON order_events (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS order_events_amended_by_date ON order_events (local_date) WHERE kind = 'amended';
`;

/** The lookup by Kalshi's order ID (step 7b): made with the table, and on every open for a file made before it was added. */
export const ORDER_ID_INDEX = 'CREATE INDEX IF NOT EXISTS order_events_by_order_id ON order_events (order_id) WHERE order_id IS NOT NULL';

/** A lower-case UUID: the key of an order improvedbroccoli made (its `client_order_id`). */
export const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = LOWER_UUID;
const KALSHI_KEY = /^kalshi:[^\p{Cc}]{1,200}$/u;
const TEXT = /^[^\p{Cc}]{1,200}$/u;
const CODE = /^[a-z0-9_-]{1,64}$/;
const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_SUBACCOUNT = 63;
const MAX_PRICE = 10_000;
/** 0.01-contract units: the order client's own limit (`MAX_CREATE_COUNT`, 10,000 contracts). */
export const MAX_COUNT = 1_000_000;
/** $0.000001 units: $1,000,000 per order, far above any phase's cap. A day's sum passes 2^53 only after thousands of such orders; then
 * node:sqlite throws, which the worker reports as a failed call, so it fails closed. */
export const MAX_MONEY = 1_000_000_000_000;
const DAY_MS = 86_400_000;
const TERMINAL: readonly OrderStepKind[] = ['refused', 'canceled', 'executed'];
/** The ending kinds as an SQL list (built from fixed constants, never from input), so every query names the same ones. */
const TERMINAL_SQL = TERMINAL.map((k) => `'${k}'`).join(', ');
/** The rows that carry what an order counts (KaDesk's decision 28): its commit and its amended rows. */
const COUNTED_SQL = "'committed', 'amended'";

/**
 * The cost an order counts in a day's rise (KaDesk's decision 58 point 2; `dayCost`'s `o` rows). Its first ending row being a cancel gives back the
 * part that didn't fill: `given_back` is the smallest count its canceled rows carry (the contracts the cancel took off), `largest` its
 * largest count, and the rise counted is `rise * (largest - given_back) / largest` rounded up. A give-back that is missing, below 0 or
 * above `largest` (or a `largest` that isn't positive) gives nothing back: it fails closed. So does an order with any `amended` row: its
 * cost isn't proportional to its count (a price or count changed elsewhere, priced by a floor). Integer arithmetic only: the product
 * stays under 2^63 (MAX_MONEY times MAX_COUNT is 1e18).
 */
const COST_COUNTED = `(CASE WHEN o.first_end = 'canceled' AND o.amended_rows = 0 AND o.largest > 0 AND o.given_back BETWEEN 0 AND o.largest
  THEN ((o.cost_to - o.cost_before) * (o.largest - o.given_back) + o.largest - 1) / o.largest
  ELSE o.cost_to - o.cost_before END)`;

/** The lookup of amended rows by local date (step 7b-iii): made with the table, and on every open for a file made before it was added. */
export const AMENDED_DATE_INDEX = "CREATE INDEX IF NOT EXISTS order_events_amended_by_date ON order_events (local_date) WHERE kind = 'amended'";

function bad(): never {
  throw new Error(BAD_ORDER);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}

function isKey(v: unknown): v is string {
  return typeof v === 'string' && (UUID.test(v) || KALSHI_KEY.test(v));
}

/** A real calendar date, `YYYY-MM-DD`. */
export function isLocalDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = LOCAL_DATE.exec(v);
  if (m === null) return false;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

interface CheckedCommit {
  orderKey: string;
  source: OrderSource;
  subaccount: number;
  ticker: string;
  eventTicker: string;
  bookSide: 'bid' | 'ask';
  yesPrice: number;
  count: number;
  immediateClose: 0 | 1;
  maxCost: number;
  maxFee: number;
  localDate: string;
  atMs: number;
}

function checkCommit(input: unknown): CheckedCommit {
  if (!isObject(input)) return bad();
  const { orderKey, source, subaccount, ticker, eventTicker, bookSide, yesPrice, count, immediateClose, maxCost, maxFee, localDate, atMs } = input;
  if (!isKey(orderKey)) return bad();
  if (source !== 'improvedbroccoli' && source !== 'kalshi') return bad();
  if (source === 'improvedbroccoli' && !UUID.test(orderKey)) return bad(); // improvedbroccoli's own orders carry the UUID it made
  if (!isInt(subaccount, 0, MAX_SUBACCOUNT)) return bad();
  if (typeof ticker !== 'string' || !TEXT.test(ticker)) return bad();
  if (typeof eventTicker !== 'string' || !TEXT.test(eventTicker)) return bad();
  if (bookSide !== 'bid' && bookSide !== 'ask') return bad();
  if (!isInt(yesPrice, 1, MAX_PRICE - 1)) return bad();
  if (!isInt(count, 1, MAX_COUNT)) return bad();
  if (typeof immediateClose !== 'boolean') return bad();
  if (!isInt(maxCost, 0, MAX_MONEY) || !isInt(maxFee, 0, MAX_MONEY)) return bad();
  if (!immediateClose && maxCost < 1) return bad(); // an order that isn't an immediate close always costs something
  if (!isLocalDate(localDate)) return bad();
  if (!isInt(atMs, 0, Number.MAX_SAFE_INTEGER)) return bad();
  // Every time zone's date is within a day of UTC's.
  if (Math.abs(Date.parse(`${localDate}T00:00:00Z`) / DAY_MS - Math.floor(atMs / DAY_MS)) > 1) return bad();
  return {
    orderKey,
    source,
    subaccount,
    ticker,
    eventTicker,
    bookSide,
    yesPrice,
    count,
    immediateClose: immediateClose ? 1 : 0,
    maxCost,
    maxFee,
    localDate,
    atMs,
  };
}

interface CheckedStep {
  orderKey: string;
  kind: OrderStepKind;
  atMs: number;
  orderId: string | null;
  code: string | null;
  /** An amended row's (KaDesk's decision 28); null for every other kind. */
  amounts: { yesPrice: number; count: number; maxCost: number; maxFee: number; localDate: string } | null;
  /** A canceled row's (KaDesk's decision 58 point 2): the contracts the cancel took off, 0.01-contract units; null when it carries none or for every other kind. */
  takenOff: number | null;
}

function checkStep(input: unknown): CheckedStep {
  if (!isObject(input)) return bad();
  const { orderKey, kind, atMs, orderId, code, yesPrice, count, maxCost, maxFee, localDate } = input;
  if (!isKey(orderKey)) return bad();
  if (typeof kind !== 'string' || !(ORDER_STEP_KINDS as readonly string[]).includes(kind)) return bad();
  if (!isInt(atMs, 0, Number.MAX_SAFE_INTEGER)) return bad();
  if (orderId !== undefined && (typeof orderId !== 'string' || !TEXT.test(orderId))) return bad();
  if (code !== undefined && (typeof code !== 'string' || !CODE.test(code))) return bad();
  if (kind === 'accepted' && orderId === undefined) return bad(); // accepted names Kalshi's order ID
  if (kind === 'refused' && code === undefined) return bad(); // refused names why
  // That answer means the order rests from an earlier try, so it never ends the order (KaDesk's decision 26 point 4).
  if (kind === 'refused' && code === 'order_already_exists') return bad();
  if (kind === 'amended') {
    // It carries only what the order counts now: no order ID, no code (KaDesk's decision 28).
    if (orderId !== undefined || code !== undefined) return bad();
    if (!isInt(yesPrice, 1, MAX_PRICE - 1) || !isInt(count, 1, MAX_COUNT) || !isInt(maxCost, 0, MAX_MONEY) || !isInt(maxFee, 0, MAX_MONEY)) return bad();
    if (!isLocalDate(localDate)) return bad();
    // Every time zone's date is within a day of UTC's.
    if (Math.abs(Date.parse(`${localDate}T00:00:00Z`) / DAY_MS - Math.floor(atMs / DAY_MS)) > 1) return bad();
    return { orderKey, kind: 'amended', atMs, orderId: null, code: null, amounts: { yesPrice, count, maxCost, maxFee, localDate }, takenOff: null };
  }
  // only an amended row carries them (a canceled row may carry a count)
  if (yesPrice !== undefined || maxCost !== undefined || maxFee !== undefined || localDate !== undefined) return bad();
  let takenOff: number | null = null;
  if (count !== undefined) {
    if (kind !== 'canceled' || !isInt(count, 0, MAX_COUNT)) return bad();
    takenOff = count;
  }
  return { orderKey, kind: kind as OrderStepKind, atMs, orderId: orderId ?? null, code: code ?? null, amounts: null, takenOff };
}

function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite already rolled the transaction back
    }
    throw err;
  }
}

const COMMIT_COLUMNS =
  'order_key, environment, kind, at_ms, source, subaccount, ticker, event_ticker, book_side, yes_price, count, immediate_close, max_cost, max_fee, local_date';

type Row = Record<string, unknown>;

/** Whether an order has ended: it has a refused, canceled or executed row (KaDesk's decision 25). */
function hasEnded(db: DatabaseSync, orderKey: string): boolean {
  const row = db
    .prepare(`SELECT EXISTS (SELECT 1 FROM order_events WHERE order_key = ? AND kind IN (${TERMINAL_SQL})) AS e`)
    .get(orderKey) as { e: number | bigint };
  return Number(row.e) === 1;
}

/** Commits an order before it's sent (KaDesk's decision 24 point 3). The same key with the same facts again is a `repeat`; with other facts, refused. */
export function commitOrder(db: DatabaseSync, environment: LedgerEnvironment, input: OrderCommitInput): OrderCommitResult {
  const c = checkCommit(input);
  return inTransaction(db, () => {
    const kept = db
      .prepare(
        `SELECT source, subaccount, ticker, event_ticker, book_side, yes_price, count, immediate_close, max_cost, max_fee, local_date FROM order_events WHERE order_key = ? AND kind = 'committed'`,
      )
      .get(c.orderKey) as Row | undefined;
    if (kept !== undefined) {
      const same =
        kept['source'] === c.source &&
        Number(kept['subaccount']) === c.subaccount &&
        kept['ticker'] === c.ticker &&
        kept['event_ticker'] === c.eventTicker &&
        kept['book_side'] === c.bookSide &&
        Number(kept['yes_price']) === c.yesPrice &&
        Number(kept['count']) === c.count &&
        Number(kept['immediate_close']) === c.immediateClose &&
        Number(kept['max_cost']) === c.maxCost &&
        Number(kept['max_fee']) === c.maxFee &&
        kept['local_date'] === c.localDate;
      if (!same) throw new Error(ORDER_KEY_TAKEN);
      const latest = db.prepare("SELECT kind FROM order_events WHERE order_key = ? AND kind <> 'amended' ORDER BY id DESC LIMIT 1").get(c.orderKey) as Row;
      if (latest['kind'] !== 'committed' && latest['kind'] !== 'unknown') throw new Error(NOT_AWAITING_RESEND);
      if (hasEnded(db, c.orderKey)) throw new Error(NOT_AWAITING_RESEND); // an ended order is never resent (KaDesk's decision 25)
      return 'repeat';
    }
    const latestDate = db.prepare(`SELECT MAX(local_date) AS d FROM order_events WHERE kind IN (${COUNTED_SQL})`).get() as { d: string | null };
    if (latestDate.d !== null && c.localDate < latestDate.d) throw new Error(DATED_BEFORE);
    db.prepare(`INSERT INTO order_events (${COMMIT_COLUMNS}) VALUES (?, ?, 'committed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      c.orderKey,
      environment,
      c.atMs,
      c.source,
      c.subaccount,
      c.ticker,
      c.eventTicker,
      c.bookSide,
      c.yesPrice,
      c.count,
      c.immediateClose,
      c.maxCost,
      c.maxFee,
      c.localDate,
    );
    return 'committed';
  });
}

/** Adds a later step to a committed order. `not-committed` (nothing written) for a key with no commit; `repeat` for the same as its latest row. */
export function addOrderStep(db: DatabaseSync, environment: LedgerEnvironment, input: OrderStepInput): OrderStepResult {
  const s = checkStep(input);
  return inTransaction(db, () => {
    const committed = db.prepare("SELECT 1 AS found FROM order_events WHERE order_key = ? AND kind = 'committed'").get(s.orderKey);
    if (committed === undefined) return 'not-committed';
    if (s.amounts !== null) {
      const a = s.amounts;
      const top = db
        .prepare(
          `SELECT MAX(a.max_cost) AS c, MAX(a.max_fee) AS f, MAX(a.count) AS n, k.book_side AS side, k.local_date AS d,
            MAX(CASE k.book_side WHEN 'bid' THEN a.yes_price ELSE ${MAX_PRICE} - a.yes_price END) AS p
          FROM order_events a JOIN order_events k ON k.order_key = a.order_key AND k.kind = 'committed'
          WHERE a.order_key = ? AND a.kind IN (${COUNTED_SQL})`,
        )
        .get(s.orderKey) as Row;
      if (a.localDate < (top['d'] as string)) return bad(); // a raise never counts before the order's own day
      const paid = top['side'] === 'bid' ? a.yesPrice : MAX_PRICE - a.yesPrice;
      // It raises nothing the order counts, nor its largest price paid or count: nothing to write.
      if (a.maxCost <= Number(top['c']) && a.maxFee <= Number(top['f']) && paid <= Number(top['p']) && a.count <= Number(top['n'])) return 'repeat';
      const ended = hasEnded(db, s.orderKey);
      db.prepare(
        "INSERT INTO order_events (order_key, environment, kind, at_ms, yes_price, count, max_cost, max_fee, local_date) VALUES (?, ?, 'amended', ?, ?, ?, ?, ?, ?)",
      ).run(s.orderKey, environment, s.atMs, a.yesPrice, a.count, a.maxCost, a.maxFee, a.localDate);
      return ended ? 'after-end' : 'added';
    }
    // Once Kalshi has accepted the order, an unknown outcome (a create's late timeout or `order_already_exists`) tells nothing new, and
    // writing it would make the order look as if it awaited a resend: it is taken as a repeat.
    if (s.kind === 'unknown' && db.prepare("SELECT 1 AS found FROM order_events WHERE order_key = ? AND kind = 'accepted' LIMIT 1").get(s.orderKey) !== undefined) {
      return 'repeat';
    }
    const latest = db.prepare("SELECT kind, order_id, code, count FROM order_events WHERE order_key = ? AND kind <> 'amended' ORDER BY id DESC LIMIT 1").get(s.orderKey) as Row;
    if (s.kind === 'canceled' && s.takenOff !== null) {
      // The smallest count an order's canceled rows carry is what the day's cost gives back, so a canceled row with a count is a repeat when
      // the order already has one (same order ID and code) with a count at most as large: its give-back is as large or larger, and the
      // smallest wins. A smaller count is written. Other sources can't add rows without bound this way.
      const smaller = db
        .prepare("SELECT 1 AS found FROM order_events WHERE order_key = ? AND kind = 'canceled' AND count <= ? AND order_id IS ? AND code IS ? LIMIT 1")
        .get(s.orderKey, s.takenOff, s.orderId, s.code);
      if (smaller !== undefined) return 'repeat';
    } else if (latest['kind'] === s.kind && (latest['order_id'] ?? null) === s.orderId && (latest['code'] ?? null) === s.code && (latest['count'] ?? null) === s.takenOff) return 'repeat';
    const ended = hasEnded(db, s.orderKey);
    const otherId =
      s.orderId !== null &&
      db.prepare('SELECT 1 AS found FROM order_events WHERE order_key = ? AND order_id IS NOT NULL AND order_id <> ? LIMIT 1').get(s.orderKey, s.orderId) !==
        undefined;
    db.prepare('INSERT INTO order_events (order_key, environment, kind, at_ms, order_id, code, count) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      s.orderKey,
      environment,
      s.kind,
      s.atMs,
      s.orderId,
      s.code,
      s.takenOff,
    );
    return otherId ? 'other-order-id' : ended ? 'after-end' : 'added';
  });
}

/**
 * The day's cost for a local date (`$0.000001`; KaDesk's decision 28 point 2): for each order committed for it, or with an amended row dated it,
 * how much its largest maximum cost and its largest maximum fee grew that day: the largest among its rows dated up to the day, less the
 * largest among those dated before it (none for its commit's day). An immediate close counts its fee only.
 *
 * It counts what can still cost money (KaDesk's decision 58 point 2, the owner's choice of 2026-11-21): an order whose first ending row (the
 * smallest id among its refused, canceled and executed rows) is `refused`, and that no `unknown` or `accepted` row came before (the lookup
 * writes `refused` when Kalshi's lists show nothing after an unknown outcome, which proves nothing), counts nothing, neither cost nor
 * fee, on any day; one whose first ending row is `canceled` counts its cost less the part the cancel took off ({@link COST_COUNTED}; none
 * when the order has an `amended` row), its fee in full; every other
 * order (open, unknown, accepted, cancel asked, executed) counts in full. An order's cancel reaching back to its commit's day lowers that
 * day's figure.
 *
 * It counts the given subaccount's orders only (KaDesk's decision 58 point 1, the owner's choice of 2026-11-21): the trading account's, never the
 * primary account's (phase 1's gate orders, or the owner's own on Kalshi's site, which the ledger adds as "placed elsewhere"). An order's
 * amended rows follow its committed row's subaccount.
 */
export function dayCost(db: DatabaseSync, localDate: string, subaccount: number): number {
  if (!isLocalDate(localDate) || !isInt(subaccount, 0, MAX_SUBACCOUNT)) return bad();
  const upTo = (column: 'max_cost' | 'max_fee', op: '<=' | '<'): string =>
    `(SELECT MAX(a.${column}) FROM order_events a WHERE a.order_key = c.order_key AND a.kind IN (${COUNTED_SQL}) AND a.local_date ${op} ?)`;
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN o.clean_refusal = 1 THEN 0 WHEN o.immediate_close = 1 THEN o.fee_to - o.fee_before ELSE ${COST_COUNTED} + (o.fee_to - o.fee_before) END), 0) AS total
      FROM (
        SELECT c.immediate_close,
          ${upTo('max_cost', '<=')} AS cost_to, COALESCE(${upTo('max_cost', '<')}, 0) AS cost_before,
          ${upTo('max_fee', '<=')} AS fee_to, COALESCE(${upTo('max_fee', '<')}, 0) AS fee_before,
          (SELECT f.kind FROM order_events f WHERE f.order_key = c.order_key AND f.kind IN (${TERMINAL_SQL}) ORDER BY f.id LIMIT 1) AS first_end,
          COALESCE((SELECT 1 FROM order_events r WHERE r.order_key = c.order_key AND r.kind = 'refused'
            AND r.id = (SELECT MIN(e.id) FROM order_events e WHERE e.order_key = c.order_key AND e.kind IN (${TERMINAL_SQL}))
            AND NOT EXISTS (SELECT 1 FROM order_events u WHERE u.order_key = c.order_key AND u.kind IN ('unknown', 'accepted') AND u.id < r.id)), 0) AS clean_refusal,
          (SELECT COUNT(*) FROM order_events m WHERE m.order_key = c.order_key AND m.kind = 'amended') AS amended_rows,
          (SELECT MIN(g.count) FROM order_events g WHERE g.order_key = c.order_key AND g.kind = 'canceled') AS given_back,
          (SELECT MAX(b.count) FROM order_events b WHERE b.order_key = c.order_key AND b.kind IN (${COUNTED_SQL})) AS largest
        FROM order_events c
        WHERE c.kind = 'committed' AND c.subaccount = ? AND c.order_key IN (
          SELECT order_key FROM order_events WHERE kind = 'committed' AND local_date = ?
          UNION SELECT order_key FROM order_events WHERE kind = 'amended' AND local_date = ?)
      ) o`,
    )
    .get(localDate, localDate, localDate, localDate, subaccount, localDate, localDate) as { total: number | bigint };
  return Number(row.total);
}

/** The latest local date any order was committed for, or any raise counted against (KaDesk's decision 28), or undefined when none was. */
export function latestLocalDate(db: DatabaseSync): string | undefined {
  const row = db.prepare(`SELECT MAX(local_date) AS d FROM order_events WHERE kind IN (${COUNTED_SQL})`).get() as { d: string | null };
  return row.d === null ? undefined : row.d;
}

const ORDER_SELECT = `SELECT c.order_key, c.source, c.subaccount, c.ticker, c.event_ticker, c.book_side, c.yes_price, c.count, c.immediate_close,
  c.max_cost, c.max_fee, c.local_date, c.at_ms AS committed_at_ms,
  l.kind AS state, l.at_ms AS state_at_ms, l.code AS code,
  (SELECT o.order_id FROM order_events o WHERE o.order_key = c.order_key AND o.order_id IS NOT NULL ORDER BY o.id DESC LIMIT 1) AS order_id,
  (SELECT MAX(a.max_cost) FROM order_events a WHERE a.order_key = c.order_key AND a.kind IN (${COUNTED_SQL})) AS counted_cost,
  (SELECT MAX(a.max_fee) FROM order_events a WHERE a.order_key = c.order_key AND a.kind IN (${COUNTED_SQL})) AS counted_fee,
  (SELECT MAX(CASE c.book_side WHEN 'bid' THEN a.yes_price ELSE ${MAX_PRICE} - a.yes_price END) FROM order_events a
    WHERE a.order_key = c.order_key AND a.kind IN (${COUNTED_SQL})) AS largest_paid,
  (SELECT MAX(a.count) FROM order_events a WHERE a.order_key = c.order_key AND a.kind IN (${COUNTED_SQL})) AS largest_count
  FROM order_events c
  JOIN order_events l ON l.id = COALESCE(
    (SELECT MAX(t.id) FROM order_events t WHERE t.order_key = c.order_key AND t.kind IN (${TERMINAL_SQL})),
    (SELECT MAX(x.id) FROM order_events x WHERE x.order_key = c.order_key AND x.kind <> 'amended'))
  WHERE c.kind = 'committed'`;

function rowToOrder(r: Row): CommittedOrder {
  const out: CommittedOrder = {
    orderKey: r['order_key'] as string,
    source: r['source'] as OrderSource,
    subaccount: Number(r['subaccount']),
    ticker: r['ticker'] as string,
    eventTicker: r['event_ticker'] as string,
    bookSide: r['book_side'] as 'bid' | 'ask',
    yesPrice: Number(r['yes_price']),
    count: Number(r['count']),
    immediateClose: Number(r['immediate_close']) === 1,
    maxCost: Number(r['max_cost']),
    maxFee: Number(r['max_fee']),
    localDate: r['local_date'] as string,
    committedAtMs: Number(r['committed_at_ms']),
    state: r['state'] as OrderState,
    stateAtMs: Number(r['state_at_ms']),
    countedCost: Number(r['counted_cost']),
    countedFee: Number(r['counted_fee']),
    largestPaid: Number(r['largest_paid']),
    largestCount: Number(r['largest_count']),
  };
  if (r['order_id'] !== null) out.orderId = r['order_id'] as string;
  if (r['code'] !== null) out.code = r['code'] as string;
  return out;
}

/**
 * The orders not yet done (committed and not ended: no refused, canceled or executed row), oldest commit first. Immediate closes are among them
 * (the open-orders cap leaves them out: KaDesk's decision 15 point 4), and so is an order committed but never sent (a stop between the commit and
 * the send): its `committedAtMs` and `stateAtMs` let the caller find it (step 7b).
 */
export function openOrders(db: DatabaseSync): CommittedOrder[] {
  const rows = db.prepare(`${ORDER_SELECT} AND l.kind NOT IN (${TERMINAL.map(() => '?').join(', ')}) ORDER BY c.id`).all(...TERMINAL) as Row[];
  return rows.map(rowToOrder);
}

/**
 * The orders that have ended as `executed` or `canceled` (a refused order isn't one), with `stateAtMs` (the time of the latest ending row)
 * at or after `sinceMs`, newest end first (then by key, so ties come in a fixed order), at most `limit`. `cancelAsked` is whether the order has
 * a `cancel-asked` step, at any time: a cancel improvedbroccoli asked for ends as `canceled` after it, and one made on Kalshi's side (the site, the
 * kill switch's sweep, Kalshi itself) has none. One query for the lot (step 14). A bad argument throws 'a request could not be read'
 * (`sinceMs` a finite number, 0 or more; `limit` a whole number from 1 to 1000), reading nothing.
 */
export function endedOrdersSince(db: DatabaseSync, sinceMs: number, limit: number): EndedOrder[] {
  if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs < 0) throw new Error(BAD_REQUEST);
  if (!isInt(limit, 1, ENDED_LIMIT_MAX)) throw new Error(BAD_REQUEST);
  const rows = db
    .prepare(
      `SELECT q.*, EXISTS (SELECT 1 FROM order_events k WHERE k.order_key = q.order_key AND k.kind = 'cancel-asked') AS cancel_asked
      FROM (${ORDER_SELECT} AND l.kind IN ('executed', 'canceled') AND l.at_ms >= ?) q
      ORDER BY q.state_at_ms DESC, q.order_key LIMIT ?`,
    )
    .all(sinceMs, limit) as Row[];
  return rows.map((r) => ({ order: rowToOrder(r), cancelAsked: Number(r['cancel_asked']) === 1 }));
}

/** One committed order with its state, or undefined. */
export function getOrder(db: DatabaseSync, orderKey: string): CommittedOrder | undefined {
  if (!isKey(orderKey)) return bad(); // a malformed key is a caller's fault, never "no such order"

  const r = db.prepare(`${ORDER_SELECT} AND c.order_key = ?`).get(orderKey) as Row | undefined;
  return r === undefined ? undefined : rowToOrder(r);
}

/**
 * The key of the order a Kalshi order ID belongs to: the order whose rows first named it, or undefined when none did. The private feed's
 * update for an order improvedbroccoli made but without its `client_order_id` is matched to the order this way (step 7b).
 */
export function orderKeyFor(db: DatabaseSync, orderId: string): string | undefined {
  if (typeof orderId !== 'string' || !TEXT.test(orderId)) return bad();
  const row = db.prepare('SELECT order_key FROM order_events WHERE order_id = ? ORDER BY id LIMIT 1').get(orderId) as { order_key: string } | undefined;
  return row?.order_key;
}

/** Every row of one order, oldest first: the commit, then each step (an amended row with its amounts). */
export function orderSteps(db: DatabaseSync, orderKey: string): OrderEvent[] {
  if (!isKey(orderKey)) return bad();
  const rows = db
    .prepare('SELECT kind, at_ms, order_id, code, yes_price, count, max_cost, max_fee, local_date FROM order_events WHERE order_key = ? ORDER BY id')
    .all(orderKey) as Row[];
  return rows.map((r) => {
    const e: OrderEvent = { kind: r['kind'] as OrderEvent['kind'], atMs: Number(r['at_ms']) };
    if (r['order_id'] !== null) e.orderId = r['order_id'] as string;
    if (r['code'] !== null) e.code = r['code'] as string;
    if (e.kind === 'amended') {
      e.yesPrice = Number(r['yes_price']);
      e.count = Number(r['count']);
      e.maxCost = Number(r['max_cost']);
      e.maxFee = Number(r['max_fee']);
      e.localDate = r['local_date'] as string;
    }
    return e;
  });
}
