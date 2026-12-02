/**
 * Kalshi's order and fill READS over REST (Kalshi's V2 portfolio API, verified on docs.kalshi.com on 2026-11-17; decision 53: the app places
 * no orders, so this client sends nothing but GETs). The ledger reconciles its orders and catches up its fills through it, and the account
 * view lists the owner's orders.
 *
 * - **Before anything is sent**, a call is refused locally: a synthetic client (`synthetic`), a missing read key (`no-read-key`), a query that
 *   fails its own checks (`bad-request`). Nothing goes out. A signer that throws is `not-sent`.
 * - **Reads** are signed with the read key, wait for the read limiter, and are retried like the read client's: a 429, a 5xx and a network error
 *   with backoff (the first try and 4 retries), a 4xx not at all. The order reads go at the interactive priority; the fill reads at the
 *   background one (the catch-up must not hold back what the owner is looking at).
 * - **Order reads**: `GET /portfolio/orders` and `GET /historical/orders` (orders canceled or executed before Kalshi's cutoff), one page each;
 *   `GET /portfolio/orders/{id}`; `GET /historical/cutoff`. An order that doesn't parse is counted in `skipped`, never dropped silently: with
 *   `skipped > 0`, a "not found" proves nothing. The fills' costs and fees on an order are read leniently: one that can't be read is unknown
 *   and the order still counts.
 * - **Fill reads** (`FillReader`): `GET /portfolio/fills` and `GET /historical/fills`, one page each, every subaccount (no `subaccount` is sent),
 *   read as the order lists are; an item that doesn't parse (`fills-map.ts`) is counted in `skipped`.
 * - **Logging** is fixed phrases with the call's name, the status and a code from the list (otherwise 'other'). Never Kalshi's message or
 *   details, an order's contents, a key ID or a header.
 *
 * `CreateOutcome`, `CancelOutcome` and `BatchCancelResult` are kept as types alone: the ledger's order steps still name the outcomes of orders
 * placed before decision 53 (decision 165 decides the ledger's order half).
 */
