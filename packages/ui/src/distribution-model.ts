/**
 * The maths behind the ladder's distribution drawing, with no drawing in it: the 50 quantile dots, the cumulative curve,
 * the median and the middle 68%, and the mean when it can be told. `DistributionView.tsx` only places what is worked out here.
 *
 * Two assumptions, both the plainest that need no model:
 *  - inside a closed bin the bin's probability is spread evenly, so a quantile there is found by linear interpolation;
 *  - an open tail (no lower or no upper bound) has no shape at all, so a quantile that falls in one is put at the tail's edge and
 *    flagged, and the view labels it ("below 70") instead of pretending to know where in the tail the value is.
 */
import type { DistributionBin } from '@improvedbroccoli/protocol';

/** How many dots the quantile dot plot has. */
export const DOT_COUNT = 50;

/** The open tails may hold this much probability, together, for the mean to be shown: their edges stand in for the unknown values. */
export const MEAN_TAIL_LIMIT = 0.02;

/** The middle 68%: one standard deviation either side of the median, for a normal distribution. */
const LOW_68 = 0.16;
const HIGH_68 = 0.84;

/** A quantile of the distribution: the value at cumulative probability `p`, flagged when it fell in an open tail and so sits at that tail's edge. */
export interface Quantile {
  p: number;
  value: number;
  tail: 'below' | 'above' | null;
}

export interface CurvePoint {
  x: number;
  /** Cumulative probability, 0 to 1. */
  cum: number;
}

export interface DistributionShape {
  /** The bins as they were used: in ascending order, with `p` clamped at 0 and scaled to add up to 1. */
  bins: DistributionBin[];
  /**
   * What the probabilities as sent added up to (every bin, before any was dropped or clamped) when that was not already 1 within a
   * rounding error of 1e-6; null otherwise. The view says so whenever it is set, so that no change to the numbers is hidden.
   */
  rescaledFrom: number | null;
  /** How many bins open at both ends and carrying probability were left out: they say nothing about where their mass is. */
  droppedBins: number;
  /** How many bins had a probability that is not a number or is negative, and were counted as 0. */
  coercedBins: number;
  /** The lowest and highest finite edge: the span the value axis has to cover. */
  min: number;
  max: number;
  /** `DOT_COUNT` quantiles, at (i + 0.5) / DOT_COUNT, ascending. */
  dots: Quantile[];
  /** The step curve of the cumulative probability. A tail's mass is a vertical step at its edge, as it is in the dots. */
  curve: CurvePoint[];
  median: Quantile;
  /** The quantiles at 16% and 84%. */
  low68: Quantile;
  high68: Quantile;
  /** The probability in the two open tails together. */
  openTailMass: number;
  /** The mean, by taking each open tail's mass at its edge, so it is only ever approximate; null when the tails hold too much for that. */
  mean: { value: number; approximate: true } | null;
  /** Why there is no mean ("the open-ended outcomes hold 12%": the outcomes with no limit at one end, "or below" and "or above"); null when there is one. */
  meanNote: string | null;
}

const isOpen = (b: DistributionBin): boolean => b.lo === null || b.hi === null;

const validP = (p: number): boolean => Number.isFinite(p) && p >= 0;

/** The order of bins along the axis: by lower edge (an open lower end is first), then by upper edge (an open upper end is last). */
const byPlace = (a: DistributionBin, b: DistributionBin): number => (a.lo ?? -Infinity) - (b.lo ?? -Infinity) || (a.hi ?? Infinity) - (b.hi ?? Infinity) || 0;

/**
 * Works out the shape, or null when there is nothing to place: no bins, no probability, or no bin with a finite edge (`noShapeText`
 * says which).
 *
 * The probabilities are scaled to add up to 1 here, whatever the caller sends: the dots are 50 equal shares, so a total of 0.97 would
 * push the last dots out past the end of the bins. Negative or not-a-number values count as 0. The bins are put in ascending order, since
 * the quantiles and the curve walk them in order. `rescaledFrom`, `droppedBins` and `coercedBins` say what was changed on the way, and
 * `rescaledFrom` is the total as sent, before anything was dropped or clamped.
 */
