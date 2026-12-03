/**
 * The margin (perps) account's signed reads (the perps phase's step 3; decision 32; docs/kalshi-facts.md, "Perpetuals: orders, exit
 * triggers and the account"): whether margin is on for the account, its perps API tier, its fee rates, its balance per subaccount and
 * its positions; and, as the perps gateway's limits read them before decision 53 cut the gateway, its fills, its funding payments, its
 * risk (each position's mark and estimated liquidation price), and the margin exchange's status (a public read, unsigned). Read-only: no
 * order, no transfer. The account view reads the positions and the balance (the chart-first window's step 3b).
 *
 * - **The day's fills** (`fillsSince`): every page from `min_ts` on, never a `max_ts`. Kalshi's spec calls both a "Unix timestamp"
 *   with no unit (seconds elsewhere in perps, unverified here): were it milliseconds, a `max_ts` in seconds would answer no fill at
 *   all and the day's loss would read as nothing, while a `min_ts` in seconds only answers more. The caller keeps the fills of its day
 *   by each fill's own time, and asks from a minute before its day starts (Kalshi filters fills "after" `min_ts`, and a fill in the
 *   day's first second must not fall out). More pages than `MAX_FILL_PAGES` rejects, and so does a full page with no cursor: a day's
 *   loss is never counted from part of the day. A fill read on two pages (a list that shifted between them) is kept once, by its ID.
 * - **Every subaccount, or one** (decision 50's 121a): the positions, the fills and the funding history take an optional `subaccount`,
 *   an integer 0 to 63 (Kalshi's numbered accounts), sent as the order client's `accountQuery` does: left out when undefined, when
 *   Kalshi reads "all subaccounts". A subaccount outside 0 to 63 rejects before anything is sent. A fill carries no subaccount, so a
 *   read of one subaccount's fills rests on Kalshi's filter alone.
 *
 * - **Signed with the read key** the caller gives at each call (`ReadAuth`), never kept here. Every call is a `get` on the perps
 *   `KalshiPublicClient` (rest-wiring.ts: its own limiter, since perps reads have a budget of their own at Kalshi), whose base
 *   address ends in `/trade-api/v2`, so the signed path is `/trade-api/v2/margin/...` or `/trade-api/v2/account/limits/perps`.
 * - **Units,** as margin-parse.ts: dollars in $0.000001 units (signed where Kalshi's can be negative), counts in 0.01-contract units
 *   (a short position is negative), fee rates and other ratios as exact plain decimal text, never computed with here.
 * - **Fail closed.** A reply that can't be read rejects whole, with a fixed message that names the read and the field and never a value:
 *   a position, a subaccount's balance or a fee rate that can't be read is never left out, since a gateway that saw fewer positions
 *   than there are, or no fee where there is one, could let through what the limits refuse. A read Kalshi refuses rejects with the
 *   client's own error (`KalshiHttpError`), which carries some of Kalshi's reply text: a caller logs only its own fixed phrases.
 * - **Kalshi's words kept as text:** `subaccount_type` (Kalshi adds kinds: `swaps` came on 2026-11-19) and the API tier. Only
 *   `isolated` counts as isolated anywhere that asks.
 */
import { parseDecimal, QUANTITY_SCALE } from '../money';
import type { ReadAuth } from './client';
import { toPlainDecimal } from './decimal';
import type { MarginHttp } from './margin-client';
import { PERP_PRICE_SCALE } from './margin-parse';
import { isoToMs } from './parse';
import { Priority } from './rate-limiter';
import type { Raw } from './types';

/** The perps API tier and its two buckets (`GET /account/limits/perps`). */
export interface PerpsApiLimits {
  /** Kalshi's word, as sent (`basic`, `advanced`, ...). */
  usageTier: string;
  /** Tokens a second, and the most the bucket holds. */
  read: { refillRate: number; capacity: number };
  write: { refillRate: number; capacity: number };
}

/** Fee rates per margin market (`GET /margin/fee_tiers`): fractions of notional, as exact decimal text (`"0.0005"` is 5 bps). */
export interface PerpFeeRates {
  maker: ReadonlyMap<string, string>;
  taker: ReadonlyMap<string, string>;
}

