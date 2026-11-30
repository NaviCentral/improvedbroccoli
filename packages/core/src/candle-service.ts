/**
 * Candle backfill on demand: fetches what's missing for the market being
 * viewed, caches it in `marketdata.db`, and returns the requested stretch.
 *
 * - Windows are in Kalshi's END-stamp domain, inclusive on both sides (checked
 *   live), so a caller asking for bars OPENED in `[fromTs, toTs)` becomes the
 *   end-stamp window `[fromTs + P, toTs + P - 1]`, where P is the period. Candles
 *   are keyed by their end stamp; the open (end minus P) is derived.
 * - Only bars that have finished are requested (end stamp <= now, rounded down to a
 *   boundary), so a bar that's still forming is never marked as fetched.
 * - While the market may still be producing bars, the newest finished bar (one that ended
 *   within the last period) is stored but NOT marked as fetched, so the next load fetches it
 *   again once Kalshi has had time to finalise it (clock skew, late trades).
 * - The range is clamped to the market's life (opened to settled, or to the close for a market
 *   whose trading has ended, since expiry can be weeks later), so a long-settled market costs no
 *   empty requests. A stale catalog record is used if it can't be refreshed (offline).
 * - The event and series are looked up at most once per load.
 * - Each request is at most MAX_BARS_PER_REQUEST periods wide (Kalshi refuses
 *   more than 5,000, measured on the requested range).
 * - Which tier to ask comes from the market's settlement time against the
 *   archive cutoff; a 404 falls back to the other tier. The event and series are
 *   needed only for the live tier (its URL has the series), so an archived market
 *   loads without them.
 * - A stretch that returned no bars (quiet market) still counts as fetched; one with a bar that couldn't be
 *   read (`incomplete`) does not. If the archive cutoff can't be fetched, the live tier is tried first, as for an
 *   unsettled market, and the failure isn't cached.
 */
import { KalshiHttpError, type KalshiEnvironment } from './kalshi/client';
import type { Priority } from './kalshi/rate-limiter';
import { Priority as P } from './kalshi/rate-limiter';
import type { Candle, Candles, HistoricalCutoff, KalshiEvent, Market, Series } from './kalshi/types';
import { PERIODS as CHART_PERIODS, type NativePeriod, type Period as ChartPeriod } from '@improvedbroccoli/protocol';
import { barEnd, barOpen, isDerived, sourcePeriod } from './live/period';
import { derive } from './storage/derive';
import { isSettled, type MarketContext } from './storage/catalog-store';
import { chunk, gaps } from './storage/ranges';
import type { AsyncApi, StoreApi } from './storage/rpc';
import { environmentMismatch, META_ENVIRONMENT } from './storage/environment';

export interface CandleClient {
  /** Checked once against the environment the store's file records, before the first load. */
  readonly environment: KalshiEnvironment;
  market(ticker: string, priority?: Priority): Promise<Market>;
  historicalMarket(ticker: string, priority?: Priority): Promise<Market>;
  event(eventTicker: string, priority?: Priority): Promise<KalshiEvent>;
  series(seriesTicker: string, priority?: Priority): Promise<Series>;
  historicalCutoff(priority?: Priority): Promise<HistoricalCutoff>;
  candles(
    seriesTicker: string,
    ticker: string,
    q: { startTs: number; endTs: number; periodMinutes: 1 | 60 | 1440 },
    priority?: Priority,
  ): Promise<Candles>;
  historicalCandles(
    ticker: string,
    q: { startTs: number; endTs: number; periodMinutes: 1 | 60 | 1440 },
    priority?: Priority,
  ): Promise<Candles>;
}

export type CandleStore = Pick<
  AsyncApi<StoreApi>,
  'getMeta' | 'getMarketContext' | 'upsertMarkets' | 'upsertEvents' | 'upsertSeries' | 'getCoverage' | 'putCandles' | 'getCandles' | 'getDerivedCandles'
>;

/** Kalshi refuses more than 5,000 bars per request; stay clear of the edge. */
export const MAX_BARS_PER_REQUEST = 4800;
/** How long a cached archive cutoff is trusted. */
export const CUTOFF_TTL_SECONDS = 3600;
/** A single load may not ask for more than this many bars, as a guard against a runaway request. */
export const MAX_BARS_PER_LOAD = 200_000;

