/**
 * The pricing's reads from Kalshi.
 *
 * The only module that fetches for the pricing. Each read returns what Kalshi sent and its `readAt`: the core's clock
 * (injected, Unix seconds) when the reply arrived. A read made of several replies (every page of a list, or the past results'
 * two requests) is dated by its first reply, the earlier and so the more cautious time. The pure core decides what a read
 * means. A read that fails comes back as a typed failure (for the past results, per request), never thrown and never as an
 * empty list, so the core can tell "failed" from "empty".
 */
import { KalshiHttpError, type MarketQuery } from '../kalshi/client';
import { Priority } from '../kalshi/rate-limiter';
import type { CountedList, EventFeeChange, EventWithMarkets, Market, Series, SeriesFeeChange } from '../kalshi/types';
import { isEmpty, PAST_RESULTS_EVENTS } from './coverage';
import type { Read } from './types';

/** The client methods the event reads use (`KalshiPublicClient` has them), so tests can pass a fake. */
export interface EventReadClient {
  eventWithMarkets(eventTicker: string, priority?: Priority): Promise<EventWithMarkets>;
  series(seriesTicker: string, priority?: Priority): Promise<Series>;
  seriesFeeChanges(q: { seriesTicker?: string; showHistorical?: boolean }, priority?: Priority): Promise<CountedList<SeriesFeeChange>>;
  eventFeeChanges(q: { eventTicker?: string }, priority?: Priority): AsyncIterable<CountedList<EventFeeChange>>;
}

/** The client methods every read uses: the event reads' and the past results' settled markets. */
export interface PricingClient extends EventReadClient {
  markets(q: MarketQuery, priority?: Priority): AsyncIterable<CountedList<Market>>;
  historicalMarkets(q: MarketQuery, priority?: Priority): AsyncIterable<CountedList<Market>>;
}

/** A read's client and clocks; the event reads take any client with their methods (`EventReadClient`), the past results the full one. */
export interface ReadDeps<C extends EventReadClient = PricingClient> {
  client: C;
  /** The core's clock, Unix seconds. */
  now: () => number;
  /**
   * A millisecond clock, for each read's request time (`requestedAtMs`). It must be the hub's clock (`Date.now`, the default),
   * since `LiveHub.noteFreshRead` compares the request time with when it received each live value.
   */
  nowMs?: () => number;
}

/** A read that failed. It carries no message, so nothing Kalshi sent reaches the core's diagnostics as text. */
export interface ReadFailed {
  kind: 'failed';
  /**
   * Kalshi's HTTP status when it answered with an error, after the client's retries (404 for an unknown ticker); null when
   * there was no usable answer: a network failure, a timeout, or a reply that couldn't be read.
   */
  status: number | null;
  /** The core's clock when the read failed. */
  failedAt: number;
}

/**
 * What a read returns: what Kalshi sent and when, or a typed failure. A read carries `requestedAtMs`: the millisecond clock
 * just before its first request, which `LiveHub.noteFreshRead` needs (the reply may be up to 5 s older than the request,
 * so the request's time is what a live value is compared with, not the reply's).
 */
export type Fetched<T> = ({ kind: 'read'; requestedAtMs: number } & Read<T>) | ReadFailed;

// ---- The fresh read when an event view opens ----------------------------------------------------

/**
 * `GET /events/{ticker}` with its markets: the coverage proof's only source for the market list, `skipped` and each market's
 * `isProvisional`. The markets' `readAt` is this read's.
 */
export function readEvent(deps: ReadDeps<EventReadClient>, eventTicker: string, priority = Priority.Interactive): Promise<Fetched<EventWithMarkets>> {
  return fetched(deps, () => deps.client.eventWithMarkets(eventTicker, priority));
}

/** `GET /series/{ticker}`. */
export function readSeries(deps: ReadDeps<EventReadClient>, seriesTicker: string, priority = Priority.Interactive): Promise<Fetched<Series>> {
  return fetched(deps, () => deps.client.series(seriesTicker, priority));
}

/**
 * `GET /series/fee_changes?series_ticker=…&show_historical=true`: the series' past and upcoming fee changes (verified,
 * docs.kalshi.com, 2026-11-11), so a change that took effect between the row's read and this one isn't lost. `skipped` counts
 * the changes that couldn't be read, which make the fee unknown.
 */