/** One subaccount's balance (`GET /margin/balance`). Dollars in $0.000001 units. */
export interface PerpSubaccountBalance {
  /** 0 the primary account, 1 to 63 numbered subaccounts, 64 to 4095 a market's isolated subaccount. */
  subaccount: number;
  /** Kalshi's word: `cross`, `isolated`, `auto_rebalance`, `managed_isolated`, `swaps`, or a later one. */
  subaccountType: string;
  positionValue: number;
  accountEquity: number;
  maintenanceMargin: number;
  initialMargin: number;
  /** 0 unless the read asked for the available balance. */
  restingOrdersMargin: number;
  /** 0 unless the read asked for the available balance. */
  availableBalance: number;
}

export interface PerpBalance {
  subaccounts: PerpSubaccountBalance[];
  /** Across every subaccount; null when Kalshi left it out (a key restricted to one subaccount). */
  settledFunds: number | null;
}

/** One open position (`GET /margin/positions`). */
export interface PerpPosition {
  subaccount: number;
  subaccountType: string;
  ticker: string;
  /** 0.01-contract units: positive long, negative short. */
  position: number;
  /** $0.000001 units: the weighted average entry price per contract. */
  entryPrice: number;
  /** $0.000001 units, signed, before fees. */
  unrealizedPnl: number;
  /** $0.000001 units; null when Kalshi can't attribute it (a portfolio-margined position). */
  marginUsed: number | null;
  /** $0.000001 units: fees over the open position's life. */
  fees: number;
  /** Exact decimal text, a percentage; null when Kalshi gives none. */
  roe: string | null;
  isPortfolio: boolean;
}

/** One fill (`GET /margin/fills`). Dollars in $0.000001 units, counts in 0.01-contract units. Kalshi gives no subaccount. */
export interface PerpFill {
  fillId: string;
  orderId: string;
  ticker: string;
  side: 'bid' | 'ask';
  isTaker: boolean;
  /** Above 0. */
  count: number;
  price: number;
  /** The position's entry price Kalshi used for `realizedPnl`. */
  entryPrice: number;
  /** Signed: a maker rebate is below 0. */
  fees: number;
  /** Signed, before fees. */
  realizedPnl: number;
  createdMs: number;
  /** Kalshi's word when it gives one: `user`, or `system` (a liquidation, a fired exit trigger, an auto-rebalance). */
  orderSource?: string;
}
export interface PerpFillsPage {
  fills: PerpFill[];
  /** `''` on the last page. */
  cursor: string;
}

/** One funding payment (`GET /margin/funding_history`). */
export interface PerpFundingPayment {
  ticker: string;
  fundingMs: number;
  /** $0.000001 units, signed: above 0 received, below 0 paid. */
  amount: number;
  /** The position at the time, in 0.01-contract units, signed. */
  quantity: number;
  subaccount: number | null;
  subaccountType: string;
}

/** One position's risk (`GET /margin/risk`). */
export interface PerpRiskPosition {
  subaccount: number;
  subaccountType: string;
  ticker: string;
  /** 0.01-contract units, signed. */
  position: number;
  markPrice: number;
  positionNotional: number;
  /** Null when Kalshi gives none (no margin config, or a portfolio-margined position). */
  maintenanceMarginRequired: number | null;
  /** Null when Kalshi gives none: no valid liquidation price, or a portfolio-margined position. */
  estimatedLiquidationPrice: number | null;
  isPortfolio: boolean;
}
export interface PerpRisk {
  positions: PerpRiskPosition[];
  totalPositionNotional: number;
  totalMaintenanceMargin: number;
}

/** The margin exchange's status (`GET /margin/exchange/status`). */
export interface PerpExchangeStatus {
  /** False while the exchange takes no state change at all (maintenance). */
  exchangeActive: boolean;
  /** False outside trading hours or during a pause. */
  tradingActive: boolean;
}

/** A fill page's most, and the most pages `fillsSince` reads before it rejects. */
export const MAX_FILLS_LIMIT = 1000;
export const MAX_FILL_PAGES = 20;
/** The year 2286 in Unix seconds: anything larger is a time in milliseconds by mistake. */
const MAX_SECONDS = 10_000_000_000;
const UTC_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface MarginAccountReadOptions {
  /** Default `Priority.Interactive`. */
  priority?: Priority;
  signal?: AbortSignal;
}

