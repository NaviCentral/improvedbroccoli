/**
 * The core's perp reads for the window (the chart phase's perp tab, the search and the fresh start; read-only, nothing on the order path): a market
 * with its funding estimate, its candles at the chart's six intervals, its book, and the list of perps the search looks in and the fresh start
 * opens the first active one of (decision 54's 168a). Built on the margin client
 * (kalshi/margin-client.ts), which has its own client and rate bucket; units as it parses them (micro-dollars, 0.01 contracts, Unix ms).
 *
 * Each read answers once and never rejects: a failure is one of `PERP_ERRORS`' fixed phrases, never Kalshi's text or a value. The window polls
 * (the margin feed's signed handshake is unverified, so the feed waits): each poll is a read here, nothing is kept but the search's list.
 *
 * The list is read at the Background priority, at the core's start and again at a search or a look at the whole list once it is 5 minutes old (one
 * read at a time). A search answers at once from the list held, never waiting on Kalshi (`[]` before the first good read). A look at the whole list
 * (the fresh start's) answers at once too when a list is held; with none held yet, it waits for the read under way (or the one it starts, when
 * one is due), so a window that loads before the core's first read still gets the list (the data channel bounds the wait). A read that fails keeps
 * the last good list, and the next read waits 60 s from the failure, so an outage costs one read a minute at most and one log line in all.
 */
import { MAX_PERP_BOOK_LEVELS, MAX_PERP_CANDLE_BARS, MAX_PERP_FUNDING_DAYS, MAX_PERP_HITS, MAX_PERP_PREMIUM_SEC, PERP_NOT_FOUND, PERP_READ_FAILED, PERP_READ_REFUSED, PERP_STATUSES, type ChartInterval, type PerpBar, type PerpBookView, type PerpFunding, type PerpFundingView, type PerpPremium, type PerpHit, type PerpMarkView, type PerpStatus, type PerpView } from '@improvedbroccoli/protocol';
import { KalshiHttpError } from './kalshi/client';
import type { MarginClient } from './kalshi/margin-client';
import type { PerpMark, PerpMarket } from './kalshi/margin-parse';
import { Priority } from './kalshi/rate-limiter';
import { perpBarsIn, perpCandleRange } from './perp-bars';

/** How long the search's list of perps is kept before it is read again. */
export const PERP_LIST_KEEP_MS = 5 * 60_000;
/** How long after a failed read of the list the next one may start. */
export const PERP_LIST_RETRY_MS = 60_000;

/** What a read answers instead of its value: fixed phrases only (the first three are the protocol's, which the window and the fake core use too). */
export const PERP_ERRORS = {
  failed: PERP_READ_FAILED,
  notFound: PERP_NOT_FOUND,
  refused: PERP_READ_REFUSED,
  tooManyBars: 'that range holds too many bars',
  unavailable: 'perp reads are not available',
} as const;

export type PerpMarketAnswer = { market: PerpView | null; funding: PerpFundingView | null; error: string | null };
export type PerpCandlesAnswer = { bars: PerpBar[] | null; error: string | null };
export type PerpBookAnswer = { book: PerpBookView | null; error: string | null };
export type PerpFundingAnswer = { fundings: PerpFunding[] | null; error: string | null };
export type PerpPremiumAnswer = { minutes: PerpPremium[] | null; error: string | null };

export interface PerpService {
  market(ticker: string, signal?: AbortSignal): Promise<PerpMarketAnswer>;
  /** The bars of `periodMinutes` that opened in [fromTs, toTs) (Unix seconds), at most `MAX_PERP_CANDLE_BARS` bars' span. */
  candles(q: { ticker: string; periodMinutes: ChartInterval; fromTs: number; toTs: number }, signal?: AbortSignal): Promise<PerpCandlesAnswer>;
  book(ticker: string, signal?: AbortSignal): Promise<PerpBookAnswer>;
  /** The fundings paid in [fromTs, toTs) (Unix seconds), at most `MAX_PERP_FUNDING_DAYS` days' span, oldest first. */
  funding(q: { ticker: string; fromTs: number; toTs: number }, signal?: AbortSignal): Promise<PerpFundingAnswer>;
  /** The premium index over [fromTs, toTs) (Unix seconds), at most `MAX_PERP_PREMIUM_SEC`, each minute's last value, oldest first. */
  premium(q: { ticker: string; fromTs: number; toTs: number }, signal?: AbortSignal): Promise<PerpPremiumAnswer>;
  /** The perps whose ticker or title contains `text` (case-insensitive), at most `MAX_PERP_HITS`, active ones first; from the list held, at once. */
  search(text: string): PerpHit[];
  /**
   * Every perp in the list held, in its order (active ones first, then by ticker), as copies; at once when a list is held. With none held yet, it
   * waits for the read under way, or the one it starts when one is due (the caller bounds the wait): `[]` when that read fails, and at once when no
   * read is under way or due (the last one failed under 60 s ago). Never rejects.
   */
  list(): Promise<PerpHit[]>;
  /** Reads the list now, unless a read is under way (whose end it then waits for). Never rejects. */
  refreshList(): Promise<void>;
}