export function readSeriesFeeChanges(
  deps: ReadDeps<EventReadClient>,
  seriesTicker: string,
  priority = Priority.Interactive,
): Promise<Fetched<CountedList<SeriesFeeChange>>> {
  return fetched(deps, () => deps.client.seriesFeeChanges({ seriesTicker, showHistorical: true }, priority));
}

/**
 * Every page of `GET /events/fee_changes?event_ticker=…`, with the changes skipped on all of them added up. A page that fails
 * fails the whole read: a partial list must not look whole.
 *
 * This is also the re-read after a live `event_fee_update`: the core reads that message as in force at once
 * only as an inference, so on one the event view reads the event's changes again, and a change scheduled after `now`
 * applies from its own time.
 */
export function readEventFeeChanges(
  deps: ReadDeps<EventReadClient>,
  eventTicker: string,
  priority = Priority.Interactive,
): Promise<Fetched<CountedList<EventFeeChange>>> {
  return fetched(deps, async (arrived) => {
    const changes: EventFeeChange[] = [];
    let skipped = 0;
    for await (const page of deps.client.eventFeeChanges({ eventTicker }, priority)) {
      arrived();
      changes.push(...page);
      skipped += page.skipped;
    }
    return Object.assign(changes, { skipped });
  });
}

// ---- The reads that open an event view, in order --------------------------------------------------------

/**
 * What an event view's opening reads returned. A read that wasn't made is null: the series ticker comes from the event, so a
 * failed event read makes none of the others.
 */
export interface EventViewReads {
  event: Fetched<EventWithMarkets>;
  series: Fetched<Series> | null;
  seriesFeeChanges: Fetched<CountedList<SeriesFeeChange>> | null;
  eventFeeChanges: Fetched<CountedList<EventFeeChange>> | null;
}

/**
 * The event, its series, then the two fee-change lists, one after the other and never in parallel. Each row's
 * fee changes apply from the row's own `readAt`, and a list read before its row could miss a change
 * made between the two; read in this order, each list's `readAt` is at or after both rows' (the clock never runs back), so
 * nothing in between is missed.
 *
 * `event.requestedAtMs` is what the event view hands `LiveHub.noteFreshRead` (with `readableFields` of each market). The fee-change
 * lists are still read when the series read failed, since they need only the series ticker; the fee is then unknown, because
 * `resolveFee` needs the series row.
 *
 * **Stopping:** with a `signal`, the read stops between its requests once it is aborted: no further request is made,
 * and the parts not made are null, as after a failed event read. A request already out is not cancelled; the caller ignores what
 * comes back. Aborted before the first request, the event part is a failure (`status: null`).
 */
export async function readEventView(
  deps: ReadDeps<EventReadClient>,
  eventTicker: string,
  priority = Priority.Interactive,
  signal?: AbortSignal,
): Promise<EventViewReads> {
  const stopped = (): boolean => signal?.aborted === true;
  if (stopped()) return { event: { kind: 'failed', status: null, failedAt: deps.now() }, series: null, seriesFeeChanges: null, eventFeeChanges: null };
  const event = await readEvent(deps, eventTicker, priority);
  if (event.kind === 'failed') return { event, series: null, seriesFeeChanges: null, eventFeeChanges: null };
  if (stopped()) return { event, series: null, seriesFeeChanges: null, eventFeeChanges: null };
  const seriesTicker = event.value.event.seriesTicker;
  const series = await readSeries(deps, seriesTicker, priority);
  if (stopped()) return { event, series, seriesFeeChanges: null, eventFeeChanges: null };
  const seriesFeeChanges = await readSeriesFeeChanges(deps, seriesTicker, priority);
  if (stopped()) return { event, series, seriesFeeChanges, eventFeeChanges: null };
  const eventFeeChanges = await readEventFeeChanges(deps, eventTicker, priority);
  return { event, series, seriesFeeChanges, eventFeeChanges };
}

// ---- The past results ------------------------------------------------------------

/** How many of a series' newest settled markets each request asks for: one page. */
export const PAST_RESULTS_LIMIT = 200;
/**
 * The most pages each tier reads. A crypto range event has 188 to 300 markets, so 10 of its events take 10 to 15 pages
 * (KXBTC 9 and KXETH 14 on 2026-11-26); a series of a few markets an event stops at its first, as before.
 */
