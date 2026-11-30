/**
 * The fake core's track record side (KaDesk's decision 62): the read the window's Track record panel makes, `track-record` (a series' stored
 * snapshots and the settled outcomes of their events). Not money path, never shipped, synthetic data only. The answer follows the real
 * core's: `DataChannel.runTrackRecord` (packages/core/src/data-channel.ts) through `createTrackRecordReader`
 * (packages/core/src/track/track-record-reader.ts), the store's `snapshotsForSeries` and `readOutcomes` (track/outcomes.ts).
 *
 * A test sets what the store holds and what Kalshi has settled: `core.trackRecord.set(series, { snapshots, outcomes, outcomesRead?,
 * skipped?, truncated? })`, the snapshots built with `trackSnapshot` (and `trackSnapshotMarket`), the outcomes with `trackOutcome`. The
 * fake then applies the real core's rules:
 *
 * - **snapshots:** in the store's order (`SNAPSHOTS_FOR_SERIES_SQL`: the latest close first, then the longest horizon, then the row added
 *   last, which here is the one set later in the array), at most `MAX_TRACK_SNAPSHOTS`; `truncated` when more were set, or when the test
 *   says so. A snapshot set again under a key already set (its event, horizon and close) is left out, as the store ignores a row whose
 *   key it holds, so the first one set stands. `skipped` is the number the test gave (the stored rows that couldn't be read), default 0.
 * - **outcomes:** only for an event the answered snapshots name whose latest close is at least `SETTLE_MARGIN_SEC` (an hour) before the
 *   core's clock, as the reader asks Kalshi about no other; one per event (the first the test gave), in the order the events first appear
 *   in the snapshots; none when `outcomesRead` is `failed`, as the reader answers a failed read. `outcomesRead` is what the test gave,
 *   default `read`, except that it is `read` when no event is asked about: the reader then asks Kalshi nothing, so its read can't fail or
 *   stop short.
 * - **a series not set** is answered as the real core answers one with no stored snapshots: none, `truncated: false`, `skipped: 0`, no
 *   outcomes, `outcomesRead: 'read'` (no event to ask about, so Kalshi isn't read and can't fail).
 *
 * `failNext` refuses the next track-record request in the real core's form (`{ type: 'error', id, message }`, no code: the reader's one
 * Kalshi read, the outcomes, can't fail the request, so a 404 never reaches the page). The real words: `TRACK_RECORD_UNAVAILABLE` for a
 * core with no track record service, `TRACK_STORAGE_DOWN` for a store that can't be read.
 *
 * Where it differs from the real core, knowingly: the snapshots are answered as set, not re-read through the snapshot format's parser
 * (a row that wouldn't parse is the test's `skipped`, not a malformed snapshot, and takes no place under the cap, where the store's
 * unreadable rows do); the outcomes are the test's, not derived from markets'
 * results and settlement values; the real store finds a series' snapshots by the series the payload itself names and only those with
 * `source = 'quotes'` (storage/store.ts `SNAPSHOTS_FOR_SERIES_SQL`), where the fake answers whatever was set under the series key, whatever
 * the payload's series or source; a test can force `truncated` (the real store sets it only when more than the cap were stored); and
 * every answer is at once, so a cancel never meets one in flight.
 */
import { MAX_TRACK_SNAPSHOTS, type CoreToUi, type DistributionBin, type TrackOutcome, type TrackSnapshot, type TrackSnapshotMarket, type UiToCore } from '@improvedbroccoli/protocol';

/** The real channel's words for a core with no track record service (data-channel.ts `runTrackRecord`). */
export const TRACK_RECORD_UNAVAILABLE = 'the track record is not available';
/** The real channel's words when the store's read fails because the storage isn't running (describeError for 'storage is unavailable'). */
export const TRACK_STORAGE_DOWN = 'storage is not running';
/** track-record-reader.ts `SETTLE_MARGIN_SEC`: an event's outcome is asked for only this long after its latest recorded close. */
export const TRACK_SETTLE_MARGIN_SEC = 3600;

/** A past close (Unix seconds, 2023-11-14): a built snapshot's event has long closed, so its outcome is answered. */
const CLOSE_TS = 1_700_000_000;
const HORIZON_SEC = 3600;

/** One market of a snapshot from a short spec; every field of the protocol's `TrackSnapshotMarket` may be set, and the rest take plain defaults. */
export interface TrackSnapshotMarketSpec extends Partial<TrackSnapshotMarket> {
  ticker: string;
}

/** A snapshot from a short spec; every field of the protocol's `TrackSnapshot` may be set (the markets as specs), and the rest take plain defaults. */
export interface TrackSnapshotSpec extends Partial<Omit<TrackSnapshot, 'v' | 'markets'>> {
  eventTicker: string;
  /** Default (observed): two markets, `${eventTicker}-A` (below 50) and `${eventTicker}-B` (50 and above); not observed: none. */
  markets?: TrackSnapshotMarketSpec[];
}