export type PerpReads = Pick<MarginClient, 'markets' | 'market' | 'orderbook' | 'candles' | 'fundingEstimate' | 'fundingHistory' | 'premiumIndex'>;

/** Kalshi's word as one of ours; null for a word we don't know (that market is refused, and left out of the list). */
function statusOf(word: string): PerpStatus | null {
  return PERP_STATUSES.includes(word as PerpStatus) ? (word as PerpStatus) : null;
}

/** Each minute's last value among `points` (a second each) in [fromTs, toTs) (Unix seconds): the minute's start and that value, oldest first (decision 58, 184a). */
export function minuteValues(points: readonly { timeMs: number; value: string }[], fromTs: number, toTs: number): PerpPremium[] {
  const byMinute = new Map<number, { timeMs: number; value: string }>();
  for (const p of points) {
    if (p.timeMs < fromTs * 1000 || p.timeMs >= toTs * 1000) continue;
    const minute = Math.floor(p.timeMs / 60_000) * 60_000;
    const held = byMinute.get(minute);
    if (!held || p.timeMs >= held.timeMs) byMinute.set(minute, p);
  }
  return [...byMinute].sort((a, b) => a[0] - b[0]).map(([timeMs, p]) => ({ timeMs, value: p.value }));
}

/** The fixed phrase for a failed read: Kalshi's 404 is no such perp, its other refusals of the request (but a 429) are a refusal. */
export function perpError(err: unknown): string {
  if (err instanceof KalshiHttpError) {
    if (err.status === 404) return PERP_ERRORS.notFound;
    if (err.status >= 400 && err.status < 500 && err.status !== 429) return PERP_ERRORS.refused;
  }
  return PERP_ERRORS.failed;
}

const markOf = (m: PerpMark | null): PerpMarkView | null => (m === null ? null : { price: m.price, tsMs: m.tsMs });

/** The window's view of a market; null when its status is not one we know. */
export function perpViewOf(m: PerpMarket): PerpView | null {
  const status = statusOf(m.status);
  if (status === null) return null;
  return {
    ticker: m.ticker,
    title: m.title,
    assetClass: m.assetClass,
    status,
    contractSize: m.contractSize,
    underlyingMultiplier: m.underlyingMultiplier,
    tickSize: m.tickSize,
    bid: m.bid,
    ask: m.ask,
    lastPrice: m.lastPrice,
    bidSize: m.bidSize,
    askSize: m.askSize,
    settlementMark: markOf(m.settlementMark),
    liquidationMark: markOf(m.liquidationMark),
    referencePrice: markOf(m.referencePrice),
    leverageEstimate: m.leverageEstimate,
    leverageEstimates: (m.leverageEstimates ?? []).flatMap((l) => (l.leverage === null ? [] : [{ notionalDollars: l.notionalDollars, leverage: l.leverage }])),
    schedule: m.schedule === null ? null : { ...m.schedule },
    volume24h: m.volume24h,
    openInterest: m.openInterest,
  };
}

