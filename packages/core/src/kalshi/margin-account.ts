/**
 * The perps (margin) account's signed reads for the account view (the chart-first window's step 3b; docs/kalshi-facts.md, "Perpetuals:
 * orders, exit triggers and the account"): every subaccount's open positions, balance and resting orders. Read-only: no order, no
 * transfer. The reads the perps gateway's limits made before decision 53 cut it (fills, funding, risk, fee rates, the API tier) went
 * with it (the owner's answer of 2026-12-02).
 *
 * - **Every subaccount:** each read leaves Kalshi's `subaccount` out, which reads every subaccount's, a market's isolated one (64 to 4095)
 *   included for the positions (read 2026-12-01) and, unverified, for the orders.
 * - **Signed with the read key** the caller gives at each call (`ReadAuth`), never kept here. Every call is a `get` on the perps
 *   `KalshiPublicClient` (rest-wiring.ts: its own limiter, since perps reads have a budget of their own at Kalshi), whose base address
 *   ends in `/trade-api/v2`, so the signed path is `/trade-api/v2/margin/...`. Every read is at background priority: the account view
 *   reads every 10 s whatever the owner does, so the owner's own reads go first.
 * - **Only what the view shows is read:** a position's ticker, subaccount, size, entry and unrealised P&L; a subaccount's number and
 *   `account_equity` (the figure Kalshi's site shows as the perps balance, summed over the subaccounts: the owner compared them in
 *   production, 2026-12-02); a resting order's ID, ticker, side, price, what rests and when it was made. Kalshi's other fields are not
 *   looked at, so a change in one the view doesn't use can't refuse a read.
 * - **The resting orders** (`GET /margin/orders?status=resting`, as the order client read them in production before decision 53): every
 *   page, `MAX_ORDERS_LIMIT` to a page, until one comes without a cursor or empty; past `MAX_ORDER_PAGES` it rejects rather than show part
 *   of the list as the whole. An order read on two pages (a list that shifted between them) is kept once, by its ID.
 * - **Units,** as margin-parse.ts: dollars in $0.000001 units (signed where Kalshi's can be negative), counts in 0.01-contract units (a
 *   short position is negative).
 * - **Fail closed.** A reply that can't be read rejects whole, with a fixed message that names the read and the field and never a value:
 *   a position, a balance or an order that can't be read is never left out. A read Kalshi refuses rejects with the client's own error
 *   (`KalshiHttpError`), which carries some of Kalshi's reply text: a caller logs only its own fixed phrases.
 */
import { parseDecimal, QUANTITY_SCALE } from '../money';
import type { ReadAuth } from './client';
import type { MarginHttp } from './margin-client';
import { PERP_PRICE_SCALE } from './margin-parse';
import { isoToMs } from './parse';
import { Priority } from './rate-limiter';
import type { Raw } from './types';

/** One open position (`GET /margin/positions`). */
export interface PerpPosition {
  /** 0 the primary account, 1 to 63 numbered subaccounts, 64 to 4095 a market's isolated subaccount. */
  subaccount: number;
  ticker: string;
  /** 0.01-contract units: positive long, negative short. */
  position: number;
  /** $0.000001 units: the weighted average entry price per contract. */
  entryPrice: number;
  /** $0.000001 units, signed, before fees. */
  unrealizedPnl: number;
}

/** One subaccount's balance (`GET /margin/balance`): its equity in $0.000001 units, signed. */
export interface PerpSubaccountBalance {
  subaccount: number;
  accountEquity: number;
}

/** One resting order (`GET /margin/orders?status=resting`). Kalshi's margin order has no status: what rests is `remainingCount`. */
export interface PerpRestingOrder {
  orderId: string;
  ticker: string;
  /** Kalshi's book side: a bid buys, an ask sells. */
  side: 'bid' | 'ask';
  /** $0.000001 units, per contract. */
  price: number;
  /** 0.01-contract units. */
  remainingCount: number;
  /** Unix ms; null when Kalshi gives none. */
  createdMs: number | null;
}

/** An orders page's most (Kalshi's `limit`, 1 to 1,000), and the most pages a read takes before it rejects. */
export const MAX_ORDERS_LIMIT = 1000;
export const MAX_ORDER_PAGES = 5;

export interface MarginAccount {
  /** `GET /margin/positions`, every subaccount's. */
  positions(auth: ReadAuth): Promise<PerpPosition[]>;
  /** `GET /margin/balance`, every subaccount's. */
  balances(auth: ReadAuth): Promise<PerpSubaccountBalance[]>;
  /** `GET /margin/orders?status=resting`, every subaccount's, every page. */
  restingOrders(auth: ReadAuth): Promise<PerpRestingOrder[]>;
}

// ---- parsing ---------------------------------------------------------------------------------------------------------------------

function objectOf(v: unknown, what: string): Raw {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new TypeError(`${what}: not an object`);
  return v as Raw;
}

