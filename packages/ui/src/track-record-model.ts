/**
 * The maths behind the Track record panel, with no drawing in it: for one horizon,
 * the implied range against the settled value per event, the PIT histogram, the width ratio, reliability by price decile, and the
 * Brier and log scores, each with how many events it rests on.
 *
 * Which snapshots count:
 *  - an event has one snapshot per horizon, the one with the latest close (an event whose close moved has more than one); the others
 *    are only counted, as duplicates;
 *  - a snapshot not observed has no prices, so it never enters a figure (it is only counted, by reason);
 *  - an event not settled has nothing to score against, so it never enters either;
 *  - the PIT and the log score need a distribution and results that single out the bin the outcome landed in (below); the width ratio
 *    needs a distribution and a known settled value; reliability and the Brier score need only prices and the markets' results, so a
 *    snapshot with no distribution still enters those;
 *  - a market's price is its probability, else the mid of a book that is two-sided and at most 10 cents wide.
 * `counts` says how many snapshots were in each state, and how many entered each figure, so a figure resting on 3 events can't look
 * like one resting on 300.
 *
 * Where the outcome landed is told by which market settled yes (the results), never by comparing the settled value with the bins:
 * a bracket event's brackets are closed ("70 to 71", "72 to 73") and leave gaps between them, so the settled value 71 is no bin's
 * "[lo, hi)" and would be placed by guesswork. The settled value only measures distance (the implied range and the width ratio).
 *
 * The distribution is worked out by `buildDistribution` (the ladder's own), so a quantile here is the one the ladder draws.
 */
import { DEFAULT_SETTINGS, type DistributionBin, type TrackOutcome, type TrackSnapshot, type TrackSnapshotMarket } from '@improvedbroccoli/protocol';
import { buildDistribution, type DistributionShape, type Quantile } from './distribution-model';
import { DOLLAR, midOf } from './ladder-model';

/** How many bins the PIT histogram has. */
export const PIT_BINS = 10;

/** How many price buckets reliability has (deciles). */
export const RELIABILITY_BUCKETS = 10;

/**
 * The log score's probability is kept inside these bounds, so that an outcome the forecast called impossible costs about 6.9 and
 * not infinity (which would make the average meaningless), and a certain one costs a little more than 0.
 */
export const LOG_CLAMP_LOW = 0.001;
export const LOG_CLAMP_HIGH = 0.999;

// ---- The view's type -----------------------------------------------------------------------------------------------------------

/** One settled event at the horizon: the implied range against the value it settled at. */
export interface TrackEventRow {
  eventTicker: string;
  /** The close the horizon was measured from, Unix seconds. */
  closeTs: number;
  /** What the event settled at; null when Kalshi's outcome had no value. */
  settledValue: number | null;
  /** The median and the middle 68% (16% and 84% quantiles), each flagged when it sits at an open tail's edge; null with no distribution. */
  range: { median: Quantile; low: Quantile; high: Quantile } | null;
  /**
   * Whether the settled value fell inside the middle 68%. Null when there is no range or value, and when it cannot be told: a quantile
   * in an open tail is only the tail's edge, so a value on the far side of that edge may or may not be past the true quantile.
   */
  inside68: boolean | null;
}

export interface PitView {
  /** Counts per bin: bin i holds a PIT in [i/10, (i+1)/10), and the last bin also holds 1. */
  bins: number[];
  /** Events counted: the sum of the bins. */
  count: number;
  /** Events with a distribution left out because their results did not single out one bin (no yes market, an inconsistent set, or a result unknown). */
  unlocated: number;
}

export interface WidthRatioView {
  /** One ratio per event with a usable one: |settled - median| / ((q84 - q16) / 2). Newest close first, like the events. */
  ratios: { eventTicker: string; ratio: number }[];
  count: number;
  mean: number | null;
  median: number | null;
  /** Events with a distribution and a settled value that had no ratio: the middle 68% had no width. */
  zeroWidth: number;
  /** Events that had no ratio because the 16% or 84% quantile sits at an open tail's edge, which is not a value. */
  openTail: number;
}