export function createPerpService(o: { client: PerpReads; now?: () => number; log?: (line: string) => void }): PerpService {
  const { client } = o;
  const now = o.now ?? Date.now;
  const log = (line: string): void => {
    try {
      o.log?.(line);
    } catch {
      // a failing logger must not stop a read
    }
  };
  let list: { hits: PerpHit[]; atMs: number } | null = null;
  /** When the last read of the list failed; null after a good one (or before any). */
  let failedAtMs: number | null = null;
  let reading: Promise<void> | undefined;
  const opts = (signal?: AbortSignal) => (signal ? { signal } : {});

  const refreshList = (): Promise<void> => {
    reading ??= client
      .markets({}, { priority: Priority.Background })
      .then(
        (markets) => {
          const hits = markets.flatMap((m) => {
            const status = statusOf(m.status);
            return status === null ? [] : [{ ticker: m.ticker, title: m.title, assetClass: m.assetClass, status }];
          });
          // Active ones first, then by ticker: the order every search keeps.
          hits.sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0));
          list = { hits, atMs: now() };
          failedAtMs = null;
        },
        () => {
          // The last good list stays; an outage is logged once, at its first failure.
          if (failedAtMs === null) log('perps: the list of perps could not be read');
          failedAtMs = now();
        },
      )
      .finally(() => {
        reading = undefined;
      });
    return reading;
  };

  /** The list held (null before the first good read), after starting a read when it is due: 5 minutes after the last good one, 60 s after a failure. */
  const listHeld = (): PerpHit[] | null => {
    const t0 = now();
    if (failedAtMs !== null ? t0 - failedAtMs >= PERP_LIST_RETRY_MS : list === null || t0 - list.atMs >= PERP_LIST_KEEP_MS) void refreshList();
    return list?.hits ?? null;
  };

  return {
    async market(ticker, signal) {
      // The estimate is read beside the market; failing alone, it leaves the market answered with no funding.
      const estimate = client.fundingEstimate(ticker, opts(signal)).then(
        (e): PerpFundingView => ({ rate: e.rate, nextFundingTimeMs: e.nextFundingMs, markPrice: e.markPrice }),
        () => null,
      );
      try {
        const market = perpViewOf(await client.market(ticker, opts(signal)));
        if (market === null) return { market: null, funding: null, error: PERP_ERRORS.failed };
        return { market, funding: await estimate, error: null };
      } catch (err) {
        return { market: null, funding: null, error: perpError(err) };
      }
    },

    async candles(q, signal) {
      if (!Number.isSafeInteger(q.fromTs) || !Number.isSafeInteger(q.toTs) || q.fromTs >= q.toTs || q.fromTs < 0) return { bars: null, error: PERP_ERRORS.refused };
      if ((q.toTs - q.fromTs) / (q.periodMinutes * 60) > MAX_PERP_CANDLE_BARS) return { bars: null, error: PERP_ERRORS.tooManyBars };
      try {
        const range = perpCandleRange(q.fromTs, q.toTs, q.periodMinutes);
        const candles = await client.candles(q.ticker, range, opts(signal));
        return { bars: perpBarsIn(candles, q.fromTs, q.toTs, q.periodMinutes), error: null };
      } catch (err) {
        return { bars: null, error: perpError(err) };
      }
    },

    async funding(q, signal) {
      if (!Number.isSafeInteger(q.fromTs) || !Number.isSafeInteger(q.toTs) || q.fromTs >= q.toTs || q.fromTs < 0 || q.toTs - q.fromTs > MAX_PERP_FUNDING_DAYS * 86_400) return { fundings: null, error: PERP_ERRORS.refused };
      try {
        // Kalshi's ends are inclusive; the window's end is not.
        const periods = await client.fundingHistory(q.ticker, { startTs: q.fromTs, endTs: q.toTs - 1 }, opts(signal));
        const fundings = periods
          .filter((p) => p.ticker === q.ticker && p.fundingMs >= q.fromTs * 1000 && p.fundingMs < q.toTs * 1000)
          .map((p) => ({ timeMs: p.fundingMs, rate: p.rate }))
          .sort((a, b) => a.timeMs - b.timeMs);
        return { fundings, error: null };
      } catch (err) {
        return { fundings: null, error: perpError(err) };
      }
    },

    async premium(q, signal) {
      if (!Number.isSafeInteger(q.fromTs) || !Number.isSafeInteger(q.toTs) || q.fromTs >= q.toTs || q.fromTs < 0 || q.toTs - q.fromTs > MAX_PERP_PREMIUM_SEC) return { minutes: null, error: PERP_ERRORS.refused };
      try {
        const points = await client.premiumIndex(q.ticker, { startTs: q.fromTs, endTs: q.toTs }, opts(signal));
        return { minutes: minuteValues(points, q.fromTs, q.toTs), error: null };
      } catch (err) {
        return { minutes: null, error: perpError(err) };
      }
    },

    async book(ticker, signal) {
      try {
        // Every level is read and the best kept here: production serves each side best last, and which end its `depth` keeps is unverified.
        const book = await client.orderbook(ticker, {}, opts(signal));
        const side = (levels: typeof book.bids): [number, number][] => levels.slice(0, MAX_PERP_BOOK_LEVELS).map((l) => [l.price, l.count]);
        return { book: { bids: side(book.bids), asks: side(book.asks) }, error: null };
      } catch (err) {
        return { book: null, error: perpError(err) };
      }
    },

    search(text) {
      const held = listHeld();
      const t = text.trim().toLowerCase();
      if (t === '' || held === null) return [];
      return held.filter((h) => h.ticker.toLowerCase().includes(t) || h.title.toLowerCase().includes(t)).slice(0, MAX_PERP_HITS).map((h) => ({ ...h }));
    },

    async list() {
      const copies = (hits: PerpHit[] | undefined): PerpHit[] => (hits ?? []).map((h) => ({ ...h }));
      const held = listHeld();
      if (held !== null) return copies(held);
      // None held yet: the read under way (`listHeld` started it if it was due); none under way, nothing to wait for.
      const read = reading;
      if (read === undefined) return [];
      await read;
      return copies(list?.hits);
    },

    refreshList,
  };
}
