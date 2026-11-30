/**
 * The words the Track record panel puts on its figures (the horizons as the owner reads them, the numbers' texts), and which state it is
 * in. Kept apart from the track record's maths and from the drawing, so it is tested without a browser.
 */
import type { TrackRecordReply } from './data';
import type { Held } from './ladder-model';

/**
 * A horizon (seconds before the close) as a short label: the largest unit that holds it exactly, so 86400 is "1 day", 300 is "5 min",
 * 30 is "30 s", and 5400 is "90 min" rather than a mixed "1 h 30 min".
 */
export function horizonLabel(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '–';
  const units: [number, (n: number) => string][] = [
    [86400, (n) => `${n} ${n === 1 ? 'day' : 'days'}`],
    [3600, (n) => `${n} h`],
    [60, (n) => `${n} min`],
  ];
  for (const [size, text] of units) if (sec >= size && sec % size === 0) return text(sec / size);
  return `${Math.round(sec)} s`;
}

/** An event's ticker without its series ("KXHIGHNY-26NOV11" in series "KXHIGHNY" is "26NOV11"), for a row's label; the whole ticker when it doesn't start with the series. */
export function eventShortLabel(eventTicker: string, seriesTicker: string): string {
  const prefix = `${seriesTicker}-`;
  if (eventTicker.startsWith(prefix) && eventTicker.length > prefix.length) return eventTicker.slice(prefix.length);
  return eventTicker;
}

/** A score or a ratio to three decimals, or a dash when there is none. */
export function scoreText(v: number | null): string {
  return v === null || !Number.isFinite(v) ? '–' : v.toFixed(3);
}

/** A share (0 to 1) as a percentage, no decimals. */
export function shareText(v: number | null): string {
  return v === null || !Number.isFinite(v) ? '–' : `${Math.round(v * 100)}%`;
}

/** "1 event" or "3 events". */
export function eventsText(n: number): string {
  return `${n} ${n === 1 ? 'event' : 'events'}`;
}

/**
 * The series the panel shows the record of. The live view of an event starts clean on every event change, so for a moment the view
 * names no series; without a hold the record would vanish and be read again from Kalshi when the next event is of the same series
 * (a ladder stepping through a day's events, say). So the last known series is held while the new event's ticker still starts with
 * `${held}-`, and replaced as soon as the view names a series, or says the event doesn't exist. It is also let go of when the new
 * event's subscription failed (`error`): the panel then says so, instead of showing the last series' record beside a
 * ticker it can't read. A reset of the core is not handled here: the panel's read clears itself on it.
 */
export function seriesInView(
  held: string | undefined,
  event: string | undefined,
  view: { state: 'reading' | 'ready' | 'failed' | 'not-found'; seriesTicker: string | null } | undefined,
  error = '',
): string | undefined {
  if (!event) return undefined;
  if (view?.state === 'not-found') return undefined;
  if (view?.seriesTicker) return view.seriesTicker;
  if (error) return undefined;
  return held !== undefined && event.startsWith(`${held}-`) ? held : undefined;
}

/** What the panel says instead of the figures, or nothing when it shows them. */
export type TrackRecordState =
  | 'no-event'
  | 'reading-event'
  | 'event-failed'
  | 'event-not-found'
  | 'reading'
  | 'read-failed'
  | 'no-snapshots'
  | 'none-readable'
  | 'no-settled'
  | 'outcomes-failed'
  | 'ready';

/**
 * Where the panel is, from what it holds. Order matters: no record yet is told apart from no settled events, since the first asks the
 * owner to follow the series and the second to wait; and when Kalshi's outcomes could not be read nothing can be called settled, which
 * is said so, not shown as "no settled events yet". A series with no snapshots but stored rows that couldn't be read is `none-readable`, not
 * "no snapshots yet": following it would not bring them back.
 */
export function trackRecordState(input: {
  event: string | undefined;
  eventError: string;
  viewState: 'reading' | 'ready' | 'failed' | 'not-found' | undefined;
  series: string | undefined;
  record: TrackRecordReply | undefined;
  readError: string;
  settledEvents: number;
}): TrackRecordState {
  if (!input.event) return 'no-event';
  if (input.series === undefined) {
    if (input.eventError) return 'event-failed';
    if (input.viewState === 'not-found') return 'event-not-found';
    if (input.viewState === 'failed') return 'event-failed';
    return 'reading-event';
  }
  if (input.record === undefined) return input.readError ? 'read-failed' : 'reading';
  if (input.record.snapshots.length === 0) return input.record.skipped > 0 ? 'none-readable' : 'no-snapshots';
  if (input.settledEvents === 0) return input.record.outcomesRead === 'failed' ? 'outcomes-failed' : 'no-settled';
  return 'ready';
}

/** The line for a series whose every stored snapshot couldn't be read. */
export function noReadableText(skipped: number): string {
  return `No readable snapshots: ${skipped} stored ${skipped === 1 ? 'snapshot' : 'snapshots'} couldn’t be read.`;
}

/**
 * The held answer when a read of `series` starts: the failure held for that series is taken down (the panel says it is reading, and
 * Refresh being off is then not left beside the old failure); the answer held with it, and anything held for another series, stay.
 */
export function readStarted<T>(held: Held<T>, series: string): Held<T> {
  return held.key === series && held.error !== '' ? { ...held, error: '' } : held;
}

/** The core's words when it is asked for the track record before its `init` has made it (right after a core restart): asking again soon works. */
export const TRACK_RECORD_NOT_READY = 'the track record is not available';

/** The core's refusal that goes away by itself, as against the others, which wait for Refresh. */
export const isTrackRecordNotReady = (message: string): boolean => message.trim() === TRACK_RECORD_NOT_READY;

/** `message` as a sentence: its own closing full stop, question or exclamation mark kept, a full stop added when it has none. */
export const sentence = (message: string): string => `${message}${/[.!?]$/.test(message) ? '' : '.'}`;

/** The line for a refused read of the record: the core's words, then what happens next (improvedbroccoli asks again alone for the not-ready refusal, else Refresh). */
export function readFailedLine(error: string): string {
  return `Couldn’t read the track record: ${sentence(error)} ${isTrackRecordNotReady(error) ? 'improvedbroccoli is trying again.' : 'Try Refresh.'}`;
}

/**
 * The headline for a horizon with snapshots and no settled event, chosen from what the counts say: no snapshot observed at all, or
 * observed ones whose events aren't settled (as far as the outcomes read show; after a partial read they may be settled and unread).
 */
export function noSettledText(counts: { observed: number }, outcomesRead: TrackRecordReply['outcomesRead']): string {
  if (counts.observed === 0) return 'No snapshot was observed at this horizon, so there is no settled event to show.';
  return `No settled events yet at this horizon: its observed snapshots are of events ${unsettledText(outcomesRead)}.`;
}

/**
 * What the observed snapshots of unsettled events are called. After a failed outcomes read none was read; after a partial one some of
 * them were settled but not read, so "not settled yet" alone would be wrong.
 */
export function unsettledText(outcomesRead: TrackRecordReply['outcomesRead']): string {
  if (outcomesRead === 'failed') return 'with no outcome read';
  return outcomesRead === 'partial' ? 'not settled yet or not read' : 'not settled yet';
}