export interface ReliabilityBucket {
  /** The decile's edges, as probabilities: 0 to 0.1, ..., 0.9 to 1. */
  lo: number;
  hi: number;
  count: number;
  /** The mean YES price (the probability, else the middle) of the markets in the bucket; null when it is empty. */
  meanPrice: number | null;
  /** The share of them that settled yes; null when it is empty. */
  hitRate: number | null;
}

export interface ReliabilityView {
  buckets: ReliabilityBucket[];
  /** Markets counted: the sum of the buckets. */
  markets: number;
  /** Events (snapshots) those markets came from. */
  events: number;
  /** Markets left out because no price could be told: no probability, and no usable middle (a side of the book is empty, it is crossed, or it is wider than 10 cents). */
  skippedNoPrice: number;
  /** Markets left out because their result is unknown (the market is not in Kalshi's outcome, or has no result yet). */
  skippedNoResult: number;
}

/** A score averaged over events. `skipped` counts events that could not be scored (the reason is in the field's own comment). */
export interface ScoreView {
  mean: number | null;
  count: number;
  skipped: number;
}

export interface TrackCounts {
  /** Every snapshot at this horizon, observed or not, settled or not, duplicates included: total = duplicates + observed + notObserved. */
  total: number;
  /** Snapshots of an event that already has one at this horizon with a later close (the event's close moved): left out of everything. */
  duplicates: number;
  /** Of the kept ones, the observed ones. */
  observed: number;
  notObserved: { closed: number; readFailed: number; unknown: number };
  /** Observed ones whose event has not settled (no outcome, or an outcome with no result and no value). */
  observedUnsettled: number;
  /** Observed ones of a settled event: the snapshots every figure starts from. */
  settled: number;
  /** Of those, the ones with a distribution that has a shape to work with. */
  withDistribution: number;
  /** How many entered each figure. */
  entered: { pit: number; widthRatio: number; reliabilityEvents: number; reliabilityMarkets: number; brier: number; log: number };
}

export interface TrackRecordView {
  horizonSec: number;
  /** Per settled, observed snapshot, newest close first. */
  events: TrackEventRow[];
  /** How many of `events` the value fell inside the middle 68%, outside it, and could not be told (the last includes no range or value). */
  inside68: { inside: number; outside: number; undetermined: number };
  pit: PitView;
  widthRatio: WidthRatioView;
  reliability: ReliabilityView;
  /** Per event: the mean over markets of (p - o)^2, p the probability when there is one, else the middle of a two-sided book at most 10 cents wide. Left out: an event with a market, in the snapshot or in Kalshi's outcome, that has no result, no price or is missing from the other side. */
  brier: ScoreView;
  /** Per event: -ln(p of the bin the outcome landed in), p clamped to [0.001, 0.999]. Left out: an event with no distribution, or whose results do not single out a bin. */
  log: ScoreView;
  counts: TrackCounts;
}

// ---- The horizons ---------------------------------------------------------------------------------------------------------------

/** The horizons present among the snapshots (observed or not), largest first. */
export function horizonsOf(snapshots: readonly TrackSnapshot[]): number[] {
  return [...new Set(snapshots.map((s) => s.horizonSec))].sort((a, b) => b - a);
}

/**
 * The horizon the panel opens on: the smallest one, the last before the close, that has at least one observed snapshot
 * of a settled event. Null when none has. Only the snapshot the view would count (the event's latest close at that horizon)
 * is looked at, so the panel can't open on a horizon whose only observed snapshot is a duplicate the view throws away and
 * then show it empty.
 */