function listOf(raw: Raw, key: string, what: string): unknown[] {
  const v = raw[key];
  if (!Array.isArray(v)) throw new TypeError(`${what}: missing "${key}"`);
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

function subaccountOf(raw: Raw, what: string): number {
  const v = raw.subaccount;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 4095) throw new TypeError(`${what}: "subaccount" is out of range`);
  return v;
}

export function parsePerpPosition(v: unknown): PerpPosition {
  const what = 'perp position';
  const raw = objectOf(v, what);
  return {
    subaccount: subaccountOf(raw, what),
    ticker: reqText(raw, 'market_ticker', what),
    position: signedUnits(raw, 'position', QUANTITY_SCALE, what),
    entryPrice: nonNegative(raw, 'entry_price', PERP_PRICE_SCALE, what),
    unrealizedPnl: signedUnits(raw, 'unrealized_pnl', PERP_PRICE_SCALE, what),
  };
}

/** `{positions: [...]}`: refused whole when any position can't be read. */
export function parsePerpPositions(body: unknown): PerpPosition[] {
  return listOf(objectOf(body, 'perp positions'), 'positions', 'perp positions').map(parsePerpPosition);
}

/** `{subaccount_balances: [...], ...}`: refused whole when any subaccount can't be read. */
export function parsePerpBalances(body: unknown): PerpSubaccountBalance[] {
  const what = 'perp balance';
  return listOf(objectOf(body, what), 'subaccount_balances', what).map((v) => {
    const raw = objectOf(v, what);
    return { subaccount: subaccountOf(raw, what), accountEquity: signedUnits(raw, 'account_equity', PERP_PRICE_SCALE, what) };
  });
}

export function parsePerpRestingOrder(v: unknown): PerpRestingOrder {
  const what = 'perp order';
  const raw = objectOf(v, what);
  const side = raw.side;
  if (side !== 'bid' && side !== 'ask') throw new TypeError(`${what}: "side" is not bid or ask`);
  const created = raw.created_time;
  let createdMs: number | null = null;
  if (created !== undefined && created !== null) {
    const ms = typeof created === 'string' ? isoToMs(created) : null;
    if (ms === null || ms === undefined) throw new TypeError(`${what}: "created_time" is not a usable time`);
    createdMs = ms;
  }
  return {
    orderId: reqText(raw, 'order_id', what),
    ticker: reqText(raw, 'ticker', what),
    side,
    price: nonNegative(raw, 'price', PERP_PRICE_SCALE, what),
    remainingCount: nonNegative(raw, 'remaining_count', QUANTITY_SCALE, what),
    createdMs,
  };
}

/** `{orders: [...], cursor}`: refused whole when any order can't be read. A missing or null cursor is the last page. */
export function parsePerpOrdersPage(body: unknown): { orders: PerpRestingOrder[]; cursor: string } {
  const what = 'perp orders';
  const raw = objectOf(body, what);
  const cursor = raw.cursor;
  if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') throw new TypeError(`${what}: "cursor" is not text`);
  return { orders: listOf(raw, 'orders', what).map(parsePerpRestingOrder), cursor: typeof cursor === 'string' ? cursor : '' };
}

// ---- the client ------------------------------------------------------------------------------------------------------------------

function checkAuth(auth: ReadAuth): void {
  if (typeof auth !== 'object' || auth === null || typeof auth.keyId !== 'string' || auth.keyId === '' || typeof auth.signer !== 'object' || auth.signer === null) {
    throw new Error('margin account: a read key is required');
  }
}

/** The account's signed reads over `http`, the perps `KalshiPublicClient` (its own limiter). */
export function createMarginAccount(http: MarginHttp): MarginAccount {
  const get = (path: string, query: Record<string, string | number | undefined>, auth: ReadAuth) => {
    checkAuth(auth);
    return http.get(path, query, Priority.Background, auth, {});
  };
  return {
    async positions(auth) {
      return parsePerpPositions(await get('/margin/positions', {}, auth));
    },
    async balances(auth) {
      return parsePerpBalances(await get('/margin/balance', {}, auth));
    },
    async restingOrders(auth) {
      const out: PerpRestingOrder[] = [];
      const seen = new Set<string>();
      let cursor = '';
      for (let page = 0; page < MAX_ORDER_PAGES; page++) {
        const got = parsePerpOrdersPage(await get('/margin/orders', { status: 'resting', limit: MAX_ORDERS_LIMIT, cursor: cursor || undefined }, auth));
        for (const o of got.orders) {
          // A list that shifted between two pages repeats an order: it counts once.
          if (seen.has(o.orderId)) continue;
          seen.add(o.orderId);
          out.push(o);
        }
        if (got.cursor === '' || got.orders.length === 0) return out;
        cursor = got.cursor;
      }
      throw new Error('margin account: more pages of resting orders than it reads');
    },
  };
}
