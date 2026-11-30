/**
 * Keeps the local market catalog in step with Kalshi.
 *
 * A FULL sync pages every non-settled, non-combo market that has opened (open,
 * paused and closed) plus series and events. After a COMPLETED full sync, markets
 * it didn't see are flagged stale (unknown), never deleted; a failed run flags
 * nothing. An INCREMENTAL sync asks only for markets updated since the last run.
 * Kalshi rejects `min_updated_ts` together with a `status` filter, so an
 * incremental run also receives recently updated settled markets, which are kept
 * only if the catalog already has them.
 *
 * After every run, an incremental or a held-back one included, the stale markets (all of them, 500 at
 * most per run) are resolved one by one: a market that settled while improvedbroccoli was closed shows up as
 * settled and stops being stale. Kalshi's `min_updated_ts` tracks metadata only, so an incremental run
 * refreshes no prices beyond those of the markets it happens to return; the catalog's prices are as of
 * the last full sync, and a market's quote is refreshed when it's read.
 *
 * Interrupted runs are harmless: every write is an upsert, and the "last sync"
 * markers move only when a run completes.
 */
import { KalshiHttpError, type EventQuery, type KalshiEnvironment, type MarketQuery } from './kalshi/client';
import { safeText } from './kalshi/sanitize';
import { Priority as P, type Priority } from './kalshi/rate-limiter';
import type { KalshiEvent, Market, Series } from './kalshi/types';
import { isSettled, isUnopened } from './storage/catalog-store';
import type { AsyncApi, StoreApi } from './storage/rpc';
import { environmentMismatch, META_ENVIRONMENT } from './storage/environment';

/** The parts of the Kalshi client the sync uses. */
export interface CatalogClient {
  /** Checked against the environment the store's file records, before each run. */
  readonly environment: KalshiEnvironment;
  seriesList(category?: string, priority?: Priority): Promise<Series[]>;
  markets(q?: MarketQuery, priority?: Priority): AsyncGenerator<Market[]>;
  events(q?: EventQuery, priority?: Priority): AsyncGenerator<KalshiEvent[]>;
  event(eventTicker: string, priority?: Priority): Promise<KalshiEvent>;
  series(seriesTicker: string, priority?: Priority): Promise<Series>;
  /** One market by ticker; the live endpoint serves open and recently settled ones, and answers 404 for one settled before the historical cutoff (use `historicalMarket`). */
  market(ticker: string, priority?: Priority): Promise<Market>;
  historicalMarket(ticker: string, priority?: Priority): Promise<Market>;
}

export type CatalogStore = Pick<
  AsyncApi<StoreApi>,
  | 'getMeta' | 'setMeta' | 'upsertSeries' | 'upsertEvents' | 'upsertMarkets' | 'markUnseen'
  | 'missingEventTickers' | 'missingSeriesTickers' | 'existingTickers' | 'staleTickers'
>;

/** When the last full sync completed. Migration 6 (storage/store.ts) deletes this row by its name to force a full resync. */
export const META_FULL_SYNC_AT = 'catalog.full_sync_at';
export const META_REFRESH_AT = 'catalog.refresh_at';
/** How many markets the last full sync whose staleness was APPLIED saw; the yardstick for the next one. */
export const META_FULL_SYNC_SEEN = 'catalog.full_sync_seen';
/** How many markets the last full sync saw that was NOT applied for being far below the yardstick ('' when none). */
export const META_FULL_SYNC_LOW = 'catalog.full_sync_low';
/** A full sync that saw less than this share of the previous one is not believed on its own (see `acceptSeen`). */
export const SEEN_MIN_SHARE = 0.8;
/** Consecutive transient failures (network, timeout, 429, 5xx) of the single fetches after which a run gives up, so the caller's backoff takes over. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** After a full sync is held back (see `acceptSeen`), the confirming full sync is due this long afterwards, not in a week. */
export const GUARDED_RECHECK_SECONDS = 6 * 3600;
/** A full resync is due when the last one is older than this. */
export const FULL_SYNC_MAX_AGE_SECONDS = 7 * 24 * 3600;
/** Incremental runs reach back this far before the last run, to cover clock skew and in-flight updates. */
export const INCREMENTAL_OVERLAP_SECONDS = 120;
/** Market statuses to query for a full sync, in Kalshi's filter words. Unopened is left out. */
export const FULL_SYNC_STATUSES = ['open', 'paused', 'closed'] as const;
/** Event statuses to page for a full sync. Events of unopened and settled markets aren't needed. */
export const FULL_SYNC_EVENT_STATUSES = ['open', 'closed'] as const;
/** Fetching a missing event or series costs a request each, so one run caps how many it fills. */
const MAX_FILL_EVENTS = 3000;
const MAX_FILL_SERIES = 500;
/** Stale markets re-checked one by one per run; any left over wait for the next run. */
const MAX_RESOLVE_STALE = 500;
/** At most this many known-unfetchable tickers are passed along as exclusions. */
const MAX_EXCLUDED = 5000;
const WRITE_BATCH = 500;
/** The filling phase reports progress after this many single reads, so a run of thousands of them is not silent (docs/desktop.md, the catalog bullet). */
const FILL_PROGRESS_EVERY = 100;

