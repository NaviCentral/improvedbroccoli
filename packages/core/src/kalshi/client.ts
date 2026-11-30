/**
 * Kalshi's REST API: public reads, plus a few account reads signed with the read key. Nothing here writes.
 *
 * Every call goes through the rate limiter. Only reads happen here, so retrying
 * is always safe: 429 and server errors are retried with exponential backoff and
 * a bounded count (Developer Agreement §4.3). Combo markets are filtered out of
 * every market list.
 */
import { addressVerdict, authHeaders, KALSHI_BASE_URLS, REST_SCHEMES, type KalshiEnvironment, type Signer } from '@improvedbroccoli/kalshi-sign';
import { parseApiKeys } from '@improvedbroccoli/kalshi-keys';
import type { ApiKeysResponse } from '@improvedbroccoli/kalshi-keys';
import { safeText } from './sanitize';
import {
  parseBalance,
  parseCandle,
  parseCutoff,
  parseEvent,
  parseEventCandles,
  parseEventFeeChange,
  parseEventsWithMarkets,
  parseEventWithMarkets,
  parseIncentiveProgram,
  parseItems,
  parseMarket,
  parsePage,
  parsePositionsPage,
  parseSeries,
  parseSeriesFeeChange,
  type Warn,
  isoToMs,
} from './parse';
import { Priority, TokenBucket, type RateLimiter } from './rate-limiter';
import type {
  Balance,
  Candles,
  CountedList,
  EventCandles,
  EventFeeChange,
  EventWithMarkets,
  HistoricalCutoff,
  IncentiveProgram,
  KalshiEvent,
  Market,
  MarketPosition,
  Positions,
  Series,
  SeriesFeeChange,
} from './types';

/** The most pages `positionsAll` reads (1000 positions a page); more rejects. */
export const POSITIONS_ALL_MAX_PAGES = 10;

/** The Kalshi environment a client talks to: production only (defined beside the address rule, in `@improvedbroccoli/kalshi-sign`). */
export type { KalshiEnvironment };
/** Kalshi's recommended REST addresses (docs.kalshi.com, "API Environments", checked 2026-11-16), kept beside the address rule. */
export { KALSHI_BASE_URLS };

/**
 * Checks the address a client is given before anything is sent, and throws a fixed phrase that names no address if it may not be
 * used. It takes only an `https:` address on Kalshi's production domain (kalshi.com; the demo domain, kalshi.co, is refused),
 * or an `http:` address on this PC (loopback) for a test's fake, with no user name, password, query or fragment (`addressVerdict` in
 * `@improvedbroccoli/kalshi-sign`, which the live feed and the key bootstrap use too). Anything else is refused: the demo domain, a host that is not Kalshi's (a
 * mistyped or look-alike one would get the signed headers), plain `http:` to Kalshi, `https:` to this PC and any other scheme.
 */
function checkAddress(baseUrl: string, environment: KalshiEnvironment): void {
  const verdict = addressVerdict(baseUrl, environment, REST_SCHEMES);
  if (verdict === 'taken') return;
  if (verdict === 'unreadable') throw new Error(`a ${environment} Kalshi client was given an address it cannot read`);
  if (verdict === 'other-environment') {
    throw new Error(`a ${environment} Kalshi client can't use a demo address`);
  }
  throw new Error(`a ${environment} Kalshi client takes only an https address on Kalshi's ${environment} domain, or an http one on this PC for a test's fake`);
}
/** Kalshi bills most requests 10 tokens. */
export const REQUEST_COST = 10;
/**
 * No unauthenticated budget is documented. The limiter adapts around this starting maximum: it halves on a 429
 * (market pages are throttled above roughly 5 to 6 requests a second, checked 2026-11-06) and recovers slowly.
 */
export const DEFAULT_TOKENS_PER_SECOND = 100;

/**
 * `recordMark`: set on a read of the order path's own tier (`Priority.Orders`), for the recording wrapper in rest-wiring.ts (the private raw
 * file, KaDesk's decision 65 point 2). It is a per-call option of the request, never a header, and the wrapper takes it off before the request goes on.
 */
type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'error' | 'follow' | 'manual'; recordMark?: true }) => Promise<Response>;

export class KalshiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    detail: string,
  ) {
    super(`Kalshi ${status} on ${path}: ${detail}`);
    this.name = 'KalshiHttpError';
  }
}

/**
 * A request that Kalshi answered with a redirect. It was refused, not followed (a signed request's headers would go to wherever it
 * points, and any request would leave the addresses the client was built for, its answer read as Kalshi's), and it isn't retried:
 * asking again would be redirected again.
 */
export class KalshiRedirectError extends Error {
  constructor(readonly path: string) {
    super(`Kalshi redirected the request on ${path}; not followed`);
    this.name = 'KalshiRedirectError';
  }
}

/**
 * Whether a fetch failure is the refusal of a redirect asked for with `redirect: 'error'`. Node's fetch rejects with
 * `TypeError('fetch failed')` whose cause says "unexpected redirect"; other runtimes word it their own way, so any
 * message or cause that mentions a redirect counts (unverified in Electron's network stack).
 */
function isRedirectRefusal(err: unknown): boolean {
  const text = (e: unknown): string => (e instanceof Error ? e.message : '');
  return /redirect/i.test(text(err)) || /redirect/i.test(text((err as { cause?: unknown } | null)?.cause));
}

/** `GET /portfolio/balance` has a bucket of its own, 1 call a second with no burst; calls are kept this far apart (verified, 2026-11-11). */
export const BALANCE_SPACING_MS = 1_100;

export interface KalshiClientOptions {
  /** Required; only `'production'` is accepted, and the type alone doesn't hold for a value read from a file or the page. It picks the address. */
  environment: KalshiEnvironment;
  /**
   * Another address: an `http:` one on this PC, for a test's fake, or another `https:` host on its own environment's Kalshi domain,
   * with no user name, password, query or fragment. Any other is refused when the client is built (`checkAddress`).
   */
  baseUrl?: string;
  fetch?: FetchLike;
  limiter?: RateLimiter;
  /** Retries after the first attempt. Default 4. */
  maxRetries?: number;
  /** First retry delay; doubles each time, capped at 30 s. Default 500 ms. */
  retryBaseMs?: number;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock, in milliseconds, for spacing the balance calls. Injectable for tests. Default `Date.now`. */
  now?: () => number;
  /** The time a signed read is signed with, in milliseconds (step 9c-i: Kalshi's time by the measured offset). Default `Date.now`. */
  signNow?: () => number;
  /** Stop paging after this many pages, as a guard against a cursor that never ends. Default 5000. */
  maxPages?: number;
  /** Told about records that were skipped or had a field dropped. Messages carry no data. */
  onWarning?: Warn;
}

