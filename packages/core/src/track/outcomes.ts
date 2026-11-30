/**
 * The settled outcomes of a series' events, for the track record: each market's result and the value the event
 * settled at, read from Kalshi when the Track record panel is asked for, never stored. Kalshi keeps settled markets with no stated
 * limit, so an outcome can always be fetched later; the prices at each horizon can't, which is why the snapshots are kept.
 *
 * It reads the series' markets that settled since the earliest time asked about from the live tier, and then asks the historical tier
 * for the markets asked about that the live tier didn't return (the same two tiers the past-results check uses), and keeps the events
 * asked for. A read that fails fails the whole call: an event whose markets sit in the tier that couldn't be read would otherwise look
 * unsettled, and the panel would score it as if it never settled.
 *
 * It never relies on the order of Kalshi's lists. They run newest created first, not newest closed first (checked 2026-11-12: for
 * sports game series the close order steps back up about one page in four, and a daily index's live list returns to earlier events),
 * so a page's oldest close says nothing about what follows it. The live tier is read to the end of its cursor instead, filtered by
 * settlement time on Kalshi's side, and the historical tier, which takes no time filter, is asked for markets by ticker.
 */
import type { TrackOutcome } from '@improvedbroccoli/protocol';
import { toPlainDecimal } from '../kalshi/decimal';
import { Priority } from '../kalshi/rate-limiter';
import type { Market } from '../kalshi/types';
import type { PricingClient } from '../pricing/reads';

/** The client methods this read uses (`KalshiPublicClient` has them), so tests can pass a fake. */
export type OutcomesClient = Pick<PricingClient, 'markets' | 'historicalMarkets'>;

/**
 * An event the read is asked about. `notBeforeTs` is the earliest time (Unix seconds) any of its markets can have closed, which says
 * how far back in time the live tier has to be read (a market settles at or after it closes, so none settled before it). It is not the
 * close the snapshots recorded: a market with an early-close condition can close before that, so the caller gives a time it knows the
 * close can't have gone before. `tickers` are the event's market tickers the caller knows of; the historical tier is asked for
 * markets by ticker, so an event with none can only be found in the live tier.
 */
export interface WantedEvent {
  eventTicker: string;
  notBeforeTs: number;
  tickers: readonly string[];
}

/** What `readOutcomes` gives back. */
export interface OutcomesResult {
  outcomes: TrackOutcome[];
  /**
   * True when a tier's request cap was reached while a market asked about had still not been found, so it may be in the part not
   * read. The outcomes are still right as far as they go; the panel can say some may be missing.
   */
  partial: boolean;
}

/** Kalshi's largest page. */
const PAGE_LIMIT = 1000;
/** Kalshi accepts up to 200 market tickers in one request on both tiers (400 were refused with HTTP 414, the address too long). */
export const TICKERS_PER_REQUEST = 200;
/**
 * The most characters the comma-joined tickers of one request may take. 200 tickers of about 20 characters (the weather ones checked)
 * made an address of about 4.5 KB that Kalshi took, so 4,000 stays under that; longer tickers (sports ones, say) could reach Kalshi's
 * limit with fewer than 200, which the count alone would not catch. A single ticker longer than this still goes alone.
 */
export const MAX_TICKERS_CHARS = 4000;