export type SyncKind = 'full' | 'incremental';

export interface SyncResult {
  kind: SyncKind;
  /** Markets written. */
  markets: number;
  events: number;
  series: number;
  /** Markets flagged stale by a full sync. */
  stale: number;
  /** Stale markets re-checked and brought up to date in this run. */
  resolved: number;
  /** A full sync saw far fewer markets than the one before, so it flagged nothing stale (an outage looks like this). */
  guarded: boolean;
  seconds: number;
}

export interface SyncProgress {
  kind: SyncKind;
  phase: 'series' | 'events' | 'markets' | 'filling';
  markets: number;
  events: number;
  series: number;
  /**
   * The single reads started so far in the filling phase (events, series and stale markets), found or not, so a long fill visibly moves.
   * The count is bumped as a read starts, so it is one ahead of the reads finished. A stale market's read may be two requests
   * (the live market, then the archive) and is counted once per ticker.
   */
  reads: number;
}

export interface CatalogSyncDeps {
  client: CatalogClient;
  store: CatalogStore;
  /** Unix seconds. Injectable for tests. */
  now?: () => number;
  onProgress?: (p: SyncProgress) => void;
  onWarning?: (message: string) => void;
}

export interface SyncOptions {
  /** Force a kind; otherwise a full sync runs when none has completed or the last is over 7 days old. */
  kind?: SyncKind;
  signal?: AbortSignal;
}

/**
 * An instance serves one Kalshi environment: its client and its store must be for the same one
 * (production), and a run with a mismatched pair is refused.
 */
export class CatalogSync {
  private running: Promise<SyncResult> | undefined;
  private readonly now: () => number;
  /** Events and series Kalshi said it doesn't have (404), so they aren't asked for again this session. */
  private readonly unfetchableEvents = new Set<string>();
  private readonly unfetchableSeries = new Set<string>();
  /** Stale markets that both the live endpoint and the archive said they don't have, likewise. */
  private readonly unresolvableMarkets = new Set<string>();
  /** Failures in a row (404s don't count) among the single fetches of the current run. */
  private failures = 0;

