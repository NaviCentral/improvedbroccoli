/**
 * An event's distribution as plain bins: from a proven bracket event's fair probabilities and the markets'
 * bounds, or from a threshold ladder's distribution. Pure.
 *
 * The bins carry their bounds as numbers in the strikes' own units (a temperature, a price). That is for drawing, not for pricing:
 * the exact decimals stay in the pricing core's own results, and nothing here is compared for equality. The shape is the
 * protocol's `DistributionBin`, written out so the pricing core doesn't import the protocol.
 */
import { compareExact } from '../kalshi/decimal';
import { strikeBounds, type Bound, type StrikeFields } from './bounds';
import type { Distribution } from './threshold';

/** One bin: the outcome's value lies between `lo` and `hi` with probability `p`. A null end is an open tail. */
export interface ValueBin {
  lo: number | null;
  hi: number | null;
  p: number;
}

/** A bound's text as a number, or undefined when it isn't a finite one (a bound improvedbroccoli can't draw). */
function asNumber(text: string): number | undefined {
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

/** Lower ends along the line: an open end first, then by value. Exact, so two strikes that differ by a hair still order. */
function compareLower(a: Bound | null, b: Bound | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
  return compareExact(a.value, b.value);
}

/** Upper ends along the line: by value, an open end last. */
function compareUpper(a: Bound | null, b: Bound | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return compareExact(a.value, b.value);
}

/**
 * A proven bracket event's bins: one per market, in ascending order, with `probability` its fair YES probability. The proof says
 * the ranges split the line with no gap or overlap, so ordering by lower end then upper end is the order along the line. Null when
 * a market has no numeric bounds, or a bound that isn't a finite number (the caller says why); the proof checked these, so that
 * means the inputs disagree with it.
 */
export function bracketBins(markets: ReadonlyArray<StrikeFields & { probability: number }>): ValueBin[] | null {
  const ranged: Array<{ lower: Bound | null; upper: Bound | null; p: number }> = [];
  for (const m of markets) {
    const range = strikeBounds(m);
    if (range === null) return null;
    ranged.push({ lower: range.lower, upper: range.upper, p: m.probability });
  }
  ranged.sort((a, b) => compareLower(a.lower, b.lower) || compareUpper(a.upper, b.upper));
  const bins: ValueBin[] = [];
  for (const r of ranged) {
    const lo = r.lower === null ? null : asNumber(r.lower.text);
    const hi = r.upper === null ? null : asNumber(r.upper.text);
    if (lo === undefined || hi === undefined) return null;
    bins.push({ lo, hi, p: r.p });
  }
  return bins;
}

/**
 * A threshold ladder's bins, from its distribution, in ascending order. A bin that holds no value (the one between two duplicate
 * markets) is left out: it has no width to draw and its probability is 0. Null when a bound isn't a finite number.
 */
export function thresholdBins(distribution: Distribution): ValueBin[] | null {
  const bins: ValueBin[] = [];
  for (const b of distribution.bins) {
    if (b.empty) continue;
    const lo = b.range.lower === null ? null : asNumber(b.range.lower.value);
    const hi = b.range.upper === null ? null : asNumber(b.range.upper.value);
    if (lo === undefined || hi === undefined) return null;
    bins.push({ lo, hi, p: b.probability });
  }
  return bins;
}

/**
 * A market's own floor and cap as numbers, for ordering a ladder's rows: null for an open end, and both null when the market has no
 * numeric bounds, or when either bound's text isn't a finite number (unreadable is never read as an open tail, so the page can tell
 * the two apart by the market's other fields; reading just the bad end as null would show a one-sided range as an open tail).
 */
export function strikeEnds(m: StrikeFields): { lo: number | null; hi: number | null } {
  const range = strikeBounds(m);
  if (range === null) return { lo: null, hi: null };
  const lo = range.lower === null ? null : asNumber(range.lower.text);
  const hi = range.upper === null ? null : asNumber(range.upper.text);
  if (lo === undefined || hi === undefined) return { lo: null, hi: null };
  return { lo, hi };
}