export interface MarginAccount {
  /** `GET /margin/enabled`: whether margin trading is on for the key's account. */
  enabled(auth: ReadAuth, opts?: MarginAccountReadOptions): Promise<boolean>;
  /** `GET /account/limits/perps`: the account's perps API tier. */
  perpsLimits(auth: ReadAuth, opts?: MarginAccountReadOptions): Promise<PerpsApiLimits>;
  /** `GET /margin/fee_tiers`: maker and taker rates per market. */
  feeRates(auth: ReadAuth, opts?: MarginAccountReadOptions): Promise<PerpFeeRates>;
  /**
   * `GET /margin/balance`, every subaccount. `computeAvailable` asks Kalshi for the available balance and the resting orders' margin,
   * at 50 tokens instead of 5.
   */
  balance(auth: ReadAuth, q?: { computeAvailable?: boolean }, opts?: MarginAccountReadOptions): Promise<PerpBalance>;
  /**
   * `GET /margin/positions`; `ticker` keeps one market's. `subaccount` (0 to 63) keeps one subaccount's; left out, every subaccount's,
   * isolated ones included.
   */
  positions(auth: ReadAuth, q?: { ticker?: string; subaccount?: number }, opts?: MarginAccountReadOptions): Promise<PerpPosition[]>;
  /** `GET /margin/fills`, one page: one subaccount's (0 to 63), or every subaccount's when left out. `minTs` is Unix seconds. Newest first (unverified). */
  fills(auth: ReadAuth, q?: { minTs?: number; cursor?: string; limit?: number; subaccount?: number }, opts?: MarginAccountReadOptions): Promise<PerpFillsPage>;
  /**
   * Every page of fills from `minTs` (Unix seconds) on, with no `max_ts` (the header): each fill once, by its ID. Rejects past
   * `MAX_FILL_PAGES` pages, and for a full page with no cursor. The caller passes a `minTs` a minute before its day starts. `subaccount`
   * (0 to 63) goes on every page; left out, every subaccount's.
   */
  fillsSince(auth: ReadAuth, minTs: number, q?: { subaccount?: number }, opts?: MarginAccountReadOptions): Promise<PerpFill[]>;
  /**
   * `GET /margin/funding_history` for every market, from `startDate` to `endDate`, inclusive UTC dates (`YYYY-MM-DD`). `subaccount`
   * (0 to 63) keeps one subaccount's; left out, every subaccount's.
   */
  fundingPayments(auth: ReadAuth, q: { startDate: string; endDate: string; subaccount?: number }, opts?: MarginAccountReadOptions): Promise<PerpFundingPayment[]>;
  /** `GET /margin/risk`: every subaccount's positions. */
  risk(auth: ReadAuth, opts?: MarginAccountReadOptions): Promise<PerpRisk>;
  /** `GET /margin/exchange/status`, a public read, unsigned. */
  exchangeStatus(opts?: MarginAccountReadOptions): Promise<PerpExchangeStatus>;
}

// ---- parsing ---------------------------------------------------------------------------------------------------------------------

function isObject(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function objectOf(v: unknown, what: string): Raw {
  if (!isObject(v)) throw new TypeError(`${what}: not an object`);
  return v;
}

function reqText(raw: Raw, key: string, what: string): string {
  const v = raw[key];
  if (typeof v !== 'string' || v === '') throw new TypeError(`${what}: missing "${key}"`);
  return v;
}

/** Decimal text at `scale`, either sign; a JSON number is refused (Kalshi sends these as strings, and a float may not be exact). */
function signedUnits(raw: Raw, key: string, scale: number, what: string): number {
  const v = raw[key];
  if (typeof v !== 'string' || v === '') throw new TypeError(`${what}: missing "${key}"`);
  let n: number;
  try {
    n = parseDecimal(v, scale);
  } catch {
    throw new TypeError(`${what}: "${key}" is not a usable number`);
  }
  return n === 0 ? 0 : n; // never -0
}

function nonNegative(raw: Raw, key: string, scale: number, what: string): number {
  const n = signedUnits(raw, key, scale, what);
  if (n < 0) throw new TypeError(`${what}: "${key}" is out of range`);
  return n;
}

const dollars = (raw: Raw, key: string, what: string) => signedUnits(raw, key, PERP_PRICE_SCALE, what);
const dollarsAtLeast0 = (raw: Raw, key: string, what: string) => nonNegative(raw, key, PERP_PRICE_SCALE, what);

function subaccountOf(raw: Raw, what: string): number {
  const v = raw.subaccount;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 4095) throw new TypeError(`${what}: "subaccount" is out of range`);
  return v;
}