  constructor(private readonly deps: CatalogSyncDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Runs one sync. A call while one is already running returns that run's promise. */
  run(opts: SyncOptions = {}): Promise<SyncResult> {
    if (!this.running) {
      this.running = this.execute(opts).finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  /** Which kind the next un-forced run would be. */
  async nextKind(): Promise<SyncKind> {
    const last = await this.lastFullSync();
    return last === null || this.now() - last > FULL_SYNC_MAX_AGE_SECONDS ? 'full' : 'incremental';
  }

  private async lastFullSync(): Promise<number | null> {
    const text = await this.deps.store.getMeta(META_FULL_SYNC_AT);
    const n = text === null ? NaN : Number(text);
    return Number.isInteger(n) ? n : null;
  }

  private async execute(opts: SyncOptions): Promise<SyncResult> {
    // A client of the other environment would fill this environment's file with the other's data (KaDesk's decision 16).
    const environment = await this.deps.store.getMeta(META_ENVIRONMENT);
    if (environment !== this.deps.client.environment) throw environmentMismatch('catalog sync', this.deps.client.environment, environment);
    const kind = opts.kind ?? (await this.nextKind());
    // Never earlier than the previous run's start, so a clock that stepped back can't make every write look old
    // (an upsert never replaces a newer record with an older one).
    const lastStart = Number((await this.deps.store.getMeta(META_REFRESH_AT)) ?? '');
    const startedAt = Math.max(this.now(), Number.isInteger(lastStart) ? lastStart + 1 : 0);
    const t0 = Date.now();
    const counts = { markets: 0, events: 0, series: 0 };
    let reads = 0;
    const progress = (phase: SyncProgress['phase']) => this.deps.onProgress?.({ kind, phase, ...counts, reads });
    // One single read of the filling phase is about to start: every FILL_PROGRESS_EVERY of them, say so.
    const read = () => {
      reads += 1;
      if (reads % FILL_PROGRESS_EVERY === 0) progress('filling');
    };
    const check = () => {
      if (opts.signal?.aborted) throw new Error('catalog sync aborted');
    };
    const { client, store } = this.deps;

    let stale = 0;
    let guarded = false;
    this.failures = 0;
    if (kind === 'full') {
      progress('series');
      const series = await client.seriesList(undefined, P.Background);
      check();
      for (let i = 0; i < series.length; i += WRITE_BATCH) {
        counts.series += await store.upsertSeries(series.slice(i, i + WRITE_BATCH), startedAt);
      }

      progress('events');
      for (const status of FULL_SYNC_EVENT_STATUSES) {
        for await (const page of client.events({ status }, P.Background)) {
          check();
          counts.events += await store.upsertEvents(page, startedAt);
          progress('events');
        }
      }

      progress('markets');
      for (const status of FULL_SYNC_STATUSES) {
        for await (const page of client.markets({ status }, P.Background)) {
          check();
          const keep = page.filter((m) => !isSettled(m.status) && !isUnopened(m.status));
          counts.markets += await store.upsertMarkets(keep, startedAt);
          progress('markets');
        }
      }
    } else {
      progress('markets');
      const sinceText = await store.getMeta(META_REFRESH_AT);
      const since = sinceText === null ? NaN : Number(sinceText);
      if (!Number.isInteger(since)) throw new Error('an incremental sync needs a completed earlier sync');
      for await (const page of client.markets(
        { minUpdatedTs: Math.max(0, since - INCREMENTAL_OVERLAP_SECONDS) },
        P.Background,
      )) {
        check();
        // Keep a market that is open, paused or closed. A settled or not-yet-open one is kept only if we already hold it.
        const doubtful = page.filter((m) => isSettled(m.status) || isUnopened(m.status)).map((m) => m.ticker);
        const known = new Set(doubtful.length > 0 ? await store.existingTickers(doubtful) : []);
        const keep = page.filter((m) => !(isSettled(m.status) || isUnopened(m.status)) || known.has(m.ticker));
        counts.markets += await store.upsertMarkets(keep, startedAt);
        progress('markets');
      }
    }

    // Events and series that markets refer to but we don't hold yet. A Kalshi failure is a warning;
    // a storage failure is not, and ends the run.
    progress('filling');
    const exclude = (set: Set<string>) => [...set].slice(0, MAX_EXCLUDED);
    for (const ticker of await store.missingEventTickers(MAX_FILL_EVENTS, exclude(this.unfetchableEvents))) {
      check();
      read();
      const event = await this.fetchOrWarn(() => client.event(ticker, P.Background), `event ${ticker}`, ticker, this.unfetchableEvents);
      if (event) counts.events += await store.upsertEvents([event], startedAt);
    }
    for (const ticker of await store.missingSeriesTickers(MAX_FILL_SERIES, exclude(this.unfetchableSeries))) {
      check();
      read();
      const series = await this.fetchOrWarn(() => client.series(ticker, P.Background), `series ${ticker}`, ticker, this.unfetchableSeries);
      if (series) counts.series += await store.upsertSeries([series], startedAt);
    }

    // Only a run that got this far counts as complete.
    if (kind === 'full') {
      if (await this.acceptSeen(counts.markets)) stale = await store.markUnseen(startedAt);
      else guarded = true;
      // A held-back run still counts as a full sync, but is recorded as old enough that the confirming one is due soon.
      const recorded = guarded ? startedAt - (FULL_SYNC_MAX_AGE_SECONDS - GUARDED_RECHECK_SECONDS) : startedAt;
      await store.setMeta(META_FULL_SYNC_AT, String(recorded));
    }
    await store.setMeta(META_REFRESH_AT, String(startedAt));

    // Bring stale markets up to date one by one (a few hundred at most per run).
    progress('filling');
    const resolved = await this.resolveStale(check, read, startedAt);
    return { kind, ...counts, stale, resolved, guarded, seconds: Math.round((Date.now() - t0) / 100) / 10 };
  }

  /**
   * Decides whether a completed full sync that saw `seen` markets may flag the ones it didn't see as stale.
   * An empty or truncated answer from Kalshi (an outage, a changed filter) would otherwise hide the whole catalog,
   * so a result below 80% of the last applied one is held back with a warning. If the NEXT full sync agrees with it
   * (within 80% of the held-back count), the market really did shrink and it is applied.
   */
  private async acceptSeen(seen: number): Promise<boolean> {
    const { store } = this.deps;
    const count = async (key: string): Promise<number | null> => {
      const n = Number((await store.getMeta(key)) ?? '');
      return Number.isInteger(n) && n > 0 ? n : null;
    };
    const previous = await count(META_FULL_SYNC_SEEN);
    const low = await count(META_FULL_SYNC_LOW);
    const agreesWithLow = low !== null && seen >= low * SEEN_MIN_SHARE && seen <= low / SEEN_MIN_SHARE;
    const believable = previous === null || seen >= previous * SEEN_MIN_SHARE || agreesWithLow;
    if (believable) {
      await store.setMeta(META_FULL_SYNC_SEEN, String(seen));
      await store.setMeta(META_FULL_SYNC_LOW, '');
      return true;
    }
    await store.setMeta(META_FULL_SYNC_LOW, String(seen));
    this.deps.onWarning?.(`a full sync saw ${seen} markets, far below the previous ${previous}: no market was flagged stale`);
    return false;
  }

  /**
   * A failure that will not go away by asking again: Kalshi answered with a client error (404, 400, 403...) or the
   * answer couldn't be read. Such a ticker is remembered and skipped; it says nothing about the network.
   */
  private permanent(err: unknown): boolean {
    if (err instanceof KalshiHttpError) return err.status < 500 && err.status !== 429;
    return !isNetworkFailure(err);
  }

  /** Counts a failed (or successful) single fetch; too many transient failures in a row end the run instead of spending hours on a dead network. */
  private note(err?: unknown): void {
    if (err === undefined || this.permanent(err)) {
      this.failures = 0; // Kalshi answered
      return;
    }
    this.failures += 1;
    if (this.failures >= MAX_CONSECUTIVE_FAILURES) throw err instanceof Error ? err : new Error(String(err));
  }

  /** Runs a Kalshi fetch; on failure warns, and remembers a 404 so it isn't asked for again this session. */
  private async fetchOrWarn<T>(fetch: () => Promise<T>, what: string, ticker: string, unfetchable: Set<string>): Promise<T | undefined> {
    try {
      const got = await fetch();
      this.note();
      return got;
    } catch (err) {
      if (this.permanent(err)) unfetchable.add(ticker);
      this.deps.onWarning?.(`${safeText(what, 100)} could not be fetched: ${errorText(err)}`);
      this.note(err);
      return undefined;
    }
  }

  /**
   * A market that settled while improvedbroccoli was closed, or that left the lists for any other reason, was flagged
   * stale. Ask Kalshi about each (the live endpoint first, which has the open and recently settled ones, then the archive for the older settled ones) and write
   * what it says, which clears the flag. A market neither endpoint knows stays stale.
   */
  private async resolveStale(check: () => void, read: () => void, stamp: number): Promise<number> {
    const { client, store } = this.deps;
    let resolved = 0;
    const skip = [...this.unresolvableMarkets].slice(0, MAX_EXCLUDED);
    for (const ticker of await store.staleTickers(MAX_RESOLVE_STALE, skip)) {
      check();
      // Both endpoints must say 404 for a market to be written off for this session; any other failure is retried.
      let notFound = 0;
      read();
      const lookup = async (get: () => Promise<Market>, what: string): Promise<Market | undefined> => {
        try {
          const got = await get();
          this.note();
          return got;
        } catch (err) {
          if (this.permanent(err)) notFound += 1;
          this.deps.onWarning?.(`${what} ${safeText(ticker, 60)} could not be fetched: ${errorText(err)}`);
          this.note(err);
          return undefined;
        }
      };
      let market = await lookup(() => client.market(ticker, P.Background), 'stale market');
      market ??= await lookup(() => client.historicalMarket(ticker, P.Background), 'archived market');
      if (!market && notFound === 2) this.unresolvableMarkets.add(ticker);
      if (!market || market.isCombo) continue;
      // Stamped with the run's start (never earlier than the last run's), so a clock that stepped back can't make the
      // write look old and be refused, which would leave the market stale while counting it as resolved.
      await store.upsertMarkets([market], stamp);
      resolved += 1;
    }
    return resolved;
  }
}

/** A failure of the connection itself (no answer, a timeout), as opposed to an answer that was unusable. */
function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network|timed out/i.test(err.message);
}

/** A short, single-line description of an error. It can quote a little of an error body, so it is sanitised. */
function errorText(err: unknown): string {
  return err instanceof Error ? safeText(err.message, 120) : 'unknown error';
}
