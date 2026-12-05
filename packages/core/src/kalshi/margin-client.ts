/**
 * A read-only client for Kalshi's margin (perps) API: the public market-data reads a perp's chart needs (docs/kalshi-facts.md,
 * "Perpetuals"). No order, no signed read: every call is an unsigned `get` on the `KalshiPublicClient` it is given, whose base
 * address already ends in `/trade-api/v2`, so the routes start `/margin/`. That client brings the limiter, the retries and the
 * timeout; perps reads have a budget of their own at Kalshi, so the caller gives this one a client with its own limiter.
 *
 * Each read's reply is parsed into plain values (margin-parse.ts): prices in $0.000001 units, counts in 0.01 contracts, every
 * result time in Unix ms. Queries keep Kalshi's Unix seconds (`startTs`, `endTs`, `minTs`, `maxTs`). A reply that can't be read
 * rejects with a fixed message that carries no value.
 */
import type { KalshiPublicClient } from './client';
import {
  PERP_PERIODS,
  parseMarginBookReply,
  parseMarginCandlesReply,
  parseMarginFundingEstimate,
  parseMarginFundingHistoryReply,
  parseMarginMarketReply,
  parseMarginMarketsReply,
  parseMarginPremiumReply,
  parseMarginRiskParameters,
  parseMarginTradesReply,
  type PerpBook,
  type PerpCandle,
  type PerpFundingEstimate,
  type PerpFundingPeriod,
  type PerpMarket,
  type PerpPeriod,
  type PerpPremiumPoint,
  type PerpRiskParameters,
  type PerpTrade,
} from './margin-parse';
import type { Warn } from './parse';
import { Priority } from './rate-limiter';
import type { CountedList, Page } from './types';

/** What the margin client needs of a `KalshiPublicClient`: its `get`, called without a key. */
export type MarginHttp = Pick<KalshiPublicClient, 'get'>;

/** Kalshi's cap on candles a call: a longer range is refused (`400`), so it is split into calls (seen 2026-11-27). */
export const MARGIN_CANDLES_PER_CALL = 5000;
/** The most calls one candle read makes (100,000 candles): a longer range is refused, so a caller's slip can't spend the read budget. */
export const MARGIN_CANDLE_MAX_CALLS = 20;
/** The most trades a page holds (`limit`, 1 to 1,000). */
export const MARGIN_TRADES_MAX_LIMIT = 1000;
/** Perps reads' own budget on the Basic tier, tokens a second; a read costs 10 (`REQUEST_COST`). */
export const PERPS_BASIC_TOKENS_PER_SECOND = 400;

export interface MarginReadOptions {
  /** Default `Priority.Interactive`; the markets list's is `Priority.Background`. */
  priority?: Priority;
  /** A caller that stops waiting (see `KalshiPublicClient.get`). */
  signal?: AbortSignal;
}

export type PerpMarketStatus = 'inactive' | 'active' | 'finalized';

export interface PerpCandleQuery {
  periodMinutes: PerpPeriod;
  /** Unix seconds: candles ending on or after it. */
  startTs: number;
  /** Unix seconds: candles ending on or before it. */
  endTs: number;
}

export interface PerpTradeQuery {
  ticker: string;
  /** 1 to 1,000; default 100. */
  limit?: number;
  /** Unix seconds. */
  minTs?: number;
  maxTs?: number;
  /** Only block trades (true), only book trades (false); both when omitted. */
  isBlockTrade?: boolean;
  /** `tradesPage` only: the cursor of the page before. */
  cursor?: string;
}