export interface MarketQuery {
  /** Kalshi's filter values: unopened, open, paused, closed, settled. Responses use other words. */
  status?: string;
  eventTicker?: string;
  seriesTicker?: string;
  tickers?: string[];
  /** Metadata changed since this time. Kalshi allows it only with `seriesTicker` (and the combo filter, which the live `/markets` request sends every time); the client refuses other combinations. */
  minUpdatedTs?: number;
  maxCloseTs?: number;
  minCloseTs?: number;
  minSettledTs?: number;
  maxSettledTs?: number;
  /** Page size, up to 1000. */
  limit?: number;
}

/** Kalshi rejects `min_updated_ts` combined with these (checked live, 2026-11-06). Only `seriesTicker` and `mve_filter` may go with it; `/markets` sends the latter every time, the historical list only when no series, event or tickers filter is given. */
const NOT_WITH_UPDATED_TS: (keyof MarketQuery)[] = [
  'status', 'eventTicker', 'tickers', 'maxCloseTs', 'minCloseTs', 'minSettledTs', 'maxSettledTs',
];

export interface EventQuery {
  status?: string;
  seriesTicker?: string;
  limit?: number;
}

export interface CandleQuery {
  /** Unix seconds. */
  startTs: number;
  endTs: number;
  /** Kalshi supports 1, 60 and 1440. */
  periodMinutes: 1 | 60 | 1440;
}

/** `GET /incentive_programs`' filters (verified, docs.kalshi.com, 2026-11-11). Kalshi's defaults are status and type `all`. */
export interface IncentiveQuery {
  /** `all`, `active`, `upcoming`, `closed` or `paid_out`. */
  status?: string;
  /** `all`, `liquidity`, `volume`, `margin_maker_volume` or `margin_taker_volume`. */
  type?: string;
  seriesTicker?: string;
  eventTicker?: string;
  /** Page size, up to 10,000. */
  limit?: number;
}

/** A read key's signer and ID. */
export type ReadAuth = { signer: Signer; keyId: string };

type Query = Record<string, string | number | undefined>;

/** One page of an account-record list: the items as Kalshi sent them (each a plain JSON object) and the next cursor ('' on the last page). */
export interface RecordsPage {
  items: Record<string, unknown>[];
  cursor: string;
}

/** A `min_ts` filter is a Unix time in whole seconds, not negative; it stays unsent when not given. */
function checkMinTs(route: string, minTs: number | undefined): number | undefined {
  if (minTs !== undefined && (!Number.isSafeInteger(minTs) || minTs < 0)) throw new Error(`${route}: min_ts is a whole number of seconds, not negative`);
  return minTs;
}

/** Kalshi's exchange status (`GET /exchange/status`): the whole exchange's, and each shard's by its `exchange_index`. */
export interface ExchangeStatus {
  exchangeActive: boolean;
  tradingActive: boolean;
  /** `intra_exchange_transfers_active`: whether intra-exchange transfers are permitted. Present only when Kalshi sent a boolean; absent is unknown (funding reads absent as paused). */
  transfersActive?: boolean;
  shards: { index: number; exchangeActive: boolean; tradingActive: boolean; transfersActive?: boolean }[];
}

export class KalshiPublicClient {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly limiter: RateLimiter;
  /** The environment this client talks to; the services that store what it fetches check it against their store. */
  readonly environment: KalshiEnvironment;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly signNow: () => number;
  private readonly maxPages: number;
  private readonly warn: Warn;
  /**
   * The balance reads in flight by read key ID, which a concurrent caller with the same key shares, and when the last one
   * ended. A read with another key never joins a call made with the old one.
   */
  private readonly balanceInFlight = new Map<string, Promise<Balance>>();
  private lastBalanceEndedAt = -Infinity;
  /** The per-shard balance reads in flight (key ID and index), and the tail of the queue every balance read (`balance()` too) goes through, one at a time, `BALANCE_SPACING_MS` apart. */
  private readonly shardBalanceInFlight = new Map<string, Promise<Balance>>();
  private shardBalanceTail: Promise<unknown> = Promise.resolve();

  constructor(opts: KalshiClientOptions) {
    if (opts?.environment !== 'production') {
      throw new Error('the Kalshi client needs its environment: production');
    }
    this.environment = opts.environment;
    this.baseUrl = (opts.baseUrl ?? KALSHI_BASE_URLS[opts.environment]).replace(/\/+$/, '');
    checkAddress(this.baseUrl, this.environment);
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.limiter = opts.limiter ?? new TokenBucket({ tokensPerSecond: DEFAULT_TOKENS_PER_SECOND });
    this.maxRetries = opts.maxRetries ?? 4;
    this.retryBaseMs = opts.retryBaseMs ?? 500;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.signNow = opts.signNow ?? ((): number => Date.now()); // looked up at each signature, as `authHeaders`'s own default is
    this.maxPages = opts.maxPages ?? 5000;
    this.warn = opts.onWarning ?? (() => undefined);
  }

  /** The limiter's current rate in tokens per second, if it reports one (the default token bucket does). */
  get currentRate(): number {
    return (this.limiter as { currentRate?: number }).currentRate ?? NaN;
  }

  // ---- Low level -------------------------------------------------------------

