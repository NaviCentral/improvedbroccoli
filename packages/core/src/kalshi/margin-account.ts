/**
 * The margin (perps) account's signed reads (the perps phase's step 3; decision 32; docs/kalshi-facts.md, "Perpetuals: orders, exit
 * triggers and the account"): whether margin is on for the account, its perps API tier, its fee rates, its balance per subaccount and
 * its positions. Read-only: no order, no transfer. Guarded: the balance, the positions and the fee rates feed the perps gateway's
 * limits (decision 30).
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
  /** `GET /margin/positions`, with no `subaccount`, so isolated positions are included; `ticker` keeps one market's. */
  positions(auth: ReadAuth, q?: { ticker?: string }, opts?: MarginAccountReadOptions): Promise<PerpPosition[]>;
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
  return {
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
      // No `subaccount`: an isolated position sits in its market's isolated subaccount, which a `subaccount` of 0 to 63 would leave out.
      return parsePerpPositions(await get('/margin/positions', { ticker: q.ticker }, auth, opts));
    },
  };
}