export interface MarginClient {
  /** Every perp, or those of one status, in one reply (no paging). A market that can't be read is left out and counted. */
  markets(q?: { status?: PerpMarketStatus }, opts?: MarginReadOptions): Promise<CountedList<PerpMarket>>;
  /** One market; an unknown ticker rejects with Kalshi's `404`. */
  market(ticker: string, opts?: MarginReadOptions): Promise<PerpMarket>;
  /** The book, each side best first; `depth` keeps that many levels a side (0 or omitted: all). */
  orderbook(ticker: string, q?: { depth?: number }, opts?: MarginReadOptions): Promise<PerpBook>;
  /**
   * Candles ending in `[startTs, endTs]`, ascending, read in calls of at most 5,000 candles each. The candle in progress, its trades so far,
   * is served when `endTs` reaches past its period's end (docs/kalshi-facts.md).
   */
  candles(ticker: string, q: PerpCandleQuery, opts?: MarginReadOptions): Promise<CountedList<PerpCandle>>;
  /** One page of trades, newest first; `cursor` null on the last page. */
  tradesPage(q: PerpTradeQuery, opts?: MarginReadOptions): Promise<Page<PerpTrade>>;
  /** Every page of trades in turn, newest first, following the cursor to an empty one or an empty page; stop early by leaving the loop. */
  trades(q: Omit<PerpTradeQuery, 'cursor'>, opts?: MarginReadOptions): AsyncGenerator<CountedList<PerpTrade>>;
  /** The in-progress funding period's estimate. */
  fundingEstimate(ticker: string, opts?: MarginReadOptions): Promise<PerpFundingEstimate>;
  /** Past fundings, newest first, in one reply (no paging); `startTs` and `endTs` default to the earliest and now. */
  fundingHistory(ticker: string, q?: { startTs?: number; endTs?: number }, opts?: MarginReadOptions): Promise<CountedList<PerpFundingPeriod>>;
  /** The premium index a second over [startTs, endTs) (Unix seconds; Kalshi refuses more than an hour). */
  premiumIndex(ticker: string, q: { startTs: number; endTs: number }, opts?: MarginReadOptions): Promise<CountedList<PerpPremiumPoint>>;
  riskParameters(opts?: MarginReadOptions): Promise<PerpRiskParameters>;
}

export interface MarginClientOptions {
  /** Told about fields that were dropped or records left out. Messages carry no data. */
  onWarning?: Warn;
  /** `trades` stops after this many pages, as a guard against a cursor that never ends. Default 100. */
  maxPages?: number;
}

const STATUSES: readonly string[] = ['inactive', 'active', 'finalized'];

function tickerPath(ticker: string): string {
  if (typeof ticker !== 'string' || ticker === '') throw new Error('margin: a ticker is required');
  return encodeURIComponent(ticker);
}

function seconds(v: number | undefined, what: string): number | undefined {
  if (v !== undefined && (!Number.isSafeInteger(v) || v < 0)) throw new Error(`margin: ${what} is not whole seconds`);
  return v;
}