function bucketOf(v: unknown, what: string): { refillRate: number; capacity: number } {
  const raw = objectOf(v, what);
  const rate = raw.refill_rate;
  const cap = raw.bucket_capacity;
  if (typeof rate !== 'number' || !Number.isSafeInteger(rate) || rate < 0) throw new TypeError(`${what}: "refill_rate" is out of range`);
  if (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 0) throw new TypeError(`${what}: "bucket_capacity" is out of range`);
  return { refillRate: rate, capacity: cap };
}

/** `{enabled}`. */
export function parseMarginEnabled(body: unknown): boolean {
  const v = objectOf(body, 'margin enabled').enabled;
  if (typeof v !== 'boolean') throw new TypeError('margin enabled: missing "enabled"');
  return v;
}

/** `{usage_tier, read, write, grants}`; the grants aren't kept. */
export function parsePerpsLimits(body: unknown): PerpsApiLimits {
  const raw = objectOf(body, 'perps limits');
  return {
    usageTier: reqText(raw, 'usage_tier', 'perps limits'),
    read: bucketOf(raw.read, 'perps limits "read"'),
    write: bucketOf(raw.write, 'perps limits "write"'),
  };
}

function rateMap(v: unknown, what: string): Map<string, string> {
  const raw = objectOf(v, what);
  const out = new Map<string, string>();
  for (const [ticker, rate] of Object.entries(raw)) {
    // A rate may be below 0 (a maker rebate); the gateway decides how to count one.
    const text = ticker === '' ? null : toPlainDecimal(rate);
    if (text === null) throw new TypeError(`${what}: a rate is not a usable number`);
    out.set(ticker, text);
  }
  return out;
}

/** `{maker_fee_rates, taker_fee_rates}`, each a map of ticker to a fraction of notional. */
export function parsePerpFeeRates(body: unknown): PerpFeeRates {
  const raw = objectOf(body, 'perp fee rates');
  return { maker: rateMap(raw.maker_fee_rates, 'perp fee rates "maker_fee_rates"'), taker: rateMap(raw.taker_fee_rates, 'perp fee rates "taker_fee_rates"') };
}

export function parsePerpSubaccountBalance(v: unknown): PerpSubaccountBalance {
  const what = 'perp balance';
  const raw = objectOf(v, what);
  return {
    subaccount: subaccountOf(raw, what),
    subaccountType: reqText(raw, 'subaccount_type', what),
    positionValue: dollars(raw, 'position_value', what),
    accountEquity: dollars(raw, 'account_equity', what),
    maintenanceMargin: dollarsAtLeast0(raw, 'maintenance_margin', what),
    initialMargin: dollarsAtLeast0(raw, 'initial_margin', what),
    restingOrdersMargin: dollarsAtLeast0(raw, 'resting_orders_margin', what),
    availableBalance: dollars(raw, 'available_balance', what),
  };
}

/** `{subaccount_balances: [...], settled_funds?}`: refused whole when any subaccount can't be read. */
export function parsePerpBalance(body: unknown): PerpBalance {
  const raw = objectOf(body, 'perp balance');
  const list = raw.subaccount_balances;
  if (!Array.isArray(list)) throw new TypeError('perp balance: missing "subaccount_balances"');
  const settled = raw.settled_funds;
  return {
    subaccounts: list.map(parsePerpSubaccountBalance),
    settledFunds: settled === undefined || settled === null ? null : dollars(raw, 'settled_funds', 'perp balance'),
  };
}