  /** One GET with rate limiting, retries and a timeout. Resolves to the parsed JSON body. */
  async get(
    path: string,
    query: Query = {},
    priority: Priority = Priority.Interactive,
    /** Sign the request with this key (a read key). The headers are made fresh for every attempt. */
    auth?: ReadAuth,
    /**
     * `ownBucket`: this route has its own rate bucket, so its 429 is still retried but doesn't slow the shared limiter.
     * `signal`: a caller that stops waiting. An aborted signal rejects the call with the signal's reason and the call is never retried: at once if it was aborted before the call
     * or while the call waits in the limiter's queue (the place is given up and no tokens are taken), by cutting the request in flight, and, for a call in the backoff
     * sleep between attempts, once that sleep has ended (the sleep is waited out, then the call rejects without another attempt). Without a signal, a call runs its attempts to the end.
     */
    opts: { ownBucket?: boolean; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    // The address was checked when the client was built; a route that did not start with `/` could change its host or port.
    if (!path.startsWith('/')) throw new Error('a Kalshi route starts with /');
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
    const url = `${this.baseUrl}${path}${qs.size > 0 ? `?${qs}` : ''}`;

    const stop = opts.signal;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      // Stopped: no attempt, no backoff sleep and no place in the limiter's queue is started for a caller that has gone. A request cut in flight fails with the signal's reason
      // and comes back here, where this check ends the loop instead of a retry. A sleep already started is not cut short: the check after it ends the call.
      // The signal goes to the limiter too, so that a caller that stopped while queued leaves the queue at once; the check after the acquire covers a limiter that ignores it.
      stop?.throwIfAborted();
      if (attempt > 0) await this.sleep(Math.min(30_000, this.retryBaseMs * 2 ** (attempt - 1)));
      stop?.throwIfAborted();
      await this.limiter.acquire(REQUEST_COST, priority, stop);
      stop?.throwIfAborted();
      try {
        const res = await this.fetchFn(url, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'improvedbroccoli',
            // The signed path is the full URL path without the query: the base URL's own path, then the route.
            ...(auth ? authHeaders(auth.signer, auth.keyId, 'GET', `${new URL(this.baseUrl).pathname}${path}`, this.signNow()) : {}),
          },
          signal: stop ? AbortSignal.any([stop, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
          // No request follows a redirect: a signed one's headers would go to wherever it points, and any request would leave the
          // addresses the client was built for (`checkAddress`), its answer read as Kalshi's. Kalshi doesn't redirect.
          redirect: 'error',
          // The order path's own reads (the gateway's market and fee reads, the Close's market read) are marked for the recording wrapper; no other call is.
          ...(priority === Priority.Orders ? { recordMark: true as const } : {}),
        });
        if (res.ok) {
          this.limiter.succeeded?.();
          // Reading the body can fail (timeout, reset) and is retried like any network error;
          // only a body that arrived whole but isn't JSON is a hard failure.
          const text = await res.text();
          try {
            return JSON.parse(text) as unknown;
          } catch {
            throw new KalshiHttpError(res.status, path, 'response was not JSON');
          }
        }
        const body = safeText(await res.text().catch(() => ''), 200); // untrusted: one short line
        const err = new KalshiHttpError(res.status, path, body || safeText(res.statusText, 60));
        if (res.status === 429 && !opts.ownBucket) this.limiter.throttled?.();
        if (res.status === 429 || res.status >= 500) {
          lastError = err;
          continue;
        }
        throw err; // other client errors won't improve on retry
      } catch (err) {
        // A refused redirect is a decision, not a network failure: it fails at once, without a retry.
        if (!(err instanceof KalshiHttpError) && isRedirectRefusal(err)) throw new KalshiRedirectError(path);
        if (err instanceof KalshiHttpError && err.status < 500 && err.status !== 429) throw err;
        lastError = err; // network failure, timeout, or a retryable status
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Follows cursors until the last page. `readPage` turns one response into its contents and the next cursor. */
  private async *follow<P extends { cursor: string | null }>(
    path: string,
    query: Query,
    priority: Priority,
    readPage: (body: unknown) => P,
    auth?: ReadAuth,
  ): AsyncGenerator<P> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let n = 0; n < this.maxPages; n++) {
      const page = readPage(await this.get(path, { ...query, cursor }, priority, auth));
      yield page;
      if (page.cursor === null) return;
      if (seen.has(page.cursor)) throw new Error(`${path}: the cursor repeated; stopping`);
      seen.add(page.cursor);
      cursor = page.cursor;
    }
    throw new Error(`${path}: more than ${this.maxPages} pages; stopping`);
  }

  /**
   * A paged list: items under `listKey`, and the next cursor under `cursorKey`, which the request sends back as `cursor`.
   * Each page says how many of its items couldn't be read (`skipped`).
   */
  private async *pages<T>(
    path: string,
    listKey: string,
    parseItem: (item: unknown, warn: Warn) => T,
    query: Query,
    priority: Priority,
    cursorKey = 'cursor',
  ): AsyncGenerator<CountedList<T>> {
    const read = (body: unknown) => parsePage(body, listKey, parseItem, this.warn, cursorKey);
    for await (const page of this.follow(path, query, priority, read)) yield counted(page.items, page.skipped);
  }

  // ---- Endpoints ---------------------------------------------------------------

  /** The archive cutoffs that split the live and historical tiers. */
  async historicalCutoff(priority?: Priority): Promise<HistoricalCutoff> {
    return parseCutoff(await this.get('/historical/cutoff', {}, priority));
  }

  /**
   * Live markets, a page at a time. On `/markets` combos are excluded by the request (`mve_filter`) and again by the parser,
   * so one that slips through is still dropped. Each page counts the markets that couldn't be read (`skipped`); combos
   * dropped on purpose aren't counted.
   */
  markets(q: MarketQuery = {}, priority: Priority = Priority.Background): AsyncGenerator<CountedList<Market>> {
    return this.marketPages('/markets', q, priority);
  }

  /**
   * Markets that settled before the historical cutoff, a page at a time, counted like `markets`. With no series, event or
   * tickers filter the request excludes combos too; with one of them Kalshi refuses `mve_filter` beside it, so only the
   * parser drops the combos.
   */
  historicalMarkets(q: MarketQuery = {}, priority: Priority = Priority.Background): AsyncGenerator<CountedList<Market>> {
    return this.marketPages('/historical/markets', q, priority);
  }

  private async *marketPages(path: string, q: MarketQuery, priority: Priority): AsyncGenerator<CountedList<Market>> {
    if (q.minUpdatedTs !== undefined) {
      const clash = NOT_WITH_UPDATED_TS.filter((k) => q[k] !== undefined);
      if (clash.length > 0) {
        throw new Error(`minUpdatedTs can't be combined with ${clash.join(', ')}: Kalshi rejects it`);
      }
    }
    // `GET /historical/markets` answers 400 ("tickers, event_ticker, series_ticker, and mve_filter filters are mutually
    // exclusive") when `mve_filter` comes with any of those three (checked, 2026-11-12), so the combo filter goes there only
    // when none is given. The live `/markets` still accepts it with all of them. Either way a combo that gets through is
    // dropped below by the parser's mark.
    const keepsComboFilter = path !== '/historical/markets' || (q.tickers === undefined && q.eventTicker === undefined && q.seriesTicker === undefined);
    const query: Query = {
      limit: q.limit ?? 1000,
      status: q.status,
      event_ticker: q.eventTicker,
      series_ticker: q.seriesTicker,
      tickers: q.tickers?.join(','),
      min_updated_ts: q.minUpdatedTs,
      max_close_ts: q.maxCloseTs,
      min_close_ts: q.minCloseTs,
      min_settled_ts: q.minSettledTs,
      max_settled_ts: q.maxSettledTs,
      mve_filter: keepsComboFilter ? 'exclude' : undefined,
    };
    for await (const items of this.pages(path, 'markets', parseMarket, query, priority)) {
      yield counted(
        items.filter((m) => !m.isCombo),
        items.skipped,
      );
    }
  }

  /**
   * The account's keys and its location attestation date, signed with the read key. The key list itself is
   * returned (key IDs and scopes), so callers must not log it.
   */
  async apiKeys(auth: ReadAuth, priority: Priority = Priority.Background): Promise<ApiKeysResponse> {
    return parseApiKeys(await this.get('/api_keys', {}, priority, auth));
  }

  /**
   * The primary account's cash and portfolio value across every shard (`GET /portfolio/balance`, signed with the read key;
   * the endpoint also accepts the narrower `read::portfolio_balance` scope). Kalshi gives it its own bucket, 1 call a
   * second at Basic and Advanced with no burst, and no draw on the read budget (verified, 2026-11-11). So it is read one
   * call at a time (a concurrent caller shares the call in flight, per key ID), at least `BALANCE_SPACING_MS`
   * after the last one ended, and a 429 from it is retried but doesn't slow the shared limiter.
   */
  balance(auth: ReadAuth, priority: Priority = Priority.Interactive): Promise<Balance> {
    const inFlight = this.balanceInFlight.get(auth.keyId);
    if (inFlight) return inFlight;
    const run = this.queuedBalance(auth, {}, priority);
    this.balanceInFlight.set(auth.keyId, run);
    const clear = () => {
      if (this.balanceInFlight.get(auth.keyId) === run) this.balanceInFlight.delete(auth.keyId);
    };
    run.then(clear, clear);
    return run;
  }

  /** One balance read in the one-at-a-time queue of every balance read, `BALANCE_SPACING_MS` after the last one ended (the bucket allows 1 a second). */
  private queuedBalance(auth: ReadAuth, params: Record<string, string | number>, priority: Priority): Promise<Balance> {
    const run = this.shardBalanceTail.then(async (): Promise<Balance> => {
      const wait = this.lastBalanceEndedAt + BALANCE_SPACING_MS - this.now();
      if (wait > 0) await this.sleep(wait);
      try {
        return parseBalance(await this.get('/portfolio/balance', params, priority, auth, { ownBucket: true }), this.warn);
      } finally {
        this.lastBalanceEndedAt = this.now();
      }
    });
    this.shardBalanceTail = run.catch(() => undefined);
    return run;
  }

  /**
   * The primary account's cash on ONE exchange shard (`GET /portfolio/balance?subaccount=0&exchange_index=<n>`, signed with the read key):
   * `balance` is that shard's, the funding code's authority for a shard's cash (the breakdown sums every subaccount). `exchangeIndex` is a
   * safe integer 0 to 1000, else this throws before any request. Same bucket, queue and spacing as `balance()`; a concurrent caller for the
   * same key and shard shares the call in flight, unless it asks for `fresh`: a read that starts after the call (a read made right after a
   * move or an order, which a call already in flight might not show) never joins one in flight, queued or sent, and gets a read of its own.
   */
  shardBalance(auth: ReadAuth, exchangeIndex: number, priority: Priority = Priority.Interactive, opts?: { fresh?: boolean }): Promise<Balance> {
    if (!Number.isSafeInteger(exchangeIndex) || exchangeIndex < 0 || exchangeIndex > 1000) return Promise.reject(new RangeError('balance: not an exchange index'));
    const id = `${auth.keyId}#${exchangeIndex}`;
    const inFlight = opts?.fresh === true ? undefined : this.shardBalanceInFlight.get(id);
    if (inFlight) return inFlight;
    const run = this.queuedBalance(auth, { subaccount: 0, exchange_index: exchangeIndex }, priority);
    this.shardBalanceInFlight.set(id, run);
    const clear = () => {
      if (this.shardBalanceInFlight.get(id) === run) this.shardBalanceInFlight.delete(id);
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * One account's positions in one event (`GET /portfolio/positions?event_ticker=`, signed with the read key). `subaccount` names the account
   * (0, the primary, to 63; sent as `subaccount`); left out, Kalshi's default, the primary account, applies. A read that feeds a cap or
   * never-flip names it (docs/positions.md, "Which account").
   * Kalshi's defaults apply (verified, docs.kalshi.com, 2026-11-11): unsettled positions only (whether closed markets
   * awaiting settlement count as unsettled isn't stated: unverified), and no count filter, so a fully exited position can be
   * listed with a position of 0 (`holdsAny` ignores it). The result is the owner's own: callers keep it in memory and must
   * not log it.
   */
  async positions(auth: ReadAuth, q: { eventTicker: string; subaccount?: number }, priority: Priority = Priority.Interactive): Promise<Positions> {
    // An empty filter would list every event's positions.
    if (q.eventTicker === '') throw new Error('positions: an event ticker is required');
    if (q.subaccount !== undefined && (!Number.isInteger(q.subaccount) || q.subaccount < 0 || q.subaccount > 63)) throw new Error('positions: the subaccount is a whole number from 0 to 63');
    const out: Positions = { markets: [], events: [] };
    const read = (body: unknown) => parsePositionsPage(body, this.warn);
    const query = q.subaccount === undefined ? { event_ticker: q.eventTicker } : { event_ticker: q.eventTicker, subaccount: q.subaccount };
    for await (const page of this.follow('/portfolio/positions', query, priority, read, auth)) {
      out.markets.push(...page.markets);
      out.events.push(...page.events);
    }
    return out;
  }

  /**
   * One page of the account's settlements for one subaccount (`GET /portfolio/settlements`, signed with the read key, 1000
   * to a page), only those at or after `minTs` (Unix seconds) when it is given. `subaccount` is always sent: 0 is the
   * primary account, and omitting it would list every subaccount's. The items are the owner's own data, returned as Kalshi
   * sent them: callers must not log them.
   */
  async settlementsPage(auth: ReadAuth, q: { subaccount: number; minTs?: number; cursor?: string }, priority: Priority = Priority.Background): Promise<RecordsPage> {
    if (!Number.isInteger(q.subaccount) || q.subaccount < 0 || q.subaccount > 63) throw new Error('settlements: the subaccount is a whole number from 0 to 63');
    return this.recordsPage('/portfolio/settlements', 'settlements', { limit: 1000, subaccount: q.subaccount, min_ts: checkMinTs('settlements', q.minTs), cursor: q.cursor || undefined }, priority, auth);
  }

  /**
   * One page of the account's deposits (`GET /portfolio/deposits`, signed with the read key, 500 to a page; Kalshi offers
   * no time or subaccount filter). The items are the owner's own data, returned as Kalshi sent them: callers must not log them.
   */
  async depositsPage(auth: ReadAuth, q: { cursor?: string }, priority: Priority = Priority.Background): Promise<RecordsPage> {
    return this.recordsPage('/portfolio/deposits', 'deposits', { limit: 500, cursor: q.cursor || undefined }, priority, auth);
  }

  /**
   * One page of the account's withdrawals (`GET /portfolio/withdrawals`, signed with the read key, 500 to a page; Kalshi
   * offers no time or subaccount filter). The items are the owner's own data, returned as Kalshi sent them: callers must not log them.
   */
  async withdrawalsPage(auth: ReadAuth, q: { cursor?: string }, priority: Priority = Priority.Background): Promise<RecordsPage> {
    return this.recordsPage('/portfolio/withdrawals', 'withdrawals', { limit: 500, cursor: q.cursor || undefined }, priority, auth);
  }

  /**
   * One page of the account's credit history, newest first (`GET /portfolio/credit_history`, signed with the read key,
   * 1000 to a page), only those at or after `minTs` (Unix seconds, inclusive) when it is given. The items are the owner's
   * own data, returned as Kalshi sent them: callers must not log them.
   */
  async creditHistoryPage(auth: ReadAuth, q: { minTs?: number; cursor?: string }, priority: Priority = Priority.Background): Promise<RecordsPage> {
    return this.recordsPage('/portfolio/credit_history', 'credits', { limit: 1000, min_ts: checkMinTs('credit_history', q.minTs), cursor: q.cursor || undefined }, priority, auth);
  }

  /**
   * One page of the transfers between the account's subaccounts (`GET /portfolio/subaccounts/transfers`, signed with the read
   * key, 1000 to a page). The items are the owner's own data, returned as Kalshi sent them: callers must not log them.
   */
  async subaccountTransfersPage(auth: ReadAuth, q: { cursor?: string }, priority: Priority = Priority.Background): Promise<RecordsPage> {
    return this.recordsPage('/portfolio/subaccounts/transfers', 'transfers', { limit: 1000, cursor: q.cursor || undefined }, priority, auth);
  }

  /**
   * One page of the account's transfers between exchange instances (`GET /portfolio/intra_exchange_instance_transfers`, signed
   * with the read key, 500 to a page; Kalshi omits the cursor at the end). The items are the owner's own data, returned as Kalshi
   * sent them: callers must not log them.
   */
  async internalTransfersPage(auth: ReadAuth, q: { cursor?: string }, priority: Priority = Priority.Background): Promise<RecordsPage> {
    return this.recordsPage('/portfolio/intra_exchange_instance_transfers', 'transfers', { limit: 500, cursor: q.cursor || undefined }, priority, auth);
  }

  /**
   * One page of the subaccount's open positions (`GET /portfolio/positions`, signed with the read key, 1000 to a page, only
   * non-zero ones: `count_filter=position`; Kalshi's default, unsettled, applies). The items are the market positions as Kalshi
   * sent them: the owner's own data, so callers must not log them.
   */
  async positionsPage(auth: ReadAuth, q: { subaccount: number; cursor?: string }, priority: Priority = Priority.Background): Promise<RecordsPage> {
    if (!Number.isInteger(q.subaccount) || q.subaccount < 0 || q.subaccount > 63) throw new Error('positions: the subaccount is a whole number from 0 to 63');
    return this.recordsPage('/portfolio/positions', 'market_positions', { limit: 1000, subaccount: q.subaccount, count_filter: 'position', cursor: q.cursor || undefined }, priority, auth);
  }

  /**
   * Every open market position of one subaccount: every page of `positionsPage`, each parsed by `parsePositionsPage` (event positions
   * aren't read). It stops at an empty cursor, and rejects on any page's failure, on a position it can't read (a skipped one would look
   * like holding nothing), on a cursor that repeats and past `POSITIONS_ALL_MAX_PAGES` pages: never a partial list. The result is the
   * owner's own data: callers keep it in memory and must not log it. It feeds the display only.
   */
  async positionsAll(auth: ReadAuth, subaccount: number, priority: Priority = Priority.Interactive): Promise<MarketPosition[]> {
    const out: MarketPosition[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let n = 0; n < POSITIONS_ALL_MAX_PAGES; n++) {
      const page = await this.positionsPage(auth, { subaccount, ...(cursor ? { cursor } : {}) }, priority);
      out.push(...parsePositionsPage({ market_positions: page.items, event_positions: [] }, this.warn).markets);
      if (page.cursor === '') return out;
      if (seen.has(page.cursor)) throw new Error('positions: the cursor repeated; stopping');
      seen.add(page.cursor);
      cursor = page.cursor;
    }
    throw new Error(`positions: more than ${POSITIONS_ALL_MAX_PAGES} pages; stopping`);
  }

  /** Every subaccount the account has (GET /portfolio/subaccounts/balances, signed with the read key): distinct `subaccount_number`s, ascending, always including 0. The balances themselves are dropped (never kept or logged). */
  async subaccountNumbers(auth: ReadAuth, priority: Priority = Priority.Background): Promise<number[]> {
    const route = 'subaccounts/balances';
    const body = await this.get('/portfolio/subaccounts/balances', {}, priority, auth);
    const list = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).subaccount_balances : undefined;
    if (!Array.isArray(list)) throw new Error(`${route}: the response has no subaccount_balances array`);
    const numbers = new Set<number>([0]);
    for (const item of list) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${route}: an item is not an object`);
      const n = (item as Record<string, unknown>).subaccount_number;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 63) throw new Error(`${route}: an item's subaccount_number is not a whole number from 0 to 63`);
      numbers.add(n);
    }
    return [...numbers].sort((a, b) => a - b);
  }

  /**
   * When Kalshi's portfolio reads (balance, orders, fills, positions) were last brought up to date (`GET /exchange/user_data_timestamp`, signed
   * with the read key), in Unix milliseconds: `as_of_time`. Kalshi calls it approximate and gives no lag figure (verified on docs.kalshi.com,
   * 2026-11-19). A read whose answer has no readable `as_of_time` rejects. Step 9b: a position read is trusted only once this has caught up.
   */
  async userDataTimestamp(auth: ReadAuth, priority: Priority = Priority.Interactive): Promise<number> {
    const body = await this.get('/exchange/user_data_timestamp', {}, priority, auth);
    const asOf = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).as_of_time : undefined;
    const ms = isoToMs(asOf);
    if (ms === null) throw new Error('user_data_timestamp: the response has no readable as_of_time');
    return ms;
  }