export type { ChartPeriod };

const floorTo = (t: number, unit: number): number => Math.floor(t / unit) * unit;

export interface CandleRequest {
  ticker: string;
  /** Any chart timeframe: a native one, or one built from native bars (5, 15, 30 minutes; 2, 4, 6, 12 hours). */
  periodMinutes: ChartPeriod;
  /** Bars that OPENED at or after this time, Unix seconds. */
  fromTs: number;
  /** ...and before this time. */
  toTs: number;
}

export interface CandleServiceDeps {
  client: CandleClient;
  store: CandleStore;
  /** Unix seconds. Injectable for tests. */
  now?: () => number;
}

/** When a market's bars can exist, in end-stamp terms. */
interface Life {
  /** No bar ends before this. */
  lo?: number;
  /** No bar ends after this. */
  hi?: number;
}

/** Statuses of a market whose trading has stopped but which hasn't settled yet. */
const TRADING_ENDED_STATUSES = ['closed', 'determined'];
/** Late trades can land a little after the close, so a closed market's range reaches this far past it (at least). */
const CLOSE_SLACK_SECONDS = 3600;

export function lifeOf(market: Market, periodSeconds: number): Life {
  const times = [market.closeTs, market.expirationTs, market.settlementTs].filter((t): t is number => t !== null);
  const latest = times.length > 0 ? Math.max(...times) : null;
  let endedAt: number | null;
  let slack = periodSeconds;
  if (isSettled(market.status)) {
    endedAt = market.settlementTs ?? market.closeTs ?? latest;
  } else if (TRADING_ENDED_STATUSES.includes(market.status)) {
    // Expiry is often weeks after the close; trading stopped at the close.
    endedAt = market.closeTs ?? latest;
    slack = Math.max(periodSeconds, CLOSE_SLACK_SECONDS);
  } else {
    endedAt = latest;
  }
  return {
    lo: market.openTs !== null ? market.openTs + 1 : undefined,
    hi: endedAt !== null ? endedAt + slack : undefined,
  };
}

/**
 * An instance serves one Kalshi environment: its client and its store must be for the same one
 * (production), and a load with a mismatched pair is refused.
 */
export class CandleService {
  private readonly now: () => number;
  private cutoff: { value: HistoricalCutoff; fetchedAt: number } | undefined;
  private readonly locks = new Map<string, Promise<unknown>>();
  /** The environment check, once it has passed or while it runs; a failed check is asked again next time. */
  private environmentChecked: Promise<void> | undefined;