/** One market of a snapshot with every field filled: no bounds, a 47/51 quote, a probability of 0.5. */
export function trackSnapshotMarket(spec: TrackSnapshotMarketSpec): TrackSnapshotMarket {
  return {
    ticker: spec.ticker,
    strikeLo: spec.strikeLo === undefined ? null : spec.strikeLo,
    strikeHi: spec.strikeHi === undefined ? null : spec.strikeHi,
    yesBid: spec.yesBid === undefined ? 4700 : spec.yesBid,
    yesAsk: spec.yesAsk === undefined ? 5100 : spec.yesAsk,
    probability: spec.probability === undefined ? 0.5 : spec.probability,
  };
}

/**
 * One snapshot with every field filled, of the format's shape (format version 1): the series the event ticker's first part (before the
 * first '-'), an hour before a long-past close, taken at its horizon. Observed (the default): proven, method `power`, two markets split at
 * 50 with probabilities 0.4 and 0.6 and their distribution. `observed: false`: not observed (`closed` unless said), with nothing else,
 * as the format requires.
 */
export function trackSnapshot(spec: TrackSnapshotSpec): TrackSnapshot {
  const observed = spec.observed ?? true;
  const horizonSec = spec.horizonSec ?? HORIZON_SEC;
  const closeTs = spec.closeTs ?? CLOSE_TS;
  const takenTs = spec.takenTs ?? closeTs - horizonSec;
  const seriesTicker = spec.seriesTicker ?? spec.eventTicker.split('-')[0]!;
  if (!observed) {
    return {
      v: 1,
      eventTicker: spec.eventTicker,
      seriesTicker,
      horizonSec,
      closeTs,
      takenTs,
      requestedAtMs: spec.requestedAtMs === undefined ? null : spec.requestedAtMs,
      observed: false,
      notObservedReason: spec.notObservedReason === undefined ? 'closed' : spec.notObservedReason,
      proof: spec.proof === undefined ? null : spec.proof,
      method: spec.method === undefined ? null : spec.method,
      markets: (spec.markets ?? []).map(trackSnapshotMarket),
      distribution: spec.distribution === undefined ? null : spec.distribution,
    };
  }
  const markets = (
    spec.markets ?? [
      { ticker: `${spec.eventTicker}-A`, strikeLo: null, strikeHi: 50, yesBid: 3800, yesAsk: 4200, probability: 0.4 },
      { ticker: `${spec.eventTicker}-B`, strikeLo: 50, strikeHi: null, yesBid: 5800, yesAsk: 6200, probability: 0.6 },
    ]
  ).map(trackSnapshotMarket);
  return {
    v: 1,
    eventTicker: spec.eventTicker,
    seriesTicker,
    horizonSec,
    closeTs,
    takenTs,
    requestedAtMs: spec.requestedAtMs === undefined ? takenTs * 1000 : spec.requestedAtMs,
    observed: true,
    notObservedReason: spec.notObservedReason === undefined ? null : spec.notObservedReason,
    proof: spec.proof === undefined ? { kind: 'proven' } : spec.proof,
    method: spec.method === undefined ? 'power' : spec.method,
    markets,
    distribution: spec.distribution === undefined ? distributionOf(markets) : spec.distribution,
  };
}

/** The bins of the markets' bounds and probabilities, in ascending order; null when a market has no probability. */
function distributionOf(markets: TrackSnapshotMarket[]): DistributionBin[] | null {
  if (markets.length === 0 || markets.some((m) => m.probability === null)) return null;
  const bins = markets.map((m) => ({ lo: m.strikeLo, hi: m.strikeHi, p: m.probability! }));
  return bins.sort((a, b) => (a.lo ?? -Infinity) - (b.lo ?? -Infinity));
}

/** An outcome from a short spec; the markets may be given as tickers with their results. */
export interface TrackOutcomeSpec {
  eventTicker: string;
  /** Default 60: the default snapshot's `-B` market (50 and above) settled yes. Null: no settled value known. */
  settledValue?: number | null;
  /** Default: `${eventTicker}-A` no and `${eventTicker}-B` yes, the default snapshot's markets for a value of 60. */
  markets?: { ticker: string; result?: 'yes' | 'no' | null }[];
}

/** A settled event's outcome with every field filled. */
export function trackOutcome(spec: TrackOutcomeSpec): TrackOutcome {
  const markets = spec.markets ?? [
    { ticker: `${spec.eventTicker}-A`, result: 'no' as const },
    { ticker: `${spec.eventTicker}-B`, result: 'yes' as const },
  ];
  return {
    eventTicker: spec.eventTicker,
    settledValue: spec.settledValue === undefined ? 60 : spec.settledValue,
    markets: markets.map((m) => ({ ticker: m.ticker, result: m.result === undefined ? null : m.result })),
  };
}