export function defaultHorizon(snapshots: readonly TrackSnapshot[], outcomes: readonly TrackOutcome[]): number | null {
  const settled = settledByEvent(outcomes);
  const byHorizon = new Map<number, TrackSnapshot[]>();
  for (const s of snapshots) {
    const list = byHorizon.get(s.horizonSec);
    if (list) list.push(s);
    else byHorizon.set(s.horizonSec, [s]);
  }
  let best: number | null = null;
  for (const [horizon, list] of byHorizon) {
    if (best !== null && horizon >= best) continue;
    if (latestPerEvent(list).some((s) => s.observed && settled.has(s.eventTicker))) best = horizon;
  }
  return best;
}

// ---- Outcomes -------------------------------------------------------------------------------------------------------------------

/** An event is settled when Kalshi's outcome has a value or at least one market result; an outcome with neither is a read of an event not yet settled. */
const isSettled = (o: TrackOutcome): boolean => finiteOrNull(o.settledValue) !== null || o.markets.some((m) => m.result !== null);

function settledByEvent(outcomes: readonly TrackOutcome[]): Map<string, TrackOutcome> {
  const map = new Map<string, TrackOutcome>();
  for (const o of outcomes) if (isSettled(o)) map.set(o.eventTicker, o);
  return map;
}

function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// ---- The PIT --------------------------------------------------------------------------------------------------------------------