export const PAST_RESULTS_PAGES = 20;
// `PAST_RESULTS_EVENTS` (fewer distinct events than this in the live tier makes the historical request) lives in
// coverage.ts, which imports nothing from here at run time; the request and the check use the one number.

/** What the past-results check needs of one settled market, as Kalshi sent it. */
export interface SettledMarket {
  ticker: string;
  eventTicker: string;
  /** Null when Kalshi sent it empty: a voided market, or one settled at the "last fair price". */
  result: string | null;
  /** `expiration_value` as Kalshi's text, unparsed; null when it is empty. */
  expirationValue: string | null;
}

/**
 * One past-results request: the markets it returned, as read (not de-duplicated: the core does that, by ticker),
 * or that it failed. `skipped` counts the market records it couldn't read at all and left out (combos aren't counted).
 */
export type PastTier =
  | { kind: 'read'; markets: SettledMarket[]; skipped: number }
  | { kind: 'failed'; status: number | null };

/** The series' past results. A failed tier fails the check. */
export interface PastResults {
  /** The series these results were read for: the proof checks it against the event's series, so another series' results can't stand in. */
  seriesTicker: string;
  /** `GET /markets?series_ticker=…&status=settled&limit=200`, paged (`enoughPages`). */
  live: PastTier;
  /** `GET /historical/markets?series_ticker=…&limit=200`, paged, made only when the live tier read fewer than 10 distinct events. */
  historical: PastTier | { kind: 'not-made' };
}

/**
 * The series' past results: its newest settled markets, `GET /markets?series_ticker=…&status=settled`, 200 a page, until they
 * hold 10 distinct events (`enoughPages`), and, when the live tier runs out first, `GET /historical/markets?series_ticker=…` the
 * same way, until the two tiers hold 10. A failed page fails its tier, and a failed live tier isn't followed by the historical
 * one. Never fails as a whole: each tier says whether it was read, and `readAt` is the first reply's time (or the failure's).
 *
 * Events are counted for the second request as the check counts them: only markets with a settled value (a non-empty
 * `result` and `expiration_value`) count their event, so a tenth event whose markets have none still makes the request.
 */
export async function readPastResults(deps: ReadDeps, seriesTicker: string, priority = Priority.Interactive): Promise<Read<PastResults>> {
  const live = await fetched(deps, (arrived) => enoughPages(deps.client.markets({ seriesTicker, status: 'settled', limit: PAST_RESULTS_LIMIT }, priority), arrived));
  if (live.kind === 'failed') return { value: { seriesTicker, live: tierOf(live), historical: { kind: 'not-made' } }, readAt: live.failedAt };
  const liveTier = tierOf(live);
  if (eventsWithAValue(live.value.markets) >= PAST_RESULTS_EVENTS) return { value: { seriesTicker, live: liveTier, historical: { kind: 'not-made' } }, readAt: live.readAt };
  // `GET /historical/markets` documents its filters as mutually exclusive, so only the series is asked for (the client leaves
  // its combo filter off when a series is given, since Kalshi refuses the pair; checked 2026-11-12).
  const older = await fetched(deps, (arrived) => enoughPages(deps.client.historicalMarkets({ seriesTicker, limit: PAST_RESULTS_LIMIT }, priority), arrived, live.value.markets));
  return { value: { seriesTicker, live: liveTier, historical: tierOf(older) }, readAt: live.readAt };
}

/** Whether a request of the past results failed: the next ask reads them again. */
export const pastFailed = (p: PastResults): boolean => p.live.kind === 'failed' || p.historical.kind === 'failed';

/** A series' entry in `PastResultsCache`: the read in flight, if any, and the last result, a failed one included. */
interface PastEntry {
  inFlight: Promise<PastResults | null> | null;
  result: PastResults | null;
}

/**
 * Each series' past results, read once a run and shared by every reader: the event views and the track record's snapshots (each
 * kept its own until 2026-11-27, so a series was read twice, KXETH's 14 pages each time). The last result is held, a failed one
 * included, until a read replaces it. An ask finds the held result when it was read, joins the read in flight, or, when none is held
 * or the last one failed, makes a new read at background priority. `arrived` is told of each read that settles.
 */
export class PastResultsCache {
  private readonly entries = new Map<string, PastEntry>();

  constructor(private readonly o: { reads: () => ReadDeps | undefined; arrived?: (seriesTicker: string) => void }) {}