  constructor(private readonly deps: CandleServiceDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Refuses a client of the other environment, which would fill this environment's file with the other's data (KaDesk's decision 16). */
  private checkEnvironment(): Promise<void> {
    this.environmentChecked ??= (async () => {
      const recorded = await this.deps.store.getMeta(META_ENVIRONMENT);
      if (recorded !== this.deps.client.environment) throw environmentMismatch('candle service', this.deps.client.environment, recorded);
    })().catch((err: unknown) => {
      this.environmentChecked = undefined;
      throw err;
    });
    return this.environmentChecked;
  }

  /**
   * Candles for the market and period, oldest first, fetching whatever the cache lacks. `signal` cancels the
   * load: a queued load never starts, and a running one stops before its next request (the one in flight finishes).
   * What was fetched stays cached.
   */
  async load(req: CandleRequest, priority: Priority = P.Interactive, signal?: AbortSignal): Promise<Candle[]> {
    const { ticker, periodMinutes, fromTs, toTs } = req;
    if (!ticker) throw new RangeError('a ticker is required');
    if (!CHART_PERIODS.includes(periodMinutes)) throw new RangeError(`period must be one of ${CHART_PERIODS.join(', ')} minutes`);
    if (!Number.isInteger(fromTs) || !Number.isInteger(toTs) || fromTs >= toTs) {
      throw new RangeError('fromTs must be an integer before toTs');
    }
    await this.checkEnvironment();
    if (isDerived(periodMinutes)) return this.loadDerived({ ...req, periodMinutes }, priority, signal);
    const period = periodMinutes * 60;
    if ((toTs - fromTs) / period > MAX_BARS_PER_LOAD) {
      throw new RangeError(`more than ${MAX_BARS_PER_LOAD} bars requested`);
    }
    signal?.throwIfAborted();
    return this.serialize(`${ticker}|${periodMinutes}`, () => this.loadLocked({ ...req, periodMinutes: periodMinutes as NativePeriod }, priority, signal));
  }

  /**
   * A timeframe built from native bars: the bars it is made of are fetched if missing (and cached, like any load), then the
   * store builds it. The source range starts at the first bucket's open and ends at the last bucket's end, so no bucket is cut.
   */
  private async loadDerived(req: CandleRequest & { periodMinutes: Exclude<ChartPeriod, NativePeriod> }, priority: Priority, signal?: AbortSignal): Promise<Candle[]> {
    const { ticker, periodMinutes, fromTs, toTs } = req;
    const source = sourcePeriod(periodMinutes);
    // The bars that OPENED in [fromTs, toTs): the first is the first bucket that opens at or after fromTs, the last the one holding toTs - 1.
    const containing = barOpen(fromTs, periodMinutes);
    const first = containing === fromTs ? fromTs : barEnd(containing, periodMinutes);
    const sourceTo = barEnd(barOpen(toTs - 1, periodMinutes), periodMinutes);
    if (first >= toTs) return [];
    if ((sourceTo - first) / (source * 60) > MAX_BARS_PER_LOAD) throw new RangeError(`more than ${MAX_BARS_PER_LOAD} bars requested`);
    signal?.throwIfAborted();
    await this.serialize(`${ticker}|${source}`, () => this.ensure({ ticker, periodMinutes: source, fromTs: first, toTs: sourceTo }, priority, signal));
    return this.deps.store.getDerivedCandles(ticker, periodMinutes, fromTs, toTs);
  }

  private async loadLocked(req: CandleRequest & { periodMinutes: NativePeriod }, priority: Priority, signal?: AbortSignal): Promise<Candle[]> {
    const range = await this.ensure(req, priority, signal);
    return range ? this.deps.store.getCandles(req.ticker, req.periodMinutes, range.lo, range.hi) : [];
  }

  /** Makes sure the cache holds the native bars of the request (fetching what is missing), and says which end stamps that covers. */
  private async ensure(req: CandleRequest & { periodMinutes: NativePeriod }, priority: Priority, signal?: AbortSignal): Promise<{ lo: number; hi: number } | null> {
    signal?.throwIfAborted(); // it may have been cancelled while it waited its turn
    const { ticker, periodMinutes, fromTs, toTs } = req;
    const period = periodMinutes * 60;
    // Only bars that have finished. A bar can only end on a boundary (a minute for 1-minute bars, an hour
    // for hourly bars, and for daily bars Eastern midnight, which is also on the hour), so "now" is rounded
    // down to one: asking again a few seconds later then costs nothing extra.
    const nowEdge = floorTo(this.now(), periodMinutes === 1 ? 60 : 3600);
    const edge = Math.min(toTs + period - 1, nowEdge);
    let lo = fromTs + period;
    let hi = edge;

    // Clamp to the market's life, so a settled market costs no empty requests.
    let ctx = await this.deps.store.getMarketContext(ticker);
    if (!ctx || ctx.stale) {
      signal?.throwIfAborted();
      try {
        ctx = await this.refreshMarket(ticker, priority, ctx);
      } catch (err) {
        // A stale record is better than none: candles already cached can still be shown offline.
        if (!ctx) throw err;
      }
    }
    const market = ctx;
    signal?.throwIfAborted();
    const life = lifeOf(market.market, period);
    if (life.lo !== undefined) lo = Math.max(lo, life.lo);
    if (life.hi !== undefined) hi = Math.min(hi, life.hi);
    if (lo > hi) return null;

    const missing = gaps(await this.deps.store.getCoverage(ticker, periodMinutes), { lo, hi });
    if (missing.length > 0) {
      const historical = await this.preferHistorical(market.market, priority);
      // The newest finished bar may still change; only bars that ended more than a period ago are marked as
      // fetched. A market that ended long ago has a range (`hi`) that stops before that, so it is covered in full.
      const coverHi = nowEdge - period;
      // The event and series are looked up at most once per load, however many windows it takes.
      let seriesLookup: Promise<string> | undefined;
      const getSeries = () => (seriesLookup ??= this.seriesTicker(market, priority));
      for (const gap of missing) {
        for (const win of chunk(gap, MAX_BARS_PER_REQUEST * period)) {
          signal?.throwIfAborted();
          const q = { startTs: win.lo, endTs: win.hi, periodMinutes };
          const bars = await this.fetch(getSeries, ticker, q, historical, priority);
          const covered = { lo: win.lo, hi: Math.min(win.hi, coverHi) };
          // A bar the response held but improvedbroccoli couldn't read was skipped: keep the rest, but don't claim the window
          // as fetched, so a later load asks again instead of showing a gap for ever.
          const record = !bars.incomplete && covered.lo <= covered.hi;
          await this.deps.store.putCandles(ticker, periodMinutes, bars, record ? covered : undefined);
        }
      }
    }
    return { lo, hi };
  }

  /**
   * Kalshi's own candle for the bar that is forming now, or null if Kalshi has none yet (nothing has traded
   * this period) or the market is not trading. Not cached: the forming bar changes. Kalshi returns it when the request's end
   * reaches the end of the bar (checked 2026-11-07 for 1-minute and hourly bars). `load` never asks for it.
   */
  async forming(ticker: string, periodMinutes: ChartPeriod, priority: Priority = P.Background, atSec?: number): Promise<Candle | null> {
    await this.checkEnvironment();
    const ctx = await this.deps.store.getMarketContext(ticker);
    if (!ctx || isSettled(ctx.market.status) || TRADING_ENDED_STATUSES.includes(ctx.market.status)) return null;
    const open = barOpen(atSec ?? this.now(), periodMinutes);
    const end = barEnd(open, periodMinutes);
    const series = await this.seriesTicker(ctx, priority);
    if (isDerived(periodMinutes)) {
      // A bar improvedbroccoli builds: the source bars of its bucket, the one still forming included, in one request.
      const source = sourcePeriod(periodMinutes);
      const bars = await this.deps.client.candles(series, ticker, { startTs: open + 1, endTs: end, periodMinutes: source }, priority);
      const inside = bars.filter((c) => c.openTs >= open && c.openTs < end);
      return derive(inside, periodMinutes)[0] ?? null;
    }
    const bars = await this.deps.client.candles(series, ticker, { startTs: open + 1, endTs: end, periodMinutes }, priority);
    return bars.find((c) => c.openTs === open) ?? null;
  }

  /**
   * A bar of a native timeframe has just finished: fetch it and the one before it from Kalshi and store them,
   * and mark the earlier one as fetched, since it ended more than a period ago and Kalshi has finalised it. The newest stays
   * unmarked (the next load fetches it again once it is final), exactly as in `load`. Daily bars are left to `load`: their
   * window is not a whole number of days across a clock change. A market that has settled is not touched.
   */
  async settle(ticker: string, periodMinutes: NativePeriod, openTs: number, priority: Priority = P.Background): Promise<void> {
    if (periodMinutes === 1440) return;
    await this.checkEnvironment();
    const period = periodMinutes * 60;
    await this.serialize(`${ticker}|${periodMinutes}`, async () => {
      const ctx = await this.deps.store.getMarketContext(ticker);
      if (!ctx || isSettled(ctx.market.status)) return;
      const series = await this.seriesTicker(ctx, priority);
      const q = { startTs: openTs - period + 1, endTs: openTs + period, periodMinutes };
      const bars = await this.deps.client.candles(series, ticker, q, priority);
      await this.deps.store.putCandles(ticker, periodMinutes, bars, bars.incomplete ? undefined : { lo: openTs - period + 1, hi: openTs });
    });
  }

  /**
   * The market with its event and series, as the catalog holds it; fetched (live endpoint, then the archive) and
   * stored if the catalog lacks it or flags it stale, which is how an exact ticker for a settled market is found.
   * With `refresh`, fetched regardless, to bring its quote up to date (the incremental sync doesn't). If that
   * fetch fails and the catalog has a record, the record is returned with `refreshed: false`.
   */
  async market(
    ticker: string,
    opts: { refresh?: boolean; priority?: Priority; signal?: AbortSignal } = {},
  ): Promise<{ context: MarketContext; refreshed: boolean }> {
    if (!ticker) throw new RangeError('a ticker is required');
    await this.checkEnvironment();
    const priority = opts.priority ?? P.Interactive;
    opts.signal?.throwIfAborted();
    const cached = await this.deps.store.getMarketContext(ticker);
    if (cached && !cached.stale && !opts.refresh) return { context: cached, refreshed: false };
    opts.signal?.throwIfAborted();
    try {
      return { context: await this.refreshMarket(ticker, priority, cached), refreshed: true };
    } catch (err) {
      if (!cached || opts.signal?.aborted) throw err;
      return { context: cached, refreshed: false };
    }
  }

  /** One window from the preferred tier, then the other if Kalshi doesn't know the market there. */
  private async fetch(
    getSeries: () => Promise<string>,
    ticker: string,
    q: { startTs: number; endTs: number; periodMinutes: NativePeriod },
    historicalFirst: boolean,
    priority: Priority,
  ): Promise<Candles> {
    const live = async () => this.deps.client.candles(await getSeries(), ticker, q, priority);
    const hist = () => this.deps.client.historicalCandles(ticker, q, priority);
    const [first, second] = historicalFirst ? [hist, live] : [live, hist];
    try {
      return await first();
    } catch (err) {
      if (err instanceof KalshiHttpError && err.status === 404) return second();
      throw err;
    }
  }

  private async preferHistorical(market: Market, priority: Priority): Promise<boolean> {
    if (market.settlementTs === null) return false;
    try {
      return market.settlementTs < (await this.archiveCutoff(priority)).marketSettledTs;
    } catch {
      // Without the cutoff, try the live tier first (a 404 there falls back to the archive). Nothing is cached, so the next load asks again.
      return false;
    }
  }

  private async archiveCutoff(priority: Priority): Promise<HistoricalCutoff> {
    const now = this.now();
    if (!this.cutoff || now - this.cutoff.fetchedAt > CUTOFF_TTL_SECONDS) {
      this.cutoff = { value: await this.deps.client.historicalCutoff(priority), fetchedAt: now };
    }
    return this.cutoff.value;
  }

  /**
   * The market, fetched and stored if the catalog doesn't hold it or flags it stale. Settled and archived
   * markets are found too. Its event and series are NOT needed here (see `seriesTicker`).
   */
  private async refreshMarket(ticker: string, priority: Priority, previous?: MarketContext | null): Promise<MarketContext> {
    const { client, store } = this.deps;
    let market: Market;
    try {
      market = await client.market(ticker, priority);
    } catch (err) {
      if (!(err instanceof KalshiHttpError && err.status === 404)) throw err;
      market = await client.historicalMarket(ticker, priority);
    }
    if (market.isCombo) throw new Error('combo markets are not supported');
    // Stamped after the record it replaces, even if the clock has stepped back (an older stamp would be refused).
    await store.upsertMarkets([market], Math.max(this.now(), (previous?.syncedAt ?? 0) + 1));
    const ctx = await store.getMarketContext(ticker);
    if (!ctx) throw new Error('the market could not be stored');
    return ctx;
  }

  /**
   * The series ticker the live candle URL needs, from the market's event: fetched (and stored, with the series
   * best-effort) only if the catalog lacks it. Called only when the live tier is used.
   */
  private async seriesTicker(ctx: MarketContext, priority: Priority): Promise<string> {
    const { client, store } = this.deps;
    if (ctx.event) return ctx.event.seriesTicker;
    const event = await client.event(ctx.market.eventTicker, priority);
    await store.upsertEvents([event], this.now());
    if (!ctx.series) {
      const series = await client.series(event.seriesTicker, priority).catch(() => undefined);
      if (series) await store.upsertSeries([series], this.now());
    }
    return event.seriesTicker;
  }

  /** Runs `fn` after any earlier call with the same key, so two requests for one market and period don't fetch twice. */
  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(key, next);
    void next
      .finally(() => {
        if (this.locks.get(key) === next) this.locks.delete(key);
      })
      .catch(() => undefined);
    return next;
  }
}