export function parsePerpPosition(v: unknown): PerpPosition {
  const what = 'perp position';
  const raw = objectOf(v, what);
  const marginUsed = raw.margin_used;
  const roe = raw.roe;
  if (typeof raw.is_portfolio !== 'boolean') throw new TypeError(`${what}: missing "is_portfolio"`);
  let roeText: string | null = null;
  if (roe !== undefined && roe !== null) {
    roeText = toPlainDecimal(roe);
    if (roeText === null) throw new TypeError(`${what}: "roe" is not a usable number`);
  }
  return {
    subaccount: subaccountOf(raw, what),
    subaccountType: reqText(raw, 'subaccount_type', what),
    ticker: reqText(raw, 'market_ticker', what),
    position: signedUnits(raw, 'position', QUANTITY_SCALE, what),
    entryPrice: dollarsAtLeast0(raw, 'entry_price', what),
    unrealizedPnl: dollars(raw, 'unrealized_pnl', what),
    marginUsed: marginUsed === undefined || marginUsed === null ? null : dollarsAtLeast0(raw, 'margin_used', what),
    fees: dollars(raw, 'fees', what),
    roe: roeText,
    isPortfolio: raw.is_portfolio,
  };
}

/** `{positions: [...]}`: refused whole when any position can't be read. */
export function parsePerpPositions(body: unknown): PerpPosition[] {
  const list = objectOf(body, 'perp positions').positions;
  if (!Array.isArray(list)) throw new TypeError('perp positions: missing "positions"');
  return list.map(parsePerpPosition);
}

function timeOf(raw: Raw, key: string, what: string): number {
  const v = raw[key];
  const ms = typeof v === 'string' ? isoToMs(v) : null;
  if (ms === null || ms === undefined) throw new TypeError(`${what}: "${key}" is not a usable time`);
  return ms;
}

function boolOf(raw: Raw, key: string, what: string): boolean {
  const v = raw[key];
  if (typeof v !== 'boolean') throw new TypeError(`${what}: missing "${key}"`);
  return v;
}

/** One fill; any field it can't read rejects it (and so its page). */
export function parsePerpFill(v: unknown): PerpFill {
  const what = 'perp fill';
  const raw = objectOf(v, what);
  const side = raw.side;
  if (side !== 'bid' && side !== 'ask') throw new TypeError(`${what}: "side" is not bid or ask`);
  const count = nonNegative(raw, 'count', QUANTITY_SCALE, what);
  if (count === 0) throw new TypeError(`${what}: "count" is out of range`);
  const fill: PerpFill = {
    fillId: reqText(raw, 'fill_id', what),
    orderId: reqText(raw, 'order_id', what),
    ticker: reqText(raw, 'ticker', what),
    side,
    isTaker: boolOf(raw, 'is_taker', what),
    count,
    price: dollarsAtLeast0(raw, 'price', what),
    entryPrice: dollarsAtLeast0(raw, 'entry_price', what),
    fees: dollars(raw, 'fees', what),
    realizedPnl: dollars(raw, 'realized_pnl', what),
    createdMs: timeOf(raw, 'created_time', what),
  };
  if (typeof raw.order_source === 'string' && /^[a-z_]{1,40}$/.test(raw.order_source)) fill.orderSource = raw.order_source;
  return fill;
}

/** `{fills: [...], cursor}`: refused whole when any fill can't be read. A missing or null cursor is the last page. */
export function parsePerpFillsPage(body: unknown): PerpFillsPage {
  const raw = objectOf(body, 'perp fills');
  if (!Array.isArray(raw.fills)) throw new TypeError('perp fills: missing "fills"');
  const cursor = raw.cursor;
  if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') throw new TypeError('perp fills: "cursor" is not text');
  return { fills: raw.fills.map(parsePerpFill), cursor: typeof cursor === 'string' ? cursor : '' };
}