  /**
   * Whether Kalshi's exchange and its trading are open (`GET /exchange/status`, public): the whole exchange's `exchange_active` and
   * `trading_active`, and each shard's (`exchange_index_statuses`, each with its `exchange_index`; seen on 2026-11-19). A trading pause
   * refuses new orders and amends, an exchange pause every order request (KaDesk's decision 15 point 3). An answer without the two booleans, or with a
   * shard that can't be read, rejects: a pause must never read as open.
   */
  async exchangeStatus(priority: Priority = Priority.Interactive): Promise<ExchangeStatus> {
    const body = await this.get('/exchange/status', {}, priority);
    const v = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
    if (v === undefined || typeof v.exchange_active !== 'boolean' || typeof v.trading_active !== 'boolean') {
      throw new Error('exchange/status: the response has no exchange_active and trading_active');
    }
    const shards: ExchangeStatus['shards'] = [];
    const list = v.exchange_index_statuses;
    if (list !== undefined && list !== null) {
      if (!Array.isArray(list)) throw new Error('exchange/status: exchange_index_statuses is not a list');
      for (const item of list) {
        const s = typeof item === 'object' && item !== null && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
        const index = s?.exchange_index;
        if (s === undefined || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || typeof s.exchange_active !== 'boolean' || typeof s.trading_active !== 'boolean') {
          throw new Error('exchange/status: a shard cannot be read');
        }
        shards.push({ index, exchangeActive: s.exchange_active, tradingActive: s.trading_active, ...(typeof s.intra_exchange_transfers_active === 'boolean' ? { transfersActive: s.intra_exchange_transfers_active } : {}) });
      }
    }
    return { exchangeActive: v.exchange_active, tradingActive: v.trading_active, ...(typeof v.intra_exchange_transfers_active === 'boolean' ? { transfersActive: v.intra_exchange_transfers_active } : {}), shards };
  }