export function buildDistribution(input: readonly DistributionBin[]): DistributionShape | null {
  const sent = input.reduce((sum, b) => sum + (Number.isFinite(b.p) ? b.p : 0), 0);
  const coercedBins = input.filter((b) => !validP(b.p)).length;
  const droppedBins = input.filter((b) => b.lo === null && b.hi === null && validP(b.p) && b.p > 0).length;
  // A bin open at both ends says nothing about where its mass is, so it can't be placed and is left out (the rest is scaled to 1).
  const clamped = input
    .filter((b) => b.lo !== null || b.hi !== null)
    .map((b) => ({ lo: b.lo, hi: b.hi, p: validP(b.p) ? b.p : 0 }))
    .sort(byPlace);
  const total = clamped.reduce((sum, b) => sum + b.p, 0);
  if (clamped.length === 0 || total <= 0) return null;
  const edges = clamped.flatMap((b) => [b.lo, b.hi]).filter((v): v is number => v !== null);
  if (edges.length === 0) return null;

  const rescaledFrom = Math.abs(sent - 1) > 1e-6 ? sent : null;
  const bins = clamped.map((b) => ({ ...b, p: b.p / total }));

  const dots = Array.from({ length: DOT_COUNT }, (_, i) => quantileAt(bins, (i + 0.5) / DOT_COUNT));
  const openTailMass = bins.filter(isOpen).reduce((sum, b) => sum + b.p, 0);
  const { mean, meanNote } = meanOf(bins, openTailMass);

  return {
    bins,
    rescaledFrom,
    droppedBins,
    coercedBins,
    min: Math.min(...edges),
    max: Math.max(...edges),
    dots,
    curve: curveOf(bins),
    median: quantileAt(bins, 0.5),
    low68: quantileAt(bins, LOW_68),
    high68: quantileAt(bins, HIGH_68),
    openTailMass,
    mean,
    meanNote,
  };
}

/** Why there is no shape to draw, in words for the view: nothing sent, no bin with a bound that holds probability, or no probability at all. */
export function noShapeText(input: readonly DistributionBin[]): string {
  if (input.length === 0) return 'there are no ranges to draw';
  const bounded = input.filter((b) => b.lo !== null || b.hi !== null);
  const massOnBounded = bounded.some((b) => validP(b.p) && b.p > 0);
  if (!massOnBounded && bounded.length > 0 && !input.some((b) => b.lo === null && b.hi === null && validP(b.p) && b.p > 0)) return 'the ranges carry no probability to draw';
  return 'the ranges have no numeric bounds to draw';
}

/** The value at cumulative probability `p` (0 to 1, exclusive of the very ends), for bins that add up to 1. */
export function quantileAt(bins: readonly DistributionBin[], p: number): Quantile {
  let cum = 0;
  let lastReached: DistributionBin | undefined;
  for (const b of bins) {
    if (b.p <= 0) continue;
    lastReached = b;
    // A rounding error in the running total must not push a quantile into the next bin, hence the margin.
    if (p <= cum + b.p + 1e-12) return { p, ...placeIn(b, (p - cum) / b.p) };
    cum += b.p;
  }
  // Only reached when `p` is above the total by more than rounding allows (not for a valid call): the top of the last bin with any mass.
  return { p, ...placeIn(lastReached!, 1) };
}

/** Where a fraction `f` (0 to 1) of the way through the bin's mass lies: interpolated in a closed bin, at the edge of an open one. */
function placeIn(b: DistributionBin, f: number): Pick<Quantile, 'value' | 'tail'> {
  if (b.lo === null) return { value: b.hi!, tail: 'below' }; // `buildDistribution` leaves out a bin open at both ends
  if (b.hi === null) return { value: b.lo, tail: 'above' };
  return { value: b.lo + Math.min(1, Math.max(0, f)) * (b.hi - b.lo), tail: null };
}

function curveOf(bins: readonly DistributionBin[]): CurvePoint[] {
  const pts: CurvePoint[] = [];
  let cum = 0;
  for (const b of bins) {
    if (b.lo === null && b.hi !== null) {
      if (b.p > 0) pts.push({ x: b.hi, cum: 0 }, { x: b.hi, cum: b.p });
      cum += b.p;
    } else if (b.hi === null && b.lo !== null) {
      if (b.p > 0) pts.push({ x: b.lo, cum }, { x: b.lo, cum: cum + b.p });
      cum += b.p;
    } else if (b.lo !== null && b.hi !== null) {
      pts.push({ x: b.lo, cum });
      cum += b.p;
      pts.push({ x: b.hi, cum });
    }
  }
  // Bins that touch share an edge, and so repeat a point; a rounding error in the last is closed to exactly 1.
  const out = pts.filter((pt, i) => i === 0 || pt.x !== pts[i - 1]!.x || Math.abs(pt.cum - pts[i - 1]!.cum) > 1e-12);
  const last = out[out.length - 1];
  if (last && Math.abs(last.cum - 1) < 1e-9) last.cum = 1;
  return out;
}

/** The slack on the limit: tails of 1.2% and 0.8% add up to 2% only to within a rounding error of the division, and must be on the same side as 2%. */
const MEAN_TAIL_SLACK = 1e-9;

function meanOf(bins: readonly DistributionBin[], openTailMass: number): Pick<DistributionShape, 'mean' | 'meanNote'> {
  if (openTailMass >= MEAN_TAIL_LIMIT - MEAN_TAIL_SLACK) return { mean: null, meanNote: `the open-ended outcomes hold ${percentText(openTailMass)}` };
  let value = 0;
  for (const b of bins) {
    if (b.p <= 0) continue;
    // An open tail's edge stands in for its unknown values: that is the "approximate" in the label, and why the limit is small.
    const at = b.lo === null ? b.hi! : b.hi === null ? b.lo : (b.lo + b.hi) / 2;
    value += b.p * at;
  }
  return { mean: { value, approximate: true }, meanNote: null };
}