  /** The series' last result, a failed one included; null before any has come. */
  held(seriesTicker: string): PastResults | null {
    return this.entries.get(seriesTicker)?.result ?? null;
  }

  /** The series' past results, as above, and whether the ask joined a read already in flight; null with no client yet, or on a fault. */
  read(seriesTicker: string): { joined: boolean; result: Promise<PastResults | null> } {
    const held = this.entries.get(seriesTicker);
    if (held?.inFlight) return { joined: true, result: held.inFlight };
    if (held && held.result !== null && !pastFailed(held.result)) return { joined: false, result: Promise.resolve(held.result) };
    const deps = this.o.reads();
    if (deps === undefined) return { joined: false, result: Promise.resolve(null) }; // the next ask tries again
    const entry: PastEntry = { inFlight: null, result: held?.result ?? null };
    this.entries.set(seriesTicker, entry);
    const inFlight = readPastResults(deps, seriesTicker, Priority.Background).then(
      (r) => {
        entry.inFlight = null;
        entry.result = r.value;
        try {
          this.o.arrived?.(seriesTicker);
        } catch {
          // a reader's failure must not fail another's read
        }
        return r.value;
      },
      () => {
        entry.inFlight = null; // reads.ts types its failures, so this is a programming error; the next ask tries again
        return null;
      },
    );
    entry.inFlight = inFlight;
    return { joined: false, result: inFlight };
  }
}

/** A tier's markets, as read, and the records its pages left out. */
interface TierRead {
  markets: SettledMarket[];
  skipped: number;
}

function tierOf(r: Fetched<TierRead>): PastTier {
  if (r.kind === 'failed') return { kind: 'failed', status: r.status };
  return { kind: 'read', markets: r.value.markets, skipped: r.value.skipped };
}

/**
 * A tier's pages, until its markets and those `held` already (the live tier's, for the historical one) hold 10 events with a
 * value, the list ends, or `PAST_RESULTS_PAGES` pages are read; leaving the loop ends the client's paging. A list with no page at
 * all is a failed read, and so is a page that fails, whatever came before it.
 */
async function enoughPages(pages: AsyncIterable<CountedList<Market>>, arrived: () => void, held: readonly SettledMarket[] = []): Promise<TierRead> {
  const read: TierRead = { markets: [], skipped: 0 };
  let count = 0;
  for await (const page of pages) {
    arrived();
    read.markets.push(...page.map(settledOf));
    read.skipped += page.skipped;
    count += 1;
    if (count >= PAST_RESULTS_PAGES || eventsWithAValue([...held, ...read.markets]) >= PAST_RESULTS_EVENTS) break;
  }
  if (count === 0) throw new Error('the list returned no page'); // the client yields a page or fails; a reply with none is a failed read
  return read;
}

function settledOf(m: Market): SettledMarket {
  return { ticker: m.ticker, eventTicker: m.eventTicker, result: m.result, expirationValue: m.expirationValue };
}

/** How many events have a settled value: a market's value is missing when null or '' (the parser makes '' null; the test is coverage.ts's, so the request and the check count alike). */
function eventsWithAValue(markets: readonly SettledMarket[]): number {
  return new Set(markets.filter((m) => !isEmpty(m.result) && !isEmpty(m.expirationValue)).map((m) => m.eventTicker)).size;
}

// ---- Shared ------------------------------------------------------------------------------------------------------------

/**
 * Runs a read and dates it: `readAt` is the clock when `arrived` was first called (by a read of several replies, at its
 * first), or when the read finished; `requestedAtMs` is the millisecond clock just before the first request. Any error becomes
 * a typed failure.
 */
async function fetched<T>(deps: ReadDeps<EventReadClient>, read: (arrived: () => void) => Promise<T>): Promise<Fetched<T>> {
  const now = deps.now;
  const requestedAtMs = (deps.nowMs ?? Date.now)();
  let first: number | undefined;
  const arrived = () => {
    if (first === undefined) first = now();
  };
  try {
    const value = await read(arrived);
    return { kind: 'read', value, readAt: first ?? now(), requestedAtMs };
  } catch (err) {
    return { kind: 'failed', status: statusOf(err), failedAt: now() };
  }
}

/** Kalshi's error status; null for no answer or an unreadable reply (the client reports a 200 that isn't JSON as status 200). */
function statusOf(err: unknown): number | null {
  return err instanceof KalshiHttpError && err.status !== 200 ? err.status : null;
}