import { addressVerdict, authHeaders, REST_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import type { Environment } from '@improvedbroccoli/protocol';
import type { PrivateFill } from '../live/private-messages';
import type { ReadKeyHandle } from '../account-keys';
import { parseExactDecimal, toPlainDecimal } from './decimal';
import { parseRestFill } from './fills-map';
import { isoToMs } from './parse';
import { Priority, type TokenBucket } from './rate-limiter';

/** Kalshi's side on the YES book: `bid` buys YES, `ask` sells YES. */
export type BookSide = 'bid' | 'ask';

export type OrderErrorCode =
  | 'order_already_exists'
  | 'trading_is_paused'
  | 'exchange_is_paused'
  | 'market_inactive'
  | 'insufficient_balance'
  | 'insufficient_shard_balance'
  | 'invalid_order'
  | 'invalid_parameters'
  | 'invalid_price'
  | 'invalid_order_size'
  | 'too_many_open_orders'
  | 'exceeded_order_group_contracts_limit'
  | 'too_many_orders_in_batch'
  | 'market_not_found'
  | 'order_group_not_found'
  | 'not_found'
  | 'permission_denied'
  | 'too_many_requests'
  | 'post_only_cross'
  | 'unauthorized'
  | 'other';

/** Why a call was refused without any request. */
export type LocalRefusal = 'no-trading-key' | 'no-read-key' | 'synthetic' | 'no-subaccount' | 'bad-request' | 'too-large' | 'withdrawn' | 'not-sent';

/** The outcome of an order's create, as the ledger's order steps still record it (a type only: nothing here creates an order). */
export type CreateOutcome =
  | { kind: 'placed'; orderId: string; clientOrderId?: string; fillCount: number; remainingCount: number; averageFillPrice?: number; averageFee?: number; tsMs: number }
  | { kind: 'refused'; status: number; code: OrderErrorCode | LocalRefusal }
  | { kind: 'unknown' };

/** The outcome of a cancel, as the ledger's order steps still record it (a type only: nothing here cancels an order). */
export type CancelOutcome =
  | { kind: 'canceled'; reducedBy: number }
  | { kind: 'not-found' }
  | { kind: 'refused'; status: number; code: OrderErrorCode | LocalRefusal }
  | { kind: 'unknown' };

/** One order's outcome in a batch cancel, as the ledger's order steps still record it (a type only). */
export type BatchCancelResult =
  | { orderId: string; kind: 'canceled'; reducedBy: number }
  | { orderId: string; kind: 'not-found' }
  | { orderId: string; kind: 'refused'; code: OrderErrorCode }
  | { orderId: string; kind: 'unknown' };

export interface KalshiOrder {
  orderId: string;
  clientOrderId: string;
  ticker: string;
  bookSide: BookSide;
  status: 'resting' | 'canceled' | 'executed';
  /** $0.0001 units. */
  yesPrice: number;
  /** 0.01-contract units. */
  fillCount: number;
  remainingCount: number;
  initialCount: number;
  orderGroupId?: string;
  /** `created_time` in Unix milliseconds, when Kalshi gives one in the strict ISO form with a zone (it may be null). */
  createdTimeMs?: number;
  /** `subaccount_number` (0 for the primary account), when Kalshi gives one. */
  subaccount?: number;
  /** `exchange_index`, the shard the order rests on, when Kalshi gives a valid one (docs.kalshi.com get-orders, verified 2026-11-23): absent is unknown, never 0. */
  exchangeIndex?: number;
  /**
   * What the order's fills have cost and the fees charged on them so far, $0.000001 units (`taker_fill_cost_dollars`,
   * `maker_fill_cost_dollars`, `taker_fees_dollars`, `maker_fees_dollars`), each when Kalshi gives a readable one: absent is unknown,
   * never 0 (step 7b-iv, KaDesk's decision 28 point 3).
   */
  takerFillCost?: number;
  makerFillCost?: number;
  takerFees?: number;
  makerFees?: number;
}

/**
 * Kalshi's historical cutoff (`GET /historical/cutoff`): orders canceled or executed before `orders_updated_ts` are only in
 * `GET /historical/orders`, and fills before `trades_created_ts` only in `GET /historical/fills` (step 10a; KaDesk's decision 48). `tradesCreatedMs` is
 * left out when Kalshi's answer lacks it or it can't be read.
 */
export type CutoffRead = { kind: 'ok'; ordersUpdatedMs: number; tradesCreatedMs?: number } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };

/**
 * One page query of fills, every subaccount (no `subaccount` parameter is sent). `minTs` is Unix SECONDS, a whole number >= 0 (Kalshi's docs
 * give "Unix timestamp" without the unit: unverified; the catch-up's 10-minute overlap and dedupe make either reading safe).
 */
export interface FillsQuery {
  minTs?: number;
  cursor?: string;
  /** 1 to 1000. */
  limit?: number;
}
/** A fill read over REST: parsed into the private feed's shape, with the item's JSON (`JSON.stringify` of the item as received). */
export interface RestFill {
  fill: PrivateFill;
  raw: string;
}
/** `skipped` counts the items of the page that did not parse. */
export type FillsRead = { kind: 'ok'; fills: RestFill[]; cursor: string; skipped: number } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };
/** The fill reads (step 10a; KaDesk's decision 48). */
export interface FillReader {
  /** `GET /portfolio/fills`, one page. */
  getFills(q: FillsQuery): Promise<FillsRead>;
  /** `GET /historical/fills` (fills before Kalshi's cutoff for fills), one page. */
  getHistoricalFills(q: FillsQuery): Promise<FillsRead>;
  /** `GET /historical/cutoff` (the same call `OrderClient` has). */
  historicalCutoff(): Promise<CutoffRead>;
}