export function parsePerpFundingPayment(v: unknown): PerpFundingPayment {
  const what = 'perp funding payment';
  const raw = objectOf(v, what);
  const sub = raw.subaccount_number;
  if (sub !== undefined && sub !== null && (typeof sub !== 'number' || !Number.isInteger(sub) || sub < 0 || sub > 4095)) throw new TypeError(`${what}: "subaccount_number" is out of range`);
  return {
    ticker: reqText(raw, 'market_ticker', what),
    fundingMs: timeOf(raw, 'funding_time', what),
    amount: dollars(raw, 'funding_amount', what),
    quantity: signedUnits(raw, 'quantity', QUANTITY_SCALE, what),
    subaccount: typeof sub === 'number' ? sub : null,
    subaccountType: reqText(raw, 'subaccount_type', what),
  };
}

/** `{funding_history: [...]}`: refused whole when any payment can't be read. */
export function parsePerpFundingPayments(body: unknown): PerpFundingPayment[] {
  const list = objectOf(body, 'perp funding payments').funding_history;
  if (!Array.isArray(list)) throw new TypeError('perp funding payments: missing "funding_history"');
  return list.map(parsePerpFundingPayment);
}

function nullableDollarsAtLeast0(raw: Raw, key: string, what: string): number | null {
  const v = raw[key];
  return v === undefined || v === null ? null : dollarsAtLeast0(raw, key, what);
}

export function parsePerpRiskPosition(v: unknown): PerpRiskPosition {
  const what = 'perp risk position';
  const raw = objectOf(v, what);
  return {
    subaccount: subaccountOf(raw, what),
    subaccountType: reqText(raw, 'subaccount_type', what),
    ticker: reqText(raw, 'market_ticker', what),
    position: signedUnits(raw, 'position', QUANTITY_SCALE, what),
    markPrice: dollarsAtLeast0(raw, 'mark_price', what),
    positionNotional: dollarsAtLeast0(raw, 'position_notional', what),
    maintenanceMarginRequired: nullableDollarsAtLeast0(raw, 'maintenance_margin_required', what),
    estimatedLiquidationPrice: nullableDollarsAtLeast0(raw, 'estimated_liquidation_price', what),
    isPortfolio: boolOf(raw, 'is_portfolio', what),
  };
}

/** `{total_position_notional, total_maintenance_margin, positions: [...]}`: refused whole when any position can't be read. */
export function parsePerpRisk(body: unknown): PerpRisk {
  const raw = objectOf(body, 'perp risk');
  if (!Array.isArray(raw.positions)) throw new TypeError('perp risk: missing "positions"');
  return {
    positions: raw.positions.map(parsePerpRiskPosition),
    totalPositionNotional: dollarsAtLeast0(raw, 'total_position_notional', 'perp risk'),
    totalMaintenanceMargin: dollarsAtLeast0(raw, 'total_maintenance_margin', 'perp risk'),
  };
}

/** `{exchange_active, trading_active}`: both booleans, or refused. */
export function parsePerpExchangeStatus(body: unknown): PerpExchangeStatus {
  const raw = objectOf(body, 'perp exchange status');
  return { exchangeActive: boolOf(raw, 'exchange_active', 'perp exchange status'), tradingActive: boolOf(raw, 'trading_active', 'perp exchange status') };
}

/** Whether `text` is a real date in `YYYY-MM-DD` form. */
function isUtcDate(text: unknown): text is string {
  if (typeof text !== 'string' || !UTC_DATE.test(text)) return false;
  const ms = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === text;
}

/** A read's `subaccount` query: none when undefined, else an integer 0 to 63 (Kalshi's numbered accounts), or it rejects. */
function subaccountQuery(v: unknown): { subaccount?: number } {
  if (v === undefined) return {};
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 63) throw new Error('margin account: a subaccount is 0 to 63');
  return { subaccount: v };
}

function checkSeconds(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > MAX_SECONDS) throw new Error(`margin account: ${what} is not Unix seconds`);
  return v;
}

// ---- the client ------------------------------------------------------------------------------------------------------------------

function checkAuth(auth: ReadAuth): void {
  if (typeof auth !== 'object' || auth === null || typeof auth.keyId !== 'string' || auth.keyId === '' || typeof auth.signer !== 'object' || auth.signer === null) {
    throw new Error('margin account: a read key is required');
  }
}

