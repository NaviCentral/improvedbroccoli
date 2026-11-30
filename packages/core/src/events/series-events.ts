/**
 * The series panel's events (Kenning's decision 63), read from Kalshi when the panel opens, because the catalog keeps no market that hasn't opened.
 *
 * Two list reads are made together, the series' not-yet-open events and its open ones, each asking for as many events as the panel may
 * hold. Each event becomes one row with its status, its earliest opening and close, its market count and the market with the most
 * 24-hour volume (the market its tab opens on). The rows are ordered here, by plain string comparison on ties, so the order never
 * depends on Kalshi's. Like the ladder's reads, a failed read fails the whole request, and an aborted one stops with an AbortError.
 */
import { MAX_SERIES_PANEL_EVENTS, type SeriesEventRow } from '@improvedbroccoli/protocol';
import type { EventWithMarkets } from '../kalshi/types';
import type { Priority } from '../kalshi/rate-limiter';
import type { LadderClient } from './ladder-reads';

/** The rows, whether either read came back full (so Kalshi may list more), and how many whole events couldn't be read, summed over both reads. */
export interface SeriesEventsRead {
  events: SeriesEventRow[];
  truncated: boolean;
  skipped: number;
}

/**
 * The events one list read couldn't read at all. `parseEventsWithMarkets` adds 1 per unreadable event AND each readable event's
 * unreadable markets into one `skipped` number, so the markets are taken back out: they are not events, and they would count again
 * for an event both reads list (and for the event in view, which is left out of the list). The readable events come back whole from
 * the client (it drops combo markets, and adds the ones it only guessed to be combos to each event's `skipped` and to the total alike, so the subtraction cancels them), so their `skipped` is exactly what was added.
 */
export function wholeEventsSkipped(read: { events: EventWithMarkets[]; skipped: number }): number {
  let whole = read.skipped;
  for (const e of read.events) whole -= e.skipped;
  return Math.max(0, whole);
}

/** The smallest of the non-null times, or null when there are none. */
function earliest(times: (number | null)[]): number | null {
  let out: number | null = null;
  for (const t of times) if (t !== null && (out === null || t < out)) out = t;
  return out;
}

function rowOf(e: EventWithMarkets, status: SeriesEventRow['status']): SeriesEventRow {
  let busiest: { ticker: string; volume: number } | null = null;
  for (const m of e.markets) {
    const volume = m.volume24h ?? 0;
    if (busiest === null || volume > busiest.volume || (volume === busiest.volume && m.ticker < busiest.ticker)) busiest = { ticker: m.ticker, volume };
  }
  return {
    eventTicker: e.event.eventTicker,
    title: e.event.title || '',
    subTitle: e.event.subTitle || '',
    status,
    openTs: earliest(e.markets.map((m) => m.openTs)),
    closeTs: earliest(e.markets.map((m) => m.closeTs)),
    markets: e.markets.length,
    busiestTicker: busiest?.ticker ?? null,
  };
}

/** Earliest time first, a null last, then by ticker. */
function byTime(time: (r: SeriesEventRow) => number | null) {
  return (a: SeriesEventRow, b: SeriesEventRow): number => {
    const ta = time(a);
    const tb = time(b);
    if (ta !== tb) return ta === null ? 1 : tb === null ? -1 : ta - tb;
    return a.eventTicker < b.eventTicker ? -1 : a.eventTicker > b.eventTicker ? 1 : 0;
  };
}

/**
 * A series' open and upcoming events: the open ones first, the earliest closing first, then the upcoming ones, the earliest opening
 * first. Kalshi lists an event as open from its first market's opening, so an event may come in both reads: it is open.
 */
export async function seriesEvents(client: LadderClient, priority: Priority | undefined, seriesTicker: string, signal: AbortSignal): Promise<SeriesEventsRead> {
  signal.throwIfAborted();
  const query = (status: 'unopened' | 'open') => ({ seriesTicker, status, limit: MAX_SERIES_PANEL_EVENTS });
  const [unopened, open] = await Promise.all([client.eventsWithMarkets(query('unopened'), priority, signal), client.eventsWithMarkets(query('open'), priority, signal)]);
  signal.throwIfAborted();
  const byTicker = new Map<string, SeriesEventRow>();
  // The unopened read goes first, so that an event in both is replaced by its open row.
  for (const [status, read] of [['upcoming', unopened], ['open', open]] as const) {
    for (const e of read.events) byTicker.set(e.event.eventTicker, rowOf(e, status));
  }
  const rows = [...byTicker.values()];
  const events = [...rows.filter((r) => r.status === 'open').sort(byTime((r) => r.closeTs)), ...rows.filter((r) => r.status === 'upcoming').sort(byTime((r) => r.openTs))];
  const full = (read: { events: EventWithMarkets[]; skipped: number }): boolean => read.events.length + wholeEventsSkipped(read) >= MAX_SERIES_PANEL_EVENTS;
  return { events, truncated: full(unopened) || full(open), skipped: wholeEventsSkipped(unopened) + wholeEventsSkipped(open) };
}
