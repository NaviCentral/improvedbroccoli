/**
 * What the Track record panel keeps of each series' answer while it is open: going back to a series seen within the last few minutes
 * shows its record without asking Kalshi for the outcomes again. Pure, so the rules are tested without a browser.
 *
 * The rules: an answer is kept when the outcomes were read (`read`) or mostly read (`partial`) and it holds snapshots; never when the
 * outcomes could not be read (`failed`: it is the answer worth asking again), and never an empty one (the series may have been followed
 * since, so coming back reads again). An answer is used for `TRACK_RECORD_KEEP_MS` after it was read and not after: older, the series
 * is read again when it is shown. The Refresh button bypasses what is kept. A refresh that comes back `failed` (or is refused) drops
 * the older answer too, so leaving the series and coming back doesn't show the old record without its failure. A replaced core drops
 * everything, as the new core may hold other rows.
 */
import type { TrackRecordReply } from './data';

/** How long a kept answer is used: past this the record may have changed (a snapshot taken, an event settled), so it is read again. */
export const TRACK_RECORD_KEEP_MS = 5 * 60 * 1000;

export interface TrackRecordCache {
  /** The kept answer for `series`, or undefined when there is none, it is older than `TRACK_RECORD_KEEP_MS`, or `refresh` asks to read again. */
  get(series: string | undefined, refresh?: boolean): TrackRecordReply | undefined;
  /** Keeps `reply` for `series` if it is worth keeping; a reply that is not drops what was kept for it. */
  put(series: string, reply: TrackRecordReply): void;
  /** Drops the answer kept for `series` (its read was refused). */
  drop(series: string): void;
  /** Drops every answer (the core was replaced). */
  clear(): void;
}

/** `now` is the clock in milliseconds (the tests pass their own). */
export function createTrackRecordCache(now: () => number = Date.now): TrackRecordCache {
  const kept = new Map<string, { reply: TrackRecordReply; readAt: number }>();
  return {
    get(series, refresh = false) {
      if (series === undefined || refresh) return undefined;
      const entry = kept.get(series);
      if (!entry) return undefined;
      if (now() - entry.readAt > TRACK_RECORD_KEEP_MS) {
        kept.delete(series);
        return undefined;
      }
      return entry.reply;
    },
    put(series, reply) {
      if (reply.outcomesRead === 'failed' || reply.snapshots.length === 0) kept.delete(series);
      else kept.set(series, { reply, readAt: now() });
    },
    drop: (series) => void kept.delete(series),
    clear: () => kept.clear(),
  };
}
