/**
 * What a `track-record` request is answered with: a series' stored snapshots, and the settled outcomes of the
 * events that have had time to settle, read from Kalshi now. The snapshots are the part that can't be fetched again, so they are never
 * held back for the outcomes: when the outcomes read fails, the snapshots still go out and `outcomesRead` says `failed`, so the panel
 * shows its distributions and says the settled values are missing, rather than showing nothing.
 */
import { MAX_TRACK_SNAPSHOTS, type TrackOutcome, type TrackSnapshot } from '@improvedbroccoli/protocol';
import { Priority } from '../kalshi/rate-limiter';
import { readOutcomes, type OutcomesClient, type WantedEvent } from './outcomes';
import { parseTrackSnapshot } from './snapshot-format';

export interface TrackRecord {
  /** The newest first, as the store gives them. */
  snapshots: TrackSnapshot[];
  /** True when the store holds more than `MAX_TRACK_SNAPSHOTS` for the series; the oldest are left out. */
  truncated: boolean;
  /** How many stored rows could not be read (not JSON, or not a snapshot of the format) and are left out. */
  skipped: number;
  outcomes: TrackOutcome[];
  /** `partial` when the read stopped at a request cap with a market still not found, so some outcomes may be missing. */
  outcomesRead: 'read' | 'partial' | 'failed';
}

/**
 * How long after its close an event waits before the reader asks Kalshi for its outcome. Kalshi settles markets some time after they
 * close, and not all at once, so a shorter wait could find an event with only some of its markets settled and report that as its
 * outcome, or find none and treat a good event as one that hasn't settled. An hour is generous for the series improvedbroccoli follows and costs
 * only a short delay before a fresh event's outcome shows.
 */
export const SETTLE_MARGIN_SEC = 3600;

export interface TrackRecordReaderDeps {
  /** The storage's read of a series' snapshots (through the worker, so it may be asynchronous). */
  store: { snapshotsForSeries(seriesTicker: string, limit: number): { rows: { payload: string }[]; truncated: boolean } | Promise<{ rows: { payload: string }[]; truncated: boolean }> };
  client: OutcomesClient;
  /** The core's clock, Unix seconds: an event is asked about once `SETTLE_MARGIN_SEC` has passed since its close. */
  now: () => number;
  /** Where a non-zero `skipped` is noted, once per read. */
  log?: (line: string) => void;
}

/** Builds the `read` the data channel's `trackRecord` option takes. */
export function createTrackRecordReader(deps: TrackRecordReaderDeps): { read(seriesTicker: string, signal: AbortSignal): Promise<TrackRecord> } {
  return {
    async read(seriesTicker, signal) {
      const stored = await deps.store.snapshotsForSeries(seriesTicker, MAX_TRACK_SNAPSHOTS);
      const snapshots: TrackSnapshot[] = [];
      let skipped = 0;
      for (const row of stored.rows) {
        // A payload that doesn't parse or doesn't fit the format is left out, not half-trusted (the same rule as the file's reconciliation).
        let raw: unknown;
        try {
          raw = JSON.parse(row.payload);
        } catch {
          skipped++;
          continue;
        }
        const snapshot = parseTrackSnapshot(raw);
        if (snapshot !== null) snapshots.push(snapshot);
        else skipped++;
      }
      if (skipped > 0) deps.log?.(`track record ${seriesTicker}: ${skipped} stored row${skipped === 1 ? '' : 's'} could not be read and ${skipped === 1 ? 'was' : 'were'} left out`);
      // Ask only about events that have had time to settle. An event's snapshots can disagree on its close if Kalshi moved it, so the
      // margin counts from the latest close seen. How far back the read goes is a different question, and the recorded close is the
      // wrong answer to it: a market with an early-close condition can close before the close a snapshot recorded, and a read that
      // started at the recorded close could miss such a market. An observed snapshot was read before the close, so the close can't
      // be earlier than that snapshot's horizon time (`closeTs - horizonSec`); the earliest such time among the event's observed
      // snapshots is the bound. An event with only "not observed" rows has no such proof, so its bound comes from all its rows, and
      // it is still asked about so that the counts of settled events stay honest. A bound that is too early only makes the read longer.
      // The historical tier is asked for markets by ticker, so each event also carries the market tickers its snapshots recorded
      // (the union over its snapshots, since the listing can change between them). An event with only "not observed" rows has none.
      const now = deps.now();
      const spans = new Map<string, { notBefore: number; notBeforeObserved: number; latestClose: number; tickers: Set<string> }>();
      for (const s of snapshots) {
        const horizonTs = s.closeTs - s.horizonSec;
        let c = spans.get(s.eventTicker);
        if (!c) {
          c = { notBefore: horizonTs, notBeforeObserved: s.observed ? horizonTs : Infinity, latestClose: s.closeTs, tickers: new Set() };
          spans.set(s.eventTicker, c);
        } else {
          c.notBefore = Math.min(c.notBefore, horizonTs);
          if (s.observed) c.notBeforeObserved = Math.min(c.notBeforeObserved, horizonTs);
          c.latestClose = Math.max(c.latestClose, s.closeTs);
        }
        for (const m of s.markets) c.tickers.add(m.ticker);
      }
      const events: WantedEvent[] = [];
      for (const [eventTicker, c] of spans) {
        if (c.latestClose + SETTLE_MARGIN_SEC <= now) {
          events.push({ eventTicker, notBeforeTs: Number.isFinite(c.notBeforeObserved) ? c.notBeforeObserved : c.notBefore, tickers: [...c.tickers] });
        }
      }
      let outcomes: TrackOutcome[] = [];
      let outcomesRead: TrackRecord['outcomesRead'] = 'read';
      try {
        const result = await readOutcomes(deps.client, seriesTicker, events, Priority.Interactive, signal);
        outcomes = result.outcomes;
        if (result.partial) outcomesRead = 'partial';
      } catch {
        outcomes = [];
        outcomesRead = 'failed';
      }
      return { snapshots, truncated: stored.truncated, skipped, outcomes, outcomesRead };
    },
  };
}