/** `skipped` counts the orders of the page that did not parse: a "not found" from a page with `skipped > 0` proves nothing. */
export type OrdersRead = { kind: 'ok'; orders: KalshiOrder[]; cursor: string; skipped: number } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };
/** A `not-found` proves nothing alone: Kalshi's reads lag its writes. */
export type OrderRead = { kind: 'ok'; order: KalshiOrder } | { kind: 'not-found' } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };

export type OrderFetch = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string>; signal?: AbortSignal; redirect: 'error' },
) => Promise<{ status: number; text(): Promise<string> }>;

/** The order reads. */
export interface OrderClient {
  /**
   * `GET /portfolio/orders`, one page. `eventTicker` filters by one event (Kalshi's `event_ticker`). `subaccount` names the account (0, the
   * primary, to 63): left out, Kalshi lists every subaccount's orders.
   */
  getOrders(q: { ticker?: string; eventTicker?: string; status?: 'resting' | 'canceled' | 'executed'; minTs?: number; cursor?: string; limit?: number; subaccount?: number }): Promise<OrdersRead>;
  getOrder(orderId: string): Promise<OrderRead>;
  /** `GET /historical/orders` (orders canceled or executed before the cutoff): the same orders as `getOrders` reads, one page. `ticker` filters by market and `subaccount` names the account (0, the primary, to 63), each checked as `getOrders` checks it. */
  getHistoricalOrders(q: { ticker?: string; minTs?: number; cursor?: string; limit?: number; subaccount?: number }): Promise<OrdersRead>;
  /** `GET /historical/cutoff`: where the cutoff for orders is now. */
  historicalCutoff(): Promise<CutoffRead>;
}