/** FNV-1a over the text: a small hash with no dependency, to turn a ticker and horizon into a seed. */
function hashText(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * A number from 0 up to (not including) 1 that depends only on the event and the horizon (mulberry32 on the hash's seed, one draw),
 * so the PIT histogram is the same on every redraw and every reopening: a histogram that reshuffled itself would look like new data.
 */
export function pitDraw(eventTicker: string, horizonSec: number): number {
  let a = (hashText(`${eventTicker}|${horizonSec}`) + 0x6d2b79f5) >>> 0;
  let t = Math.imul(a ^ (a >>> 15), a | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  a = (t ^ (t >>> 14)) >>> 0;
  return a / 4294967296;
}

/**
 * Where the outcome landed, as the mass of the distribution below it and the mass in it: the outcome is a region of the line, and the
 * region holds `mass` of the probability, with `below` before it.
 */
export interface OutcomeBin {
  below: number;
  mass: number;
}

/**
 * Where the outcome landed, or null when the results do not single out one region.
 *
 * The region comes from the markets' results, not from the settled value (see the file's comment):
 *  - a bracket event (mutually exclusive markets): exactly one market settled yes, and its own bin is the region. The bin is matched
 *    by the market's exact strike bounds (`strikeLo` and `strikeHi`, null for an open end), never by containment: a point bin [s, s]
 *    lies on the edge of "below s" and "above s" and would be swallowed by either;
 *  - a threshold ladder of "above X" markets: the region lies between the highest strike that settled yes and the lowest that settled
 *    no ("below X" markets mirror it). A yes strike that is over a no strike is a contradiction and leaves the event out.
 *    A mixed ladder ("X or more" and "more than X") has a point bin [X, X] of its own. The snapshot keeps only the strike's number,
 *    not its type, so the type is read from the results: a yes strike equal to a no strike can only be "X or more" yes with "more
 *    than X" no, which is the point itself. Any other region skips the point bins, since the outcome is not on them.
 * Every market of the snapshot must have a known result: an unknown one could have been a second yes. A distribution with no bin
 * inside the region (nothing to place the outcome in) also leaves the event out.
 */
export function locateOutcome(
  shape: DistributionShape,
  markets: readonly TrackSnapshotMarket[],
  results: ReadonlyMap<string, 'yes' | 'no' | null>,
): OutcomeBin | null {
  if (markets.length === 0) return null;
  const yes: TrackSnapshotMarket[] = [];
  const no: TrackSnapshotMarket[] = [];
  for (const m of markets) {
    const result = results.get(m.ticker) ?? null;
    if (result === null) return null;
    (result === 'yes' ? yes : no).push(m);
  }

  let from: number | null; // the region's lower edge; null is open
  let to: number | null; // the upper edge
  if (markets.every((m) => m.strikeLo !== null && m.strikeHi === null)) {
    // "above X" markets: yes means the value is above X, so the region runs from the highest yes strike up to the lowest no strike.
    from = extreme(yes.map((m) => m.strikeLo!), Math.max);
    to = extreme(no.map((m) => m.strikeLo!), Math.min);
    if (from !== null && to !== null && from > to) return null;
  } else if (markets.every((m) => m.strikeLo === null && m.strikeHi !== null)) {
    // "below X" markets: yes means the value is below X, so the region runs from the highest no cap up to the lowest yes cap.
    from = extreme(no.map((m) => m.strikeHi!), Math.max);
    to = extreme(yes.map((m) => m.strikeHi!), Math.min);
    if (from !== null && to !== null && from > to) return null;
  } else {
    if (yes.length !== 1) return null;
    from = yes[0]!.strikeLo;
    to = yes[0]!.strikeHi;
    if (from === null && to === null) return null; // a market with no numeric bounds says nothing about where it sits
    return placeExactly(shape, from, to);
  }

  // A ladder's region is a point when its edges meet (see above); only then does a point bin count, and then only that one.
  const regionIsPoint = from !== null && from === to;
  let below = 0;
  let mass = 0;
  let found = false;
  let innerLo: number | null = null; // the lowest lower bound among the bins counted in the region
  let innerHi: number | null = null; // the highest upper bound among them
  for (const b of shape.bins) {
    const isPointBin = b.lo !== null && b.lo === b.hi;
    const contained = (from === null || (b.lo !== null && b.lo >= from)) && (to === null || (b.hi !== null && b.hi <= to));
    const inside = contained && (!isPointBin || regionIsPoint);
    if (inside) {
      mass += b.p;
      if (!found || (b.lo !== null && (innerLo === null || b.lo < innerLo))) innerLo = b.lo;
      if (!found || (b.hi !== null && (innerHi === null || b.hi > innerHi))) innerHi = b.hi;
      found = true;
    } else if (!found) {
      below += b.p;
    }
  }
  if (!found) return null;
  // A bin that straddles one of the region's edges is neither inside it nor outside it, and skipping it would understate the mass (or
  // misplace `below`) without a word. Bins cut at the markets' strikes, as improvedbroccoli's own snapshots are, always reach both edges, so a
  // gap here means the distribution was cut somewhere else: the event is left out and counted as unlocated.
  if (from !== null && innerLo !== from) return null;
  if (to !== null && innerHi !== to) return null;
  return { below, mass };
}

/** A bracket event's bin: the bins whose bounds are exactly the yes market's (one, unless two markets share a range), with the mass before them. */
function placeExactly(shape: DistributionShape, lo: number | null, hi: number | null): OutcomeBin | null {
  let below = 0;
  let mass = 0;
  let found = false;
  for (const b of shape.bins) {
    if (b.lo === lo && b.hi === hi) {
      mass += b.p;
      found = true;
    } else if (!found) {
      below += b.p;
    }
  }
  return found ? { below, mass } : null;
}

const extreme = (values: number[], pick: (...n: number[]) => number): number | null => (values.length === 0 ? null : pick(...values));

/**
 * The probability integral transform of the outcome: a point drawn from the stretch the outcome's bin covers, F(below) + u * p(bin),
 * in [0, 1] (`u` is the draw, 0 up to 1). A forecast that is right on average has PITs spread evenly. The distribution is made of
 * brackets, so the outcome has no single cumulative probability; without the randomization a bracket forecast would always land on
 * the same edge and the histogram would be lumpy for no reason.
 */
export function pitOf(located: OutcomeBin, u: number): number {
  return clamp01(located.below + u * located.mass);
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/**
 * The slack for a PIT that sits on a bin's edge: a cumulative sum such as 0.3 + 0.4 + 0.1 comes out as 0.7999999999999999, which
 * would fall in the bin below 0.8 by a rounding error. A real PIT is never this close to an edge by chance (the draw is a hash).
 */
const EDGE_SLACK = 1e-9;

/** The bin a PIT falls in: 0 to 9, with a PIT of exactly 1 in the last. */
export const pitBin = (pit: number): number => Math.min(PIT_BINS - 1, Math.max(0, Math.floor(pit * PIT_BINS + EDGE_SLACK)));

// ---- The scores -----------------------------------------------------------------------------------------------------------------

const probabilityOf = (m: TrackSnapshotMarket): number | null => {
  const p = finiteOrNull(m.probability);
  return p === null ? null : clamp01(p);
};

/**
 * The widest book, in price units ($0.0001), whose middle is a price: 10 cents. It is the protocol's default
 * spread threshold, which the snapshots were priced with (the core's `DEFAULT_VALUE_SETTINGS`). The snapshot's bid and
 * ask are in the same units.
 */
export const SPREAD_THRESHOLD = DEFAULT_SETTINGS.spreadThreshold;

/**
 * The price a market is placed at, in reliability and in the Brier score: the method's probability when there is one (for a proven
 * event it is the fair price with the book's overround taken out), else the middle, but only when both sides of the book exist and
 * the spread is at most 10 cents. With one side empty the "middle" is only half a quote against an arbitrary 0 or $1,
 * and a book wider than 10 cents says little about where the price is (the pricing core makes the same call and then wants a last
 * trade, which a snapshot does not keep); null, and the market is counted as left out.
 */
export function marketProbability(m: TrackSnapshotMarket): number | null {
  const p = probabilityOf(m);
  if (p !== null) return p;
  if (m.yesBid === null || m.yesAsk === null) return null;
  if (m.yesAsk - m.yesBid > SPREAD_THRESHOLD) return null;
  const mid = midOf(m.yesBid, m.yesAsk);
  return mid === null ? null : clamp01(mid / DOLLAR);
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const resultsOf = (o: TrackOutcome): Map<string, 'yes' | 'no' | null> => new Map(o.markets.map((m) => [m.ticker, m.result]));

/**
 * The event's Brier score: the mean over its markets of (p - o)^2. Null unless every market of Kalshi's outcome is in the snapshot,
 * and every market has a price and a result: a partial mean would flatter the event.
 */
function brierOf(markets: readonly TrackSnapshotMarket[], outcome: TrackOutcome, results: ReadonlyMap<string, 'yes' | 'no' | null>): number | null {
  if (markets.length === 0) return null;
  const inSnapshot = new Set(markets.map((m) => m.ticker));
  if (outcome.markets.some((m) => !inSnapshot.has(m.ticker) || m.result === null)) return null;
  let sum = 0;
  for (const m of markets) {
    const result = results.get(m.ticker) ?? null;
    const p = marketProbability(m);
    if (result === null || p === null) return null;
    sum += (p - (result === 'yes' ? 1 : 0)) ** 2;
  }
  return sum / markets.length;
}

/** The event's log score: -ln of the probability of the bin the outcome landed in, kept inside [0.001, 0.999]. */
const logOf = (located: OutcomeBin): number => -Math.log(Math.min(LOG_CLAMP_HIGH, Math.max(LOG_CLAMP_LOW, located.mass)));

// ---- The view -------------------------------------------------------------------------------------------------------------------

/**
 * Whether the settled value is in the middle 68%; null when an open tail's edge makes it impossible to say (see `TrackEventRow.inside68`).
 *
 * A quantile in an open tail is only the tail's edge, and which way the true quantile lies from the edge depends on the tail:
 *  - the 16% point in the "below" tail is at or under its edge, so a value at or over the edge is surely not under it, and one under
 *    the edge could be either side;
 *  - the 16% point in the "above" tail is at or over its edge, so a value under the edge is surely under it (outside), and one at or
 *    over the edge could be either side;
 *  - the 84% point mirrors these: in the "above" tail a value at or under the edge is surely not over it, and one over it could be
 *    either; in the "below" tail a value over the edge is surely over it (outside), and one at or under it could be either.
 */
function insideMiddle(low: Quantile, high: Quantile, value: number): boolean | null {
  let undetermined = false;
  if (low.tail === null) {
    if (value < low.value) return false;
  } else if (low.tail === 'below') {
    if (value < low.value) undetermined = true;
  } else if (value < low.value) {
    return false;
  } else {
    undetermined = true;
  }
  if (high.tail === null) {
    if (value > high.value) return false;
  } else if (high.tail === 'above') {
    if (value > high.value) undetermined = true;
  } else if (value > high.value) {
    return false;
  } else {
    undetermined = true;
  }
  return undetermined ? null : true;
}

/** One snapshot per event: the one with the latest close; on a tie, an observed one, then the later taken. The order the rows came in never matters. */
function latestPerEvent(snapshots: readonly TrackSnapshot[]): TrackSnapshot[] {
  const later = (a: TrackSnapshot, b: TrackSnapshot): boolean =>
    a.closeTs !== b.closeTs ? a.closeTs > b.closeTs : a.observed !== b.observed ? a.observed : a.takenTs > b.takenTs;
  const latest = new Map<string, TrackSnapshot>();
  for (const s of snapshots) {
    const prev = latest.get(s.eventTicker);
    if (prev === undefined || later(s, prev)) latest.set(s.eventTicker, s);
  }
  return [...latest.values()];
}

function distributionOf(bins: DistributionBin[] | null): DistributionShape | null {
  return bins === null ? null : buildDistribution(bins);
}

/**
 * The track record at one horizon, from the series' snapshots and the settled outcomes (see the file's comment for what counts).
 * One snapshot per event: the store's key is (event, horizon, close), so the same event twice at one horizon means its close moved,
 * and only the snapshot with the latest close counts; the others are `counts.duplicates`.
 */
export function trackRecord(snapshots: readonly TrackSnapshot[], outcomes: readonly TrackOutcome[], horizonSec: number): TrackRecordView {
  const settled = settledByEvent(outcomes);
  const atHorizon = snapshots.filter((s) => s.horizonSec === horizonSec);
  const kept = latestPerEvent(atHorizon);

  const counts: TrackCounts = {
    total: atHorizon.length,
    duplicates: atHorizon.length - kept.length,
    observed: 0,
    notObserved: { closed: 0, readFailed: 0, unknown: 0 },
    observedUnsettled: 0,
    settled: 0,
    withDistribution: 0,
    entered: { pit: 0, widthRatio: 0, reliabilityEvents: 0, reliabilityMarkets: 0, brier: 0, log: 0 },
  };

  const used: { snap: TrackSnapshot; outcome: TrackOutcome }[] = [];
  for (const s of kept) {
    if (!s.observed) {
      if (s.notObservedReason === 'closed') counts.notObserved.closed += 1;
      else if (s.notObservedReason === 'read-failed') counts.notObserved.readFailed += 1;
      else counts.notObserved.unknown += 1;
      continue;
    }
    counts.observed += 1;
    const outcome = settled.get(s.eventTicker);
    if (!outcome) {
      counts.observedUnsettled += 1;
      continue;
    }
    counts.settled += 1;
    used.push({ snap: s, outcome });
  }
  // Newest close first; the ticker breaks a tie so that the order never depends on how the rows came.
  used.sort((a, b) => b.snap.closeTs - a.snap.closeTs || a.snap.eventTicker.localeCompare(b.snap.eventTicker));

  const events: TrackEventRow[] = [];
  const inside68 = { inside: 0, outside: 0, undetermined: 0 };
  const pitBins = new Array<number>(PIT_BINS).fill(0);
  const ratios: { eventTicker: string; ratio: number }[] = [];
  let zeroWidth = 0;
  let openTail = 0;
  let pitUnlocated = 0;
  const sums = new Array<number>(RELIABILITY_BUCKETS).fill(0);
  const hits = new Array<number>(RELIABILITY_BUCKETS).fill(0);
  const bucketCounts = new Array<number>(RELIABILITY_BUCKETS).fill(0);
  let reliabilityEvents = 0;
  let skippedNoPrice = 0;
  let skippedNoResult = 0;
  const briers: number[] = [];
  const logs: number[] = [];

  for (const { snap, outcome } of used) {
    const value = finiteOrNull(outcome.settledValue);
    const shape = distributionOf(snap.distribution);
    if (shape) counts.withDistribution += 1;
    const range = shape ? { median: shape.median, low: shape.low68, high: shape.high68 } : null;
    const inside = range && value !== null ? insideMiddle(range.low, range.high, value) : null;
    if (inside === true) inside68.inside += 1;
    else if (inside === false) inside68.outside += 1;
    else inside68.undetermined += 1;
    events.push({ eventTicker: snap.eventTicker, closeTs: snap.closeTs, settledValue: value, range, inside68: inside });

    const results = resultsOf(outcome);

    // The PIT and the log score need the distribution and the bin the results say the outcome landed in.
    if (shape) {
      const located = locateOutcome(shape, snap.markets, results);
      if (located === null) {
        pitUnlocated += 1;
      } else {
        pitBins[pitBin(pitOf(located, pitDraw(snap.eventTicker, snap.horizonSec)))]! += 1;
        counts.entered.pit += 1;
        logs.push(logOf(located));
      }
    }

    // The width ratio measures distance, so it needs the distribution and the settled value.
    if (shape && range && value !== null) {
      const half = (range.high.value - range.low.value) / 2;
      if (range.low.tail !== null || range.high.tail !== null) openTail += 1;
      else if (!(half > 0)) zeroWidth += 1;
      else ratios.push({ eventTicker: snap.eventTicker, ratio: Math.abs(value - range.median.value) / half });
    }

    // Reliability and the Brier score need every market's price and result, not the distribution.
    let marketsHere = 0;
    for (const m of snap.markets) {
      const result = results.get(m.ticker) ?? null;
      if (result === null) {
        skippedNoResult += 1;
        continue;
      }
      const price = marketProbability(m);
      if (price === null) {
        skippedNoPrice += 1;
        continue;
      }
      const bucket = Math.min(RELIABILITY_BUCKETS - 1, Math.floor(price * RELIABILITY_BUCKETS + EDGE_SLACK));
      bucketCounts[bucket]! += 1;
      sums[bucket]! += price;
      if (result === 'yes') hits[bucket]! += 1;
      marketsHere += 1;
    }
    if (marketsHere > 0) reliabilityEvents += 1;
    counts.entered.reliabilityMarkets += marketsHere;

    const brier = brierOf(snap.markets, outcome, results);
    if (brier !== null) briers.push(brier);
  }
  counts.entered.reliabilityEvents = reliabilityEvents;
  counts.entered.widthRatio = ratios.length;
  counts.entered.brier = briers.length;
  counts.entered.log = logs.length;

  const ratioValues = ratios.map((r) => r.ratio);
  return {
    horizonSec,
    events,
    inside68,
    pit: { bins: pitBins, count: counts.entered.pit, unlocated: pitUnlocated },
    widthRatio: { ratios, count: ratios.length, mean: mean(ratioValues), median: median(ratioValues), zeroWidth, openTail },
    reliability: {
      buckets: bucketCounts.map((count, i) => ({
        lo: i / RELIABILITY_BUCKETS,
        hi: (i + 1) / RELIABILITY_BUCKETS,
        count,
        meanPrice: count === 0 ? null : sums[i]! / count,
        hitRate: count === 0 ? null : hits[i]! / count,
      })),
      markets: counts.entered.reliabilityMarkets,
      events: reliabilityEvents,
      skippedNoPrice,
      skippedNoResult,
    },
    brier: { mean: mean(briers), count: briers.length, skipped: used.length - briers.length },
    log: { mean: mean(logs), count: logs.length, skipped: used.length - logs.length },
    counts,
  };
}