/** Splits the tickers into requests, in order: each has at most `TICKERS_PER_REQUEST` tickers and, joined with commas, at most `MAX_TICKERS_CHARS` characters. */
function batchTickers(tickers: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let chars = 0; // the length of the current batch joined with commas
  for (const t of tickers) {
    const joined = chars + (current.length > 0 ? 1 : 0) + t.length;
    if (current.length > 0 && (current.length >= TICKERS_PER_REQUEST || joined > MAX_TICKERS_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    chars += (current.length > 0 ? 1 : 0) + t.length;
    current.push(t);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
/**
 * The most requests made to each tier, a safety stop on the time and the share of the rate limit one panel can take. The live tier's
 * 50 pages of 1,000 are far more than a followed series' settlements since its oldest snapshot; the historical tier's 50 requests of
 * 200 tickers cover 10,000 markets.
 */
export const MAX_OUTCOME_PAGES = 50;

function resultOf(text: string | null): 'yes' | 'no' | null {
  return text === 'yes' || text === 'no' ? text : null;
}

/**
 * One `TrackOutcome` per requested event that has any settled market, in the order the events were asked for. A market's result is
 * `yes` or `no`; anything else (empty for a voided market, `scalar`) is null. The event's `settledValue` is the number its markets'
 * `expiration_value` agree on, compared by their exact decimal text (so `70` and `70.0` agree and no float is involved). It is null
 * when no market states one (an empty or absent value is a market that states none), and also when any market's value isn't a number
 * (a word, a range, a value the client kept as unreadable text) or two markets name different numbers: the event's value is the one
 * Kalshi states for every market, so a value that can't be read or a disagreement is something the panel must not score against.
 *
 * The live tier is read with `min_settled_ts` set to the earliest `notBeforeTs` among the events asked about, to the end of its
 * cursor or `MAX_OUTCOME_PAGES` pages, keeping the markets of events asked about. Then the markets asked about (by the tickers the
 * events carry) that it did not return are asked of the historical tier, at most `TICKERS_PER_REQUEST` tickers and `MAX_TICKERS_CHARS`
 * characters of them to a request, at most `MAX_OUTCOME_PAGES` requests. An event with no tickers is therefore found only if the live tier has it; otherwise it has no outcome. `partial` is true
 * when either cap was reached while a market asked about was still not found (or an event with no tickers was not seen), since the
 * part not read may hold it.
 *
 * With a `signal`, stops between requests once aborted and throws, so the caller ignores the call; a request already out is not cancelled.
 */
export async function readOutcomes(
  client: OutcomesClient,
  seriesTicker: string,
  events: readonly WantedEvent[],
  priority: Priority = Priority.Interactive,
  signal?: AbortSignal,
): Promise<OutcomesResult> {
  const wanted = new Set(events.map((e) => e.eventTicker));
  if (wanted.size === 0) return { outcomes: [], partial: false };
  // A market's close is at or after the bound, and it settles at or after its close. Kalshi's filter takes whole seconds.
  const bound = Math.floor(Math.min(...events.map((e) => e.notBeforeTs)));
  const markets = new Map<string, Market>(); // by ticker: a market in both tiers keeps the live tier's copy, as the pricing's past results do
  const aborted = (): void => {
    if (signal?.aborted) throw new Error('aborted');
  };

  aborted();
  let liveCapHit = false;
  let n = 0;
  for await (const page of client.markets({ seriesTicker, status: 'settled', minSettledTs: bound, limit: PAGE_LIMIT }, priority)) {
    aborted();
    for (const m of page) if (wanted.has(m.eventTicker) && !markets.has(m.ticker)) markets.set(m.ticker, m);
    n += 1;
    if (n >= MAX_OUTCOME_PAGES) {
      // Leaving the loop ends the client's paging. Whether another page existed isn't asked: that would be a request over the cap.
      liveCapHit = true;
      break;
    }
  }

  // The markets asked about that the live tier didn't return, each once.
  const missing: string[] = [];
  const queued = new Set<string>();
  for (const e of events) {
    for (const t of e.tickers) {
      if (!markets.has(t) && !queued.has(t)) {
        queued.add(t);
        missing.push(t);
      }
    }
  }
  let historicalCapHit = false;
  let requests = 0;
  const batches = batchTickers(missing);
  batches: for (let b = 0; b < batches.length; b++) {
    aborted();
    if (requests >= MAX_OUTCOME_PAGES) {
      historicalCapHit = true;
      break;
    }
    for await (const page of client.historicalMarkets({ tickers: batches[b]!, limit: PAGE_LIMIT }, priority)) {
      aborted();
      for (const m of page) if (wanted.has(m.eventTicker) && !markets.has(m.ticker)) markets.set(m.ticker, m);
      requests += 1;
      if (requests >= MAX_OUTCOME_PAGES) {
        // A batch's tickers (at most 200) fit in one page (up to 1,000), so the cap cuts the read short only if batches are left.
        historicalCapHit = b + 1 < batches.length;
        break batches;
      }
    }
  }
  aborted();

  // Unread: a market asked about that neither tier gave, or an event with no tickers that the live tier didn't show (the historical
  // tier can't be asked about it). Only with one of the caps reached could the unread part be what holds it.
  const seenEvents = new Set([...markets.values()].map((m) => m.eventTicker));
  const unread = events.some((e) => (e.tickers.length === 0 ? !seenEvents.has(e.eventTicker) : e.tickers.some((t) => !markets.has(t))));

  const byEvent = new Map<string, Market[]>();
  for (const m of markets.values()) {
    const list = byEvent.get(m.eventTicker);
    if (list) list.push(m);
    else byEvent.set(m.eventTicker, [m]);
  }
  const outcomes: TrackOutcome[] = [];
  for (const eventTicker of wanted) {
    const list = byEvent.get(eventTicker);
    if (!list) continue;
    let stated: string | null = null; // the plain decimal text every market so far agrees on
    let unknown = false;
    for (const m of list) {
      // Only an empty or absent value says nothing; anything else that isn't a number makes the event's value unknown.
      if (m.expirationValue === null || m.expirationValue === '') continue;
      const plain = toPlainDecimal(m.expirationValue);
      if (plain === null) unknown = true;
      else if (stated === null) stated = plain;
      else if (plain !== stated) unknown = true;
    }
    const value = stated === null || unknown ? null : Number(stated);
    outcomes.push({
      eventTicker,
      settledValue: value !== null && Number.isFinite(value) ? value : null,
      markets: list.map((m) => ({ ticker: m.ticker, result: resultOf(m.result) })),
    });
  }
  return { outcomes, partial: (liveCapHit || historicalCapHit) && unread };
}