export interface OrderClientOptions {
  environment: Environment;
  /** A synthetic run sends nothing: every call is refused `synthetic`. */
  synthetic: boolean;
  /** Checked as the read client checks its address (`addressVerdict`); a bad one throws here. Taken without a trailing slash. */
  baseUrl: string;
  fetch: OrderFetch;
  /** The read key, asked at each call; undefined (or a throw) refuses the call `no-read-key`. */
  readKey: () => ReadKeyHandle | undefined;
  readLimiter: TokenBucket;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** The clock for the signature's timestamp, in milliseconds: in a real run, Kalshi's time by the core's measured offset (step 9c-i). Default `Date.now`. */
  now?: () => number;
  /** Injectable for tests: the wait between retries. */
  sleep?: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/** The read client's rule: the first try and 4 retries. */
export const READ_ATTEMPTS = 5;
export const RETRY_BASE_MS = 500;
export const DEFAULT_TIMEOUT_MS = 15_000;
/**
 * Token costs of the reads. Kalshi's docs give no cost for these reads (unverified, 2026-11-18); most requests cost the default of 10,
 * so the two historical reads are taken at 10.
 */
const READ_COSTS = { 'get-orders': 10, 'get-order': 2, 'get-historical-orders': 10, 'get-cutoff': 10, 'get-fills': 10, 'get-historical-fills': 10 } as const;
type ReadCall = keyof typeof READ_COSTS;

/** Kalshi's error codes we know. Anything else a body says is 'other'. */
const SERVER_CODES: ReadonlySet<string> = new Set<OrderErrorCode>([
  'order_already_exists',
  'trading_is_paused',
  'exchange_is_paused',
  'market_inactive',
  'insufficient_balance',
  'insufficient_shard_balance',
  'invalid_order',
  'invalid_parameters',
  'invalid_price',
  'invalid_order_size',
  'too_many_open_orders',
  'exceeded_order_group_contracts_limit',
  'too_many_orders_in_batch',
  'market_not_found',
  'order_group_not_found',
  'not_found',
  'permission_denied',
  'too_many_requests',
]);

/**
 * What Kalshi issued (order IDs, the tickers of reads) is only checked for being sane text: `encodeURIComponent` protects the path. A
 * Kalshi-issued ID or a ticker: 1 to 200 characters with no control character, and never `.` or `..` (a URL parser would collapse it as a
 * path segment).
 */
const KALSHI_ID = /^(?!\.{1,2}$)[^\p{Cc}]{1,200}$/u;
const POST_ONLY_CROSS = /post[ _-]?only[ _-]?cross/i;

/** What one request came to: an answer (the body is undefined if it couldn't be read), nothing (timeout, network error), a refused redirect, or a local refusal (no request was made). */
type Wire = { kind: 'answer'; status: number; body: string | undefined } | { kind: 'no-answer' } | { kind: 'redirect' } | { kind: 'local'; code: LocalRefusal };
type Answer = { status: number; body: string | undefined };

function checkAddress(baseUrl: string, environment: Environment): void {
  const verdict = addressVerdict(baseUrl, environment, REST_SCHEMES);
  if (verdict === 'taken') return;
  if (verdict === 'unreadable') throw new Error(`a ${environment} order client was given an address it cannot read`);
  if (verdict === 'other-environment') {
    throw new Error(`a ${environment} order client can't use a demo address`);
  }
  throw new Error(`a ${environment} order client takes only an https address on Kalshi's ${environment} domain, or an http one on this PC for a test's fake`);
}

/** As the read client does: Node's fetch rejects a refused redirect with a message or cause that mentions it. */
function isRedirectRefusal(err: unknown): boolean {
  const text = (e: unknown): string => (e instanceof Error ? e.message : '');
  return /redirect/i.test(text(err)) || /redirect/i.test(text((err as { cause?: unknown } | null)?.cause));
}

/** An exchange index Kalshi has: a safe integer from 0 to 1000 (Kenning's decision 39). */
function isExchangeIndex(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1000;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Kalshi's fixed-point text (or a plain JSON number) as whole units of 10^-digits: exact, not negative, safe. Null for anything else. */
function fixedUnits(v: unknown, digits: number): number | null {
  const plain = toPlainDecimal(v);
  if (plain === null) return null;
  const d = parseExactDecimal(plain);
  if (d === null || d.units < 0n) return null;
  let units = d.units;
  if (d.scale > digits) {
    const extra = 10n ** BigInt(d.scale - digits);
    if (units % extra !== 0n) return null; // finer than one unit: not representable
    units /= extra;
  } else {
    units *= 10n ** BigInt(digits - d.scale);
  }
  return units > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(units);
}
const priceUnits = (v: unknown): number | null => fixedUnits(v, 4);
/**
 * A dollar amount as $0.000001 units when it is there and exact, else undefined (absent, null or unreadable: unknown, never 0). `unreadable`
 * is told of one that is there but can't be read, so the caller can say so.
 */
function optionalMoney(v: unknown, unreadable: () => void): number | undefined {
  if (v === undefined || v === null) return undefined;
  let units: number | null = null;
  try {
    units = fixedUnits(v, 6);
  } catch {
    units = null;
  }
  if (units === null) unreadable();
  return units ?? undefined;
}
const countUnits = (v: unknown): number | null => fixedUnits(v, 2);

/** The `error` object of an error body (or the body itself, for a malformed one). */
function errorBody(body: string | undefined): Record<string, unknown> {
  const parsed = parseJson(body);
  return isRecord(parsed) && isRecord(parsed.error) ? parsed.error : isRecord(parsed) ? parsed : {};
}

/** The error code a refused call maps to. A 401 is 'unauthorized' and a 429 'too_many_requests' whatever the body says. */
function codeOf(status: number, body: string | undefined): OrderErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 429) return 'too_many_requests';
  const err = errorBody(body);
  const code = err.code;
  if (code === 'invalid_order') {
    const text = [err.details, err.message].map((x) => (typeof x === 'string' ? x : isRecord(x) || Array.isArray(x) ? safeStringify(x) : '')).join(' ');
    if (POST_ONLY_CROSS.test(text)) return 'post_only_cross';
  }
  if (typeof code === 'string' && SERVER_CODES.has(code)) return code as OrderErrorCode;
  return status === 404 ? 'not_found' : 'other';
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

/** An order of a read. Null when it doesn't parse; the caller counts those, they are never dropped silently. */
function parseOrder(v: unknown, unreadableMoney: () => void = () => undefined): KalshiOrder | null {
  if (!isRecord(v)) return null;
  const { order_id, client_order_id, ticker, book_side, status, order_group_id } = v;
  if (typeof order_id !== 'string' || order_id === '') return null;
  if (client_order_id !== undefined && client_order_id !== null && typeof client_order_id !== 'string') return null;
  if (typeof ticker !== 'string' || ticker === '') return null;
  if (book_side !== 'bid' && book_side !== 'ask') return null;
  if (status !== 'resting' && status !== 'canceled' && status !== 'executed') return null;
  if (order_group_id !== undefined && order_group_id !== null && typeof order_group_id !== 'string') return null;
  const yesPrice = priceUnits(v.yes_price_dollars);
  const fillCount = countUnits(v.fill_count_fp);
  const remainingCount = countUnits(v.remaining_count_fp);
  const initialCount = countUnits(v.initial_count_fp);
  if (yesPrice === null || fillCount === null || remainingCount === null || initialCount === null) return null;
  const order: KalshiOrder = {
    orderId: order_id,
    clientOrderId: typeof client_order_id === 'string' ? client_order_id : '',
    ticker,
    bookSide: book_side,
    status,
    yesPrice,
    fillCount,
    remainingCount,
    initialCount,
  };
  if (typeof order_group_id === 'string' && order_group_id !== '') order.orderGroupId = order_group_id;
  // The fills' costs and fees are read leniently: one that can't be read is unknown, and the order still counts.
  const takerFillCost = optionalMoney(v.taker_fill_cost_dollars, unreadableMoney);
  if (takerFillCost !== undefined) order.takerFillCost = takerFillCost;
  const makerFillCost = optionalMoney(v.maker_fill_cost_dollars, unreadableMoney);
  if (makerFillCost !== undefined) order.makerFillCost = makerFillCost;
  const takerFees = optionalMoney(v.taker_fees_dollars, unreadableMoney);
  if (takerFees !== undefined) order.takerFees = takerFees;
  const makerFees = optionalMoney(v.maker_fees_dollars, unreadableMoney);
  if (makerFees !== undefined) order.makerFees = makerFees;
  const created = isoToMs(v.created_time);
  if (created !== null && created >= 0) order.createdTimeMs = created;
  const sub = v.subaccount_number;
  if (typeof sub === 'number' && Number.isSafeInteger(sub) && sub >= 0 && sub <= 63) order.subaccount = sub;
  if (isExchangeIndex(v.exchange_index)) order.exchangeIndex = v.exchange_index;
  return order;
}

export function createOrderClient(o: OrderClientOptions): OrderClient & FillReader {
  if (o?.environment !== 'production') throw new Error('the order client needs its environment: production');
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  checkAddress(baseUrl, o.environment);
  // The signed path is the full URL path without the query: the base URL's own path, then the route (as the read client signs).
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { readLimiter } = o;

  const log = (call: ReadCall, text: string): void => {
    try {
      o.log(`order ${call}: ${text}`);
    } catch {
      // a line that can't be written is lost
    }
  };

  const readKey = (): ReadKeyHandle | LocalRefusal => {
    if (o.synthetic) return 'synthetic';
    return safeKey(o.readKey) ?? 'no-read-key';
  };

  /** One request. Headers are fresh for every attempt. A signer that throws is a local refusal: nothing was sent. */
  const send = async (route: string, key: ReadKeyHandle): Promise<Wire> => {
    let url: string;
    let init: Parameters<OrderFetch>[1];
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'improvedbroccoli',
        ...authHeaders(key.signer, key.keyId, 'GET', `${basePath}${route}`, now()),
      };
      init = { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' };
      url = `${baseUrl}${route}`;
    } catch {
      return { kind: 'local', code: 'not-sent' };
    }
    try {
      const res = await o.fetch(url, init);
      const answer = await res.text().catch(() => undefined);
      return { kind: 'answer', status: res.status, body: answer };
    } catch (err) {
      return isRedirectRefusal(err) ? { kind: 'redirect' } : { kind: 'no-answer' };
    }
  };