/** What `set` takes for a series: what the store holds (`snapshots`, `skipped`, `truncated`) and what Kalshi has settled (`outcomes`, `outcomesRead`). */
export interface TrackRecordSpec {
  /** In any order: they are answered in the store's. A key (event, horizon, close) set twice keeps the first, as the store does. */
  snapshots: TrackSnapshot[];
  outcomes: TrackOutcome[];
  /** Default `read`. `failed`: no outcome is answered. Answered `read` whatever this says when no event has had time to settle. */
  outcomesRead?: 'read' | 'partial' | 'failed';
  /** The stored rows that couldn't be read; default 0. */
  skipped?: number;
  /** Default: true only when more than `MAX_TRACK_SNAPSHOTS` snapshots were set. */
  truncated?: boolean;
}

/** What `failNext` takes: the words the page is told (`TRACK_RECORD_UNAVAILABLE` or `TRACK_STORAGE_DOWN` are the real ones). */
export type TrackRecordFailure = string;

export interface FakeTrackRecordOptions {
  push(message: CoreToUi): void;
  /** The core's clock, Unix seconds: an event's outcome is answered once `TRACK_SETTLE_MARGIN_SEC` has passed since its latest close. */
  nowSec(): number;
}

export class FakeTrackRecord {
  /** When set, the next track-record request is answered `error` with these words, and this goes back to null. */
  failNext: TrackRecordFailure | null = null;

  private readonly o: FakeTrackRecordOptions;
  private readonly series = new Map<string, TrackRecordSpec>();
  private stopped = false;

  constructor(o: FakeTrackRecordOptions) {
    this.o = o;
  }

  /** Sets (replaces) what the series' request is answered with. Pass `trackSnapshot(...)` and `trackOutcome(...)` values. */
  set(seriesTicker: string, spec: TrackRecordSpec): void {
    this.series.set(seriesTicker, structuredClone(spec));
  }

  /** Forgets the series: a later read answers it as one with no stored snapshots. */
  clear(seriesTicker: string): void {
    this.series.delete(seriesTicker);
  }

  stop(): void {
    this.stopped = true;
  }

  /** The requests this side answers. True when it handled `m` (the answer was pushed). */
  handle(m: UiToCore): boolean {
    if (this.stopped) return false;
    if (m.type !== 'track-record') return false;
    const failure = this.failNext;
    if (failure !== null) {
      this.failNext = null;
      this.o.push({ type: 'error', id: m.id, message: failure });
      return true;
    }
    const r = this.read(m.seriesTicker);
    this.o.push({ type: 'track-record-result', id: m.id, seriesTicker: m.seriesTicker, snapshots: r.snapshots, truncated: r.truncated, outcomes: r.outcomes, outcomesRead: r.outcomesRead, skipped: r.skipped });
    return true;
  }

  /** track-record-reader.ts `read`: the store's newest snapshots, then the outcomes of the events that have had time to settle. */
  private read(seriesTicker: string): { snapshots: TrackSnapshot[]; truncated: boolean; skipped: number; outcomes: TrackOutcome[]; outcomesRead: 'read' | 'partial' | 'failed' } {
    const set = this.series.get(seriesTicker);
    if (set === undefined) return { snapshots: [], truncated: false, skipped: 0, outcomes: [], outcomesRead: 'read' };
    // The store holds one row per key: a snapshot set again under a key already set is ignored, as `insertSnapshots` ignores it.
    const seen = new Set<string>();
    const kept = set.snapshots.filter((s) => {
      const key = JSON.stringify([s.eventTicker, s.horizonSec, s.closeTs]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const ordered = kept.map((s, row) => ({ s, row })).sort(byStoreOrder);
    const snapshots = ordered.slice(0, MAX_TRACK_SNAPSHOTS).map((x) => x.s);
    const truncated = set.truncated ?? ordered.length > MAX_TRACK_SNAPSHOTS;
    // The events asked about: in the order they first appear, each with its latest close; asked once that close is an hour past.
    const latestClose = new Map<string, number>();
    for (const s of snapshots) latestClose.set(s.eventTicker, Math.max(latestClose.get(s.eventTicker) ?? -Infinity, s.closeTs));
    const now = this.o.nowSec();
    const asked = [...latestClose].filter(([, close]) => close + TRACK_SETTLE_MARGIN_SEC <= now).map(([eventTicker]) => eventTicker);
    // With no event to ask about the reader asks Kalshi nothing, so the read can't fail or stop short: `read`, whatever the test gave.
    const outcomesRead = asked.length === 0 ? 'read' : (set.outcomesRead ?? 'read');
    const outcomes: TrackOutcome[] = [];
    if (outcomesRead !== 'failed') {
      for (const eventTicker of asked) {
        const found = set.outcomes.find((o) => o.eventTicker === eventTicker);
        if (found !== undefined) outcomes.push(found);
      }
    }
    return structuredClone({ snapshots, truncated, skipped: set.skipped ?? 0, outcomes, outcomesRead });
  }
}

/** store.ts `SNAPSHOTS_FOR_SERIES_SQL`'s order: `close_ts DESC, horizon_seconds DESC, id DESC` (the row set later standing for the higher id). */
function byStoreOrder(a: { s: TrackSnapshot; row: number }, b: { s: TrackSnapshot; row: number }): number {
  return b.s.closeTs - a.s.closeTs || b.s.horizonSec - a.s.horizonSec || b.row - a.row;
}