/** A margin client over `http`, a `KalshiPublicClient` the caller built for perps reads (its own limiter). */
export function createMarginClient(http: MarginHttp, options: MarginClientOptions = {}): MarginClient {
  const warn = options.onWarning ?? (() => undefined);
  const maxPages = options.maxPages ?? 100;
  const get = (path: string, query: Record<string, string | number | undefined>, opts: MarginReadOptions, fallback = Priority.Interactive) =>
    http.get(path, query, opts.priority ?? fallback, undefined, opts.signal ? { signal: opts.signal } : {});

  const tradesPage = async (q: PerpTradeQuery, opts: MarginReadOptions = {}): Promise<Page<PerpTrade>> => {
    const limit = q.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > MARGIN_TRADES_MAX_LIMIT) throw new Error('margin: a trades limit is 1 to 1,000');
    tickerPath(q.ticker);
    const query = {
      ticker: q.ticker,
      limit,
      cursor: q.cursor || undefined,
      min_ts: seconds(q.minTs, 'min_ts'),
      max_ts: seconds(q.maxTs, 'max_ts'),
      is_block_trade: q.isBlockTrade === undefined ? undefined : String(q.isBlockTrade),
    };
    return parseMarginTradesReply(await get('/margin/trades', query, opts), warn);
  };

  return {
    async markets(q = {}, opts = {}) {
      if (q.status !== undefined && !STATUSES.includes(q.status)) throw new Error('margin: an unknown market status');
      return parseMarginMarketsReply(await get('/margin/markets', { status: q.status }, opts, Priority.Background), warn);
    },

    async market(ticker, opts = {}) {
      return parseMarginMarketReply(await get(`/margin/markets/${tickerPath(ticker)}`, {}, opts), warn);
    },

    async orderbook(ticker, q = {}, opts = {}) {
      if (q.depth !== undefined && (!Number.isSafeInteger(q.depth) || q.depth < 0)) throw new Error('margin: a book depth is a whole number');
      return parseMarginBookReply(await get(`/margin/markets/${tickerPath(ticker)}/orderbook`, { depth: q.depth }, opts));
    },

    async candles(ticker, q, opts = {}) {
      const path = `/margin/markets/${tickerPath(ticker)}/candlesticks`;
      if (!PERP_PERIODS.includes(q.periodMinutes)) throw new Error('margin: a candle period is 1, 60 or 1440 minutes');
      const startTs = seconds(q.startTs, 'start_ts');
      const endTs = seconds(q.endTs, 'end_ts');
      if (startTs === undefined || endTs === undefined || endTs < startTs) throw new Error('margin: a candle range needs a start and an end after it');
      // A call spans 4,999 periods, so it holds at most 5,000 candle ends; the next starts a second later, so none is read twice.
      const span = (MARGIN_CANDLES_PER_CALL - 1) * q.periodMinutes * 60;
      if (endTs - startTs >= MARGIN_CANDLE_MAX_CALLS * (span + 1)) throw new Error('margin: a candle range that long is refused');
      const out: PerpCandle[] = [];
      let skipped = 0;
      for (let from = startTs; from <= endTs; ) {
        const to = Math.min(endTs, from + span);
        const part = parseMarginCandlesReply(await get(path, { start_ts: from, end_ts: to, period_interval: q.periodMinutes }, opts), q.periodMinutes, warn);
        out.push(...part);
        skipped += part.skipped;
        from = to + 1;
      }
      out.sort((a, b) => a.endMs - b.endMs);
      return Object.assign(out, { skipped });
    },

    tradesPage,

    async *trades(q, opts = {}) {
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let n = 0; n < maxPages; n++) {
        const page = await tradesPage({ ...q, cursor }, opts);
        yield Object.assign(page.items, { skipped: page.skipped });
        // The end: no cursor, or a page with no trades at all (whether the last page's cursor is empty is unverified).
        if (page.cursor === null || page.items.length + page.skipped === 0) return;
        if (seen.has(page.cursor)) throw new Error('margin trades: the cursor repeated; stopping');
        seen.add(page.cursor);
        cursor = page.cursor;
      }
      throw new Error('margin trades: too many pages; stopping');
    },

    async fundingEstimate(ticker, opts = {}) {
      tickerPath(ticker);
      return parseMarginFundingEstimate(await get('/margin/funding_rates/estimate', { ticker }, opts), warn);
    },

    async fundingHistory(ticker, q = {}, opts = {}) {
      tickerPath(ticker);
      const query = { ticker, start_ts: seconds(q.startTs, 'start_ts'), end_ts: seconds(q.endTs, 'end_ts') };
      return parseMarginFundingHistoryReply(await get('/margin/funding_rates/historical', query, opts), warn);
    },

    async premiumIndex(ticker, q, opts = {}) {
      tickerPath(ticker);
      const query = { ticker, start_ts: seconds(q.startTs, 'start_ts'), end_ts: seconds(q.endTs, 'end_ts') };
      return parseMarginPremiumReply(await get('/margin/funding_rates/premium_index', query, opts), warn);
    },

    async riskParameters(opts = {}) {
      return parseMarginRiskParameters(await get('/margin/risk_parameters', {}, opts), warn);
    },
  };
}