  /**
   * A read, retried as the read client retries: a 429, a 5xx and a network error with backoff; a 4xx at once. It waits for the read limiter at
   * `priority`: interactive for the order reads, background for the fill reads.
   */
  const readWithRetry = async (
    call: ReadCall,
    route: string,
    key: ReadKeyHandle,
    priority: Priority = Priority.Interactive,
  ): Promise<{ answer: Answer } | { failed: OrderErrorCode | LocalRefusal | 'unreadable' }> => {
    let last: OrderErrorCode = 'other';
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(Math.min(30_000, RETRY_BASE_MS * 2 ** (attempt - 1)));
      try {
        await readLimiter.acquire(READ_COSTS[call], priority);
      } catch {
        log(call, 'the read limiter refused it');
        return { failed: 'other' };
      }
      let wire = await send(route, key);
      // An answer whose body can't be read is a network failure, retried like one.
      if (wire.kind === 'answer' && wire.status === 200 && wire.body === undefined) wire = { kind: 'no-answer' };
      if (wire.kind === 'local') {
        log(call, `not sent (${wire.code})`);
        return { failed: wire.code };
      }
      if (wire.kind === 'redirect') {
        log(call, 'a redirect was refused');
        return { failed: 'other' };
      }
      if (wire.kind === 'answer') {
        if (wire.status === 200 && wire.body !== undefined) {
          readLimiter.succeeded?.();
          return { answer: wire };
        }
        if (wire.status === 429) readLimiter.throttled?.();
        if (wire.status < 400) {
          log(call, `answer ${wire.status} could not be used`);
          return { failed: 'unreadable' };
        }
        if (wire.status < 500 && wire.status !== 429) return { answer: wire };
        last = wire.status === 429 ? 'too_many_requests' : 'other';
        log(call, `answer ${wire.status}; ${attempt + 1 < READ_ATTEMPTS ? 'trying again' : 'giving up'}`);
      } else {
        last = 'other';
        log(call, `no answer; ${attempt + 1 < READ_ATTEMPTS ? 'trying again' : 'giving up'}`);
      }
    }
    return { failed: last };
  };

  const failedRead = (call: ReadCall, status: number, code: OrderErrorCode | LocalRefusal | 'unreadable'): { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' } => {
    log(call, `read failed (${status}, ${code})`);
    return { kind: 'failed', code };
  };

  /** One page of an order list, `GET /portfolio/orders` or `GET /historical/orders` (the same query and answer): the query checked, the page read and parsed. */
  const listOrders = async (call: 'get-orders' | 'get-historical-orders', path: string, q: Parameters<OrderClient['getOrders']>[0]): Promise<OrdersRead> => {
    const key = readKey();
    if (typeof key === 'string') {
      log(call, `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    const qs = new URLSearchParams();
    const bad =
      !isRecord(q) ||
      (q.ticker !== undefined && (typeof q.ticker !== 'string' || !KALSHI_ID.test(q.ticker))) ||
      (q.eventTicker !== undefined && (typeof q.eventTicker !== 'string' || !KALSHI_ID.test(q.eventTicker) || q.eventTicker.includes(','))) ||
      (q.subaccount !== undefined && (typeof q.subaccount !== 'number' || !Number.isInteger(q.subaccount) || q.subaccount < 0 || q.subaccount > 63)) ||
      (q.status !== undefined && q.status !== 'resting' && q.status !== 'canceled' && q.status !== 'executed') ||
      (q.minTs !== undefined && (typeof q.minTs !== 'number' || !Number.isSafeInteger(q.minTs) || q.minTs < 0)) ||
      (q.cursor !== undefined && (typeof q.cursor !== 'string' || q.cursor.length > 2000)) ||
      (q.limit !== undefined && (typeof q.limit !== 'number' || !Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000));
    if (bad) {
      log(call, 'refused locally (bad-request)');
      return { kind: 'failed', code: 'bad-request' };
    }
    if (q.ticker !== undefined) qs.set('ticker', q.ticker);
    if (q.eventTicker !== undefined) qs.set('event_ticker', q.eventTicker);
    if (q.status !== undefined) qs.set('status', q.status);
    if (q.minTs !== undefined) qs.set('min_ts', String(q.minTs));
    if (q.cursor !== undefined && q.cursor !== '') qs.set('cursor', q.cursor);
    if (q.limit !== undefined) qs.set('limit', String(q.limit));
    if (q.subaccount !== undefined) qs.set('subaccount', String(q.subaccount));
    const route = `${path}${qs.size > 0 ? `?${qs}` : ''}`;
    const read = await readWithRetry(call, route, key);
    if ('failed' in read) return failedRead(call, 0, read.failed);
    if (read.answer.status !== 200) return failedRead(call, read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    if (!isRecord(v) || !Array.isArray(v.orders) || (v.cursor !== undefined && v.cursor !== null && typeof v.cursor !== 'string')) {
      return failedRead(call, 200, 'unreadable');
    }
    // An order that doesn't parse is counted, not fatal: the page still tells what it can. With `skipped > 0`, "not found" proves nothing.
    const orders: KalshiOrder[] = [];
    let skipped = 0;
    let unreadableMoney = 0;
    for (const item of v.orders) {
      const order = parseOrder(item, () => {
        unreadableMoney += 1;
      });
      if (order) orders.push(order);
      else skipped += 1;
    }
    if (skipped > 0) log(call, `${skipped} of ${v.orders.length} orders could not be read`);
    if (unreadableMoney > 0) log(call, `${unreadableMoney} fill costs or fees could not be read`);
    return { kind: 'ok', orders, cursor: typeof v.cursor === 'string' ? v.cursor : '', skipped };
  };

  const getOrders: OrderClient['getOrders'] = (q) => listOrders('get-orders', '/portfolio/orders', q);

  /**
   * One page of a fill list, `GET /portfolio/fills` or `GET /historical/fills` (the same query and answer), written as `listOrders` is: the
   * query checked, the page read and parsed, an item that doesn't parse counted. Every subaccount is read: no `subaccount` is sent. The
   * query is only `min_ts` (Unix seconds), `cursor` and `limit`.
   */
  const listFills = async (call: 'get-fills' | 'get-historical-fills', path: string, q: FillsQuery): Promise<FillsRead> => {
    const key = readKey();
    if (typeof key === 'string') {
      log(call, `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    const bad =
      !isRecord(q) ||
      (q.minTs !== undefined && (typeof q.minTs !== 'number' || !Number.isSafeInteger(q.minTs) || q.minTs < 0)) ||
      (q.cursor !== undefined && (typeof q.cursor !== 'string' || q.cursor.length > 2000)) ||
      (q.limit !== undefined && (typeof q.limit !== 'number' || !Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000));
    if (bad) {
      log(call, 'refused locally (bad-request)');
      return { kind: 'failed', code: 'bad-request' };
    }
    const qs = new URLSearchParams();
    if (q.minTs !== undefined) qs.set('min_ts', String(q.minTs));
    if (typeof q.cursor === 'string' && q.cursor !== '') qs.set('cursor', q.cursor);
    if (q.limit !== undefined) qs.set('limit', String(q.limit));
    const route = `${path}${qs.size > 0 ? `?${qs}` : ''}`;
    const read = await readWithRetry(call, route, key, Priority.Background);
    if ('failed' in read) return failedRead(call, 0, read.failed);
    if (read.answer.status !== 200) return failedRead(call, read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    if (!isRecord(v) || !Array.isArray(v.fills) || (v.cursor !== undefined && v.cursor !== null && typeof v.cursor !== 'string')) {
      return failedRead(call, 200, 'unreadable');
    }
    // A fill that doesn't parse is counted, not fatal: the caller records the others and treats the round as failed.
    const fills: RestFill[] = [];
    let skipped = 0;
    for (const item of v.fills) {
      const fill = parseRestFill(item);
      const raw = fill ? safeStringify(item) : '';
      if (fill && raw !== '') fills.push({ fill, raw });
      else skipped += 1;
    }
    if (skipped > 0) log(call, `${skipped} of ${v.fills.length} fills could not be read`);
    return { kind: 'ok', fills, cursor: typeof v.cursor === 'string' ? v.cursor : '', skipped };
  };

  const getFills: FillReader['getFills'] = (q) => listFills('get-fills', '/portfolio/fills', q);
  const getHistoricalFills: FillReader['getHistoricalFills'] = (q) => listFills('get-historical-fills', '/historical/fills', q);

  const getOrder: OrderClient['getOrder'] = async (orderId) => {
    const key = readKey();
    if (typeof key === 'string') {
      log('get-order', `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    if (typeof orderId !== 'string' || !KALSHI_ID.test(orderId)) {
      log('get-order', 'refused locally (bad-request)');
      return { kind: 'failed', code: 'bad-request' };
    }
    const read = await readWithRetry('get-order', `/portfolio/orders/${encodeURIComponent(orderId)}`, key);
    if ('failed' in read) return failedRead('get-order', 0, read.failed);
    if (read.answer.status === 404) {
      log('get-order', 'not found (404)');
      return { kind: 'not-found' };
    }
    if (read.answer.status !== 200) return failedRead('get-order', read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    let unreadableMoney = 0;
    const order = isRecord(v)
      ? parseOrder(v.order, () => {
          unreadableMoney += 1;
        })
      : null;
    if (unreadableMoney > 0) log('get-order', `${unreadableMoney} fill costs or fees could not be read`);
    return order ? { kind: 'ok', order } : failedRead('get-order', 200, 'unreadable');
  };

  /** One page of `GET /historical/orders` (orders canceled or executed before the cutoff), read and parsed as `getOrders` reads its list. */
  const getHistoricalOrders: OrderClient['getHistoricalOrders'] = (q) => listOrders('get-historical-orders', '/historical/orders', q);

  /** `GET /historical/cutoff`'s `orders_updated_ts` as Unix milliseconds, and `trades_created_ts` too when it is there and readable (left out otherwise). */
  const historicalCutoff: OrderClient['historicalCutoff'] = async () => {
    const key = readKey();
    if (typeof key === 'string') {
      log('get-cutoff', `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    const read = await readWithRetry('get-cutoff', '/historical/cutoff', key);
    if ('failed' in read) return failedRead('get-cutoff', 0, read.failed);
    if (read.answer.status !== 200) return failedRead('get-cutoff', read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    const ts = isRecord(v) ? isoToMs(v.orders_updated_ts) : null;
    if (ts === null || ts < 0) return failedRead('get-cutoff', 200, 'unreadable');
    const trades = isRecord(v) ? isoToMs(v.trades_created_ts) : null;
    if (trades !== null && trades >= 0) return { kind: 'ok', ordersUpdatedMs: ts, tradesCreatedMs: trades };
    // Absent is silent; present but unreadable is left out and noted (the fill catch-up then cannot tell where the historical fills end).
    if (isRecord(v) && v.trades_created_ts !== undefined) log('get-cutoff', 'trades_created_ts could not be read');
    return { kind: 'ok', ordersUpdatedMs: ts };
  };

  return { getOrders, getOrder, getHistoricalOrders, historicalCutoff, getFills, getHistoricalFills };
}

function safeKey(read: () => ReadKeyHandle | undefined): ReadKeyHandle | undefined {
  try {
    const key = read();
    return key && key.signer && typeof key.keyId === 'string' && key.keyId !== '' ? key : undefined;
  } catch {
    return undefined;
  }
}