/** The account's signed reads over `http`, the perps `KalshiPublicClient` (its own limiter). */
export function createMarginAccount(http: MarginHttp): MarginAccount {
  const get = (path: string, query: Record<string, string | number | undefined>, auth: ReadAuth, opts: MarginAccountReadOptions) => {
    checkAuth(auth);
    return http.get(path, query, opts.priority ?? Priority.Interactive, auth, opts.signal ? { signal: opts.signal } : {});
  };
  const fills: MarginAccount['fills'] = async (auth, q = {}, opts = {}) => {
    const limit = q.limit ?? MAX_FILLS_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FILLS_LIMIT) throw new Error('margin account: a fills limit is 1 to 1,000');
    if (q.cursor !== undefined && typeof q.cursor !== 'string') throw new Error('margin account: a cursor is text');
    const query = { limit, cursor: q.cursor || undefined, min_ts: q.minTs === undefined ? undefined : checkSeconds(q.minTs, 'min_ts'), ...subaccountQuery(q.subaccount) };
    return parsePerpFillsPage(await get('/margin/fills', query, auth, opts));
  };
  return {
    fills,
    async fillsSince(auth, minTs, q = {}, opts = {}) {
      checkSeconds(minTs, 'min_ts');
      const { subaccount } = subaccountQuery(q.subaccount);
      const out: PerpFill[] = [];
      const seen = new Set<string>();
      let cursor = '';
      for (let page = 0; page < MAX_FILL_PAGES; page++) {
        const got = await fills(auth, { minTs, cursor, limit: MAX_FILLS_LIMIT, ...(subaccount === undefined ? {} : { subaccount }) }, opts);
        for (const f of got.fills) {
          // A list that shifted between two pages repeats a fill: it counts once.
          if (seen.has(f.fillId)) continue;
          seen.add(f.fillId);
          out.push(f);
        }
        if (got.cursor === '' && got.fills.length >= MAX_FILLS_LIMIT) throw new Error('margin account: a full page of fills gave no cursor');
        if (got.cursor === '' || got.fills.length === 0) return out;
        cursor = got.cursor;
      }
      throw new Error('margin account: more fill pages than it reads');
    },
    async fundingPayments(auth, q, opts = {}) {
      if (typeof q !== 'object' || q === null || !isUtcDate(q.startDate) || !isUtcDate(q.endDate) || q.startDate > q.endDate) {
        throw new Error('margin account: funding dates are YYYY-MM-DD, start no later than end');
      }
      const query = { start_date: q.startDate, end_date: q.endDate, ...subaccountQuery(q.subaccount) };
      return parsePerpFundingPayments(await get('/margin/funding_history', query, auth, opts));
    },
    async risk(auth, opts = {}) {
      return parsePerpRisk(await get('/margin/risk', {}, auth, opts));
    },
    async exchangeStatus(opts = {}) {
      return parsePerpExchangeStatus(await http.get('/margin/exchange/status', {}, opts.priority ?? Priority.Interactive, undefined, opts.signal ? { signal: opts.signal } : {}));
    },
    async enabled(auth, opts = {}) {
      return parseMarginEnabled(await get('/margin/enabled', {}, auth, opts));
    },
    async perpsLimits(auth, opts = {}) {
      return parsePerpsLimits(await get('/account/limits/perps', {}, auth, opts));
    },
    async feeRates(auth, opts = {}) {
      return parsePerpFeeRates(await get('/margin/fee_tiers', {}, auth, opts));
    },
    async balance(auth, q = {}, opts = {}) {
      const query = q.computeAvailable === true ? { compute_available_balance: 'true' } : {};
      return parsePerpBalance(await get('/margin/balance', query, auth, opts));
    },
    async positions(auth, q = {}, opts = {}) {
      if (q.ticker !== undefined && (typeof q.ticker !== 'string' || q.ticker === '')) throw new Error('margin account: a ticker is text');
      // Left out, `subaccount` reads every subaccount's, a market's isolated one (64 to 4095) included, which one of 0 to 63 leaves out.
      return parsePerpPositions(await get('/margin/positions', { ticker: q.ticker, ...subaccountQuery(q.subaccount) }, auth, opts));
    },
  };
}