  /**
   * The netting setting of every subaccount (`GET /portfolio/subaccounts/netting`, signed with the read key): `netting_configs`, each with its
   * `subaccount_number` (0 to 63), `enabled` and `exchange_index` (null when absent). Kalshi's docs don't say what netting does (verified on
   * docs.kalshi.com, 2026-11-19); a position's `netting_enabled` is fixed at the subaccount's first order in the event. An item that can't be
   * read rejects the whole answer.
   */
  async nettingConfigs(auth: ReadAuth, priority: Priority = Priority.Interactive): Promise<{ subaccount: number; enabled: boolean; exchangeIndex: number | null }[]> {
    const route = 'subaccounts/netting';
    const body = await this.get('/portfolio/subaccounts/netting', {}, priority, auth);
    const list = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).netting_configs : undefined;
    if (!Array.isArray(list)) throw new Error(`${route}: the response has no netting_configs array`);
    return list.map((item: unknown) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${route}: an item is not an object`);
      const o = item as Record<string, unknown>;
      const n = o.subaccount_number;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 63) throw new Error(`${route}: an item's subaccount_number is not a whole number from 0 to 63`);
      if (typeof o.enabled !== 'boolean') throw new Error(`${route}: an item's enabled is not a boolean`);
      const x = o.exchange_index;
      return { subaccount: n, enabled: o.enabled, exchangeIndex: typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : null };
    });
  }

  /** A market's object exactly as Kalshi sent it (the `market` of `GET /markets/{ticker}`). A 404 rejects as `KalshiHttpError`. */
  async marketRaw(ticker: string, priority: Priority = Priority.Background): Promise<Record<string, unknown>> {
    if (typeof ticker !== 'string' || ticker === '') throw new Error('market: a ticker is required');
    const body = await this.get(`/markets/${encodeURIComponent(ticker)}`, {}, priority);
    const market = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).market : undefined;
    if (typeof market !== 'object' || market === null || Array.isArray(market)) throw new Error('market: the response has no market object');
    return market as Record<string, unknown>;
  }

  /**
   * The one-minute candle that ends at `endTs` (Unix seconds) for a market, exactly as Kalshi sent it, or undefined when Kalshi has
   * none for that minute. Tries the live endpoint (its series found through the market's event) and, when the live market, event
   * or candles answer 404, the historical one, whose own 404 also means none. Any other failure rejects. Reads
   * `start_ts = endTs - 120` to `end_ts = endTs` and picks the item whose `end_period_ts` is `endTs`.
   */
  async minuteCandleRaw(ticker: string, endTs: number, priority: Priority = Priority.Background): Promise<Record<string, unknown> | undefined> {
    if (typeof ticker !== 'string' || ticker === '') throw new Error('candle: a ticker is required');
    if (!Number.isSafeInteger(endTs) || endTs <= 0) throw new Error('candle: the end is a positive whole number of seconds');
    const query: Query = { start_ts: endTs - 120, end_ts: endTs, period_interval: 1 };
    const pick = (body: unknown): Record<string, unknown> | undefined => {
      const list = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).candlesticks : undefined;
      if (list === undefined || list === null) return undefined; // Kalshi leaves the list out when it has no candle
      if (!Array.isArray(list)) throw new Error('candle: the list is not an array');
      for (const item of list) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error('candle: an item is not an object');
      }
      return (list as Record<string, unknown>[]).find((c) => c.end_period_ts === endTs);
    };
    try {
      const market = await this.marketRaw(ticker, priority);
      const eventTicker = market.event_ticker;
      if (typeof eventTicker !== 'string' || eventTicker === '') throw new Error('candle: the market has no event ticker');
      const event = await this.event(eventTicker, priority);
      const path = `/series/${encodeURIComponent(event.seriesTicker)}/markets/${encodeURIComponent(ticker)}/candlesticks`;
      return pick(await this.get(path, query, priority));
    } catch (err) {
      if (!(err instanceof KalshiHttpError) || err.status !== 404) throw err;
    }
    try {
      return pick(await this.get(`/historical/markets/${encodeURIComponent(ticker)}/candlesticks`, query, priority));
    } catch (err) {
      if (err instanceof KalshiHttpError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** One signed read of an account-record list, its body checked and its items passed on untouched. Errors never carry an item's text. */
  private async recordsPage(path: string, listKey: string, query: Query, priority: Priority, auth: ReadAuth): Promise<RecordsPage> {
    const route = path.slice('/portfolio/'.length);
    const body = await this.get(path, query, priority, auth);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error(`${route}: the response is not an object`);
    const rec = body as Record<string, unknown>;
    const cursor = rec.cursor;
    if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') throw new Error(`${route}: the cursor is not a string`);
    const list = rec[listKey];
    if (list === undefined || list === null) {
      if (cursor) throw new Error(`${route}: the response has a cursor but no list`);
      return { items: [], cursor: '' };
    }
    if (!Array.isArray(list)) throw new Error(`${route}: the list is not an array`);
    for (const item of list) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${route}: an item is not an object`);
    }
    return { items: list as Record<string, unknown>[], cursor: cursor ?? '' };
  }

  /**
   * One market by ticker from the live endpoint, which serves open markets and recently settled ones; a market that settled
   * before the historical cutoff is a 404 here and is read with `historicalMarket` (checked against Kalshi,
   * 2026-11-12). Combos are NOT filtered here: check `isCombo`. Throws a 404 `KalshiHttpError` if unknown.
   */
  async market(ticker: string, priority?: Priority): Promise<Market> {
    const body = (await this.get(`/markets/${encodeURIComponent(ticker)}`, {}, priority)) as { market?: unknown };
    return parseMarket(body.market, this.warn);
  }

  /** One market from the historical tier. Throws a 404 `KalshiHttpError` if it isn't archived. */
  async historicalMarket(ticker: string, priority?: Priority): Promise<Market> {
    const body = (await this.get(`/historical/markets/${encodeURIComponent(ticker)}`, {}, priority)) as {
      market?: unknown;
    };
    return parseMarket(body.market, this.warn);
  }

  /** Events (Kalshi already excludes combo events here). */
  events(q: EventQuery = {}, priority: Priority = Priority.Background): AsyncGenerator<CountedList<KalshiEvent>> {
    return this.pages(
      '/events',
      'events',
      parseEvent,
      { limit: q.limit ?? 200, status: q.status, series_ticker: q.seriesTicker },
      priority,
    );
  }

  async event(eventTicker: string, priority?: Priority): Promise<KalshiEvent> {
    const body = (await this.get(`/events/${encodeURIComponent(eventTicker)}`, {}, priority)) as { event?: unknown };
    return parseEvent(body.event, this.warn);
  }

  /**
   * One event with its markets (`GET /events/{ticker}?with_nested_markets=true`). Combos are dropped, as the catalog
   * sync drops them, and markets settled before the historical cutoff aren't listed (verified, docs.kalshi.com).
   * `skipped` counts the markets that couldn't be read, and those judged a combo by their shard or prefix alone (dropped and
   * counted: see `withoutCombos`); a caller that needs the whole list checks it is 0. Each market
   * carries its `isProvisional`, which only this read gives (types.ts, `EventMarket`).
   */
  async eventWithMarkets(eventTicker: string, priority: Priority = Priority.Interactive): Promise<EventWithMarkets> {
    const path = `/events/${encodeURIComponent(eventTicker)}`;
    const read = parseEventWithMarkets(await this.get(path, { with_nested_markets: 'true' }, priority), this.warn);
    return withoutCombos(read);
  }

  /**
   * A series' events with their markets in one request (`GET /events?series_ticker=…&with_nested_markets=true`).
   * With `unopened` or `open` Kalshi lists them in ascending `strike_date` (checked 2026-11-12), and they stay in that
   * order. Not paged: `limit` is the most events returned, which is how the ladder keeps a 15-minute series' 48
   * listed events to the next few. `minCloseTs` (Unix seconds) keeps the events with a market closing after it. Each
   * event's markets are read as `eventWithMarkets` reads them (combos dropped, guessed ones counted in `skipped`); `skipped` counts what couldn't be read.
   */
  async eventsWithMarkets(
    q: { seriesTicker: string; status: 'unopened' | 'open'; limit: number; minCloseTs?: number },
    priority: Priority = Priority.Interactive,
    /** A caller that stops waiting (see `get`). */
    signal?: AbortSignal,
  ): Promise<{ events: EventWithMarkets[]; skipped: number }> {
    const query: Query = {
      series_ticker: q.seriesTicker,
      status: q.status,
      limit: q.limit,
      with_nested_markets: 'true',
      min_close_ts: q.minCloseTs,
    };
    const { events, skipped } = parseEventsWithMarkets(await this.get('/events', query, priority, undefined, { signal }), this.warn);
    // Each event's markets are screened as `eventWithMarkets` screens them, and the same count goes into the total, which
    // is what the ladder's per-event subtraction expects (ladder-reads.ts, `wholeEventsSkipped`).
    const screened = events.map(withoutCombos);
    return { events: screened, skipped: skipped + screened.reduce((n, e, i) => n + (e.skipped - events[i]!.skipped), 0) };
  }

  async series(seriesTicker: string, priority?: Priority): Promise<Series> {
    const body = (await this.get(`/series/${encodeURIComponent(seriesTicker)}`, {}, priority)) as { series?: unknown };
    return parseSeries(body.series, this.warn);
  }

  /** All series, optionally for one category. This list isn't paginated. */
  async seriesList(category?: string, priority: Priority = Priority.Background): Promise<Series[]> {
    const body = (await this.get('/series', { category }, priority)) as { series?: unknown };
    if (!Array.isArray(body.series)) throw new TypeError('series list: missing "series"');
    return parseItems(body.series, 'series', parseSeries, this.warn);
  }

  /**
   * Series fee changes (`GET /series/fee_changes`, public, not paged; verified, docs.kalshi.com, 2026-11-11). Kalshi
   * lists only upcoming changes unless `showHistorical` is set, which lists every past and upcoming one. A change that
   * can't be read in full is skipped, reported and counted in `skipped`, so the pricing can refuse the fee (section 2).
   */
  async seriesFeeChanges(
    q: { seriesTicker?: string; showHistorical?: boolean } = {},
    priority: Priority = Priority.Background,
  ): Promise<CountedList<SeriesFeeChange>> {
    const query: Query = {
      series_ticker: q.seriesTicker,
      show_historical: q.showHistorical === undefined ? undefined : String(q.showHistorical),
    };
    const body = (await this.get('/series/fee_changes', query, priority)) as { series_fee_change_arr?: unknown } | null;
    const list = body?.series_fee_change_arr;
    if (!Array.isArray(list)) throw new TypeError('series fee changes: missing "series_fee_change_arr"');
    let skipped = 0;
    return counted(parseItems(list, 'series_fee_change_arr', parseSeriesFeeChange, this.warn, () => (skipped += 1)), skipped);
  }

  /**
   * Event fee-override changes, a page at a time (`GET /events/fee_changes`, public; verified, docs.kalshi.com,
   * 2026-11-11). It takes an event filter and cursor paging, and has no `show_historical`. Each page counts the changes
   * it skipped (`skipped`), as `seriesFeeChanges` does.
   */
  eventFeeChanges(
    q: { eventTicker?: string; limit?: number } = {},
    priority: Priority = Priority.Background,
  ): AsyncGenerator<CountedList<EventFeeChange>> {
    const query: Query = { event_ticker: q.eventTicker, limit: q.limit ?? 1000 };
    return this.pages('/events/fee_changes', 'event_fee_changes', parseEventFeeChange, query, priority);
  }

  /** Kalshi's incentive programmes, a page at a time (`GET /incentive_programs`, public). Its next cursor is `next_cursor`. */
  incentivePrograms(q: IncentiveQuery = {}, priority: Priority = Priority.Background): AsyncGenerator<CountedList<IncentiveProgram>> {
    const query: Query = {
      status: q.status,
      type: q.type,
      series_ticker: q.seriesTicker,
      event_ticker: q.eventTicker,
      limit: q.limit ?? 1000,
    };
    return this.pages('/incentive_programs', 'incentive_programs', parseIncentiveProgram, query, priority, 'next_cursor');
  }

  /** Candles from the live tier. Needs the series ticker. */
  async candles(
    seriesTicker: string,
    ticker: string,
    q: CandleQuery,
    priority: Priority = Priority.Interactive,
  ): Promise<Candles> {
    const path = `/series/${encodeURIComponent(seriesTicker)}/markets/${encodeURIComponent(ticker)}/candlesticks`;
    return this.parseCandles(await this.get(path, candleQuery(q), priority), q);
  }

  /**
   * An event's candlesticks, one bar list per market in a single request (`GET /series/{series}/events/{event}/candlesticks`,
   * public). Kalshi stops early when markets times periods pass 5,000 and says where in `adjustedEndTs`; a caller
   * that wants more asks again from there. A market with no bar in a period simply has none, and an event settled
   * before the historical cutoff gives empty lists. Only `adjustedEndTs` is on Kalshi's page; the rest is unverified
   * (docs/market-data.md).
   */
  async eventCandles(
    seriesTicker: string,
    eventTicker: string,
    q: CandleQuery,
    priority: Priority = Priority.Interactive,
    /** A caller that stops waiting (see `get`). */
    signal?: AbortSignal,
  ): Promise<EventCandles> {
    const path = `/series/${encodeURIComponent(seriesTicker)}/events/${encodeURIComponent(eventTicker)}/candlesticks`;
    return parseEventCandles(await this.get(path, candleQuery(q), priority, undefined, { signal }), this.warn, { startTs: q.startTs, endTs: q.endTs });
  }

  /** Candles for a market that settled before the historical cutoff. */
  async historicalCandles(ticker: string, q: CandleQuery, priority: Priority = Priority.Interactive): Promise<Candles> {
    const path = `/historical/markets/${encodeURIComponent(ticker)}/candlesticks`;
    return this.parseCandles(await this.get(path, candleQuery(q), priority), q);
  }

  private parseCandles(body: unknown, q: CandleQuery): Candles {
    const list = (body as { candlesticks?: unknown } | null)?.candlesticks;
    if (!Array.isArray(list)) throw new TypeError('candles: missing "candlesticks"');
    let skipped = 0;
    const out: Candles = parseItems(list, 'candlesticks', (c, warn) => parseCandle(c, q.periodMinutes, warn), this.warn, () => (skipped += 1));
    // A bar that couldn't be read is missing from `out`; the caller must not record this window as fully fetched.
    if (skipped > 0) out.incomplete = true;
    return out;
  }
}

/**
 * An event read's combo screen. Combos are dropped. `GET /events` already leaves them out, so one that
 * names its collection (`mveCollectionTicker`) is dropped silently, but one judged a combo by the shard or the ticker
 * prefix alone is a guess that could hide a real market: it is dropped and counted in `skipped`, so the pricing proof
 * sees an incomplete read (it refuses while `skipped` isn't 0) and not a silently shorter market list.
 */
function withoutCombos(read: EventWithMarkets): EventWithMarkets {
  const guessed = read.markets.filter((m) => m.isCombo && m.mveCollectionTicker === null).length;
  const markets = read.markets.filter((m) => !m.isCombo);
  return { ...read, markets, skipped: read.skipped + guessed };
}

/** A list with its skipped count (types.ts, `CountedList`). */
function counted<T>(items: T[], skipped: number): CountedList<T> {
  return Object.assign(items, { skipped });
}

function candleQuery(q: CandleQuery): Query {
  return { start_ts: q.startTs, end_ts: q.endTs, period_interval: q.periodMinutes };
}