/** A probability as a percentage for a note: one decimal under 10%, none from there. */
export function percentText(p: number): string {
  const pct = p * 100;
  return `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

/**
 * What the probabilities added up to, as a percentage with enough digits to tell it from 100%: a total of 1.000002 is "100.0002%", not
 * "100%" (which would make the note say it scaled 100% to 100%).
 */
export function totalText(total: number): string {
  const off = Math.abs(total - 1) * 100;
  const digits = off > 0 ? Math.min(8, Math.max(2, Math.ceil(-Math.log10(off)) + 1)) : 2;
  return `${+(total * 100).toFixed(digits)}%`;
}

/** The expected range (the middle 68%) as written: "70 to 80", and where both ends fall in the same open tail, that tail alone ("beyond 80", "below 70"), not "above 80 to above 80". */
export function moveText(low: Quantile, high: Quantile): string {
  if (low.tail !== null && low.tail === high.tail && low.value === high.value) return low.tail === 'below' ? `below ${valueText(low.value)}` : `beyond ${valueText(low.value)}`;
  return `${quantileText(low)} to ${quantileText(high)}`;
}

/** The notes under the header: every way the numbers drawn differ from the numbers sent, so that the view never hides a change to them. */
export function shapeNotes(shape: Pick<DistributionShape, 'rescaledFrom' | 'droppedBins' | 'coercedBins'>): string[] {
  const notes: string[] = [];
  if (shape.rescaledFrom !== null) notes.push(`probabilities added to ${totalText(shape.rescaledFrom)}, scaled to 100%`);
  if (shape.droppedBins > 0) notes.push(`${shape.droppedBins === 1 ? '1 range' : `${shape.droppedBins} ranges`} open at both ends left out`);
  if (shape.coercedBins > 0) notes.push(`${shape.coercedBins === 1 ? '1 range' : `${shape.coercedBins} ranges`} with a negative or missing probability counted as 0`);
  return notes;
}

/** A value on the axis, as written in the note and the labels: at most two decimals, thousands separated, no trailing zeros. */
export function valueText(v: number): string {
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** The label of a quantile that fell in an open tail ("below 70"); a plain value otherwise. */
export function quantileText(q: Quantile): string {
  if (q.tail === 'below') return `below ${valueText(q.value)}`;
  if (q.tail === 'above') return `above ${valueText(q.value)}`;
  return valueText(q.value);
}

/** About `count` round values from `min` to `max` (1, 2, 5 times a power of ten), for the axis' ticks; at least `[min]` when the span is nothing. */
export function niceTicks(min: number, max: number, count: number): number[] {
  const span = max - min;
  if (!(span > 0) || count < 1) return [min];
  const rough = span / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= rough)!;
  const ticks: number[] = [];
  for (let t = Math.ceil(min / step) * step; t <= max + step * 1e-9; t += step) ticks.push(+t.toPrecision(12));
  return ticks;
}

export interface StackedDots {
  /** Each dot's row, 0 at the baseline, in the order the x values came. */
  rows: number[];
  /** The radius that lets the tallest column fit in the height given, or the smallest radius when none does. */
  radius: number;
  /** False for a dot that is in a row past what the height holds: the column is capped there (see `stackDots`) and the dot is not drawn. */
  shown: boolean[];
  /** How many dots are not shown. */
  hidden: number;
}

/** The smallest a dot gets before a tall column is capped instead of shrunk further. */
export const MIN_DOT_RADIUS = 0.8;

/**
 * Where the dots sit above the baseline: a dot goes in the lowest row where the previous dot is at least a diameter away, so dots
 * at the same value (a tail's) stack in a column and a spread-out distribution is a single row. `xs` are pixel positions, ascending.
 *
 * The dots shrink to keep the tallest column inside `height`. When even the smallest dot (`MIN_DOT_RADIUS`) can't, the column is capped
 * at the rows that fit (at least one) and the dots above are `shown: false`, counted in `hidden`, so that nothing is drawn above the
 * strip: over the curve and its labels, or off the top of the panel.
 */
export function stackDots(xs: readonly number[], height: number, maxRadius = 5): StackedDots {
  let radius = maxRadius;
  for (;;) {
    const gap = radius * 2 + 1;
    const lastX: number[] = [];
    const rows = xs.map((x) => {
      let row = 0;
      while (lastX[row] !== undefined && x - lastX[row]! < gap) row += 1;
      lastX[row] = x;
      return row;
    });
    const tallest = rows.reduce((m, r) => Math.max(m, r + 1), 0);
    if (tallest * gap <= height) return { rows, radius, shown: rows.map(() => true), hidden: 0 };
    if (radius <= MIN_DOT_RADIUS) {
      const maxRows = Math.max(1, Math.floor(height / gap));
      const shown = rows.map((r) => r < maxRows);
      return { rows, radius, shown, hidden: shown.filter((v) => !v).length };
    }
    radius = Math.max(MIN_DOT_RADIUS, radius - 0.5);
  }
}
