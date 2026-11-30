/**
 * The market's view of a payoff preview's outcomes: the
 * probability the market gives each outcome, so the panel can show the probability of a profit and the expected profit or
 * loss under it.
 *
 * On a proven bracket event each outcome is one market, and its probability is that market's fair YES probability by the
 * event's method. Under worst-case the power method's probabilities are used, as the distribution does, and
 * the result says `power`: worst-case's YES values need not sum to 1, which a distribution over outcomes must. On a threshold
 * event there are no fair probabilities (the event is never proven to cover every outcome), so an outcome's probability is
 * the sum of the reference distribution's bins that lie inside its range, labelled `reference` and with no method. Ends are
 * compared as exact decimals (`kalshi/decimal.ts`), inclusive ends included; a bin that overlaps an outcome without lying
 * inside it makes the outcome's probability unknowable (`bounds-unknown`), never an estimate.
 *
 * Pure: everything is passed in.
 */

import { compareExact, parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { FairMethod, FairProbabilities } from './fair';
import type { Bin, Distribution, Outcome, RangeEnd, ValueRange } from './threshold';
import type { Valued, WithheldReason } from './types';

export type OutcomeProbabilities =
  /** One probability per outcome, in the outcomes' order. `adjusted`: the distribution's own flag on a ladder (the fit changed a price), false on a bracket event. */
  | { kind: 'value'; source: 'fair' | 'reference'; method: FairMethod | null; probabilities: number[]; adjusted: boolean }
  | { kind: 'withheld'; reason: WithheldReason };

export interface OutcomeProbabilitiesInput {
  outcomes: readonly Outcome[];
  /** A proven bracket event's fair probabilities, or null on a threshold event. */
  fair: Valued<FairProbabilities> | null;
  /** A threshold event's distribution, or null on a bracket event. */
  distribution: Valued<Distribution> | null;
}

/**
 * Each outcome's probability under the market's view. A bracket event (`fair` given, whatever it holds) is read from its fair
 * probabilities; otherwise a threshold event (`distribution` given) from its bins; neither given is `not-proven`. A withheld
 * input passes its own reason on. Outcomes that don't match the input (a bracket outcome that isn't exactly one market, or a
 * market the fair numbers don't hold) give `input-invalid`.
 */
export function marketOutcomeProbabilities(input: OutcomeProbabilitiesInput): OutcomeProbabilities {
  if (input.fair !== null) return fromFair(input.outcomes, input.fair);
  if (input.distribution !== null) return fromDistribution(input.outcomes, input.distribution);
  return withheld('not-proven');
}

function fromFair(outcomes: readonly Outcome[], fair: Valued<FairProbabilities>): OutcomeProbabilities {
  if (fair.kind !== 'value') return withheld(fair.reason);
  const { method, markets, methods } = fair.value;
  // Worst-case's YES values needn't sum to 1; the power method's do.
  const worst = method === 'worst-case';
  const probabilities: number[] = [];
  for (const outcome of outcomes) {
    const ticker = outcome.yes.length === 1 ? outcome.yes[0] : undefined;
    const index = markets.findIndex((m) => m.ticker === ticker);
    const p = worst ? methods.power.probabilities[index] : markets[index]?.yes;
    if (ticker === undefined || index < 0 || p === undefined || !Number.isFinite(p)) return withheld('input-invalid');
    probabilities.push(p);
  }
  return { kind: 'value', source: 'fair', method: worst ? 'power' : method, probabilities, adjusted: false };
}

function fromDistribution(outcomes: readonly Outcome[], distribution: Valued<Distribution>): OutcomeProbabilities {
  if (distribution.kind !== 'value') return withheld(distribution.reason);
  const bins = exactBins(distribution.value.bins);
  const probabilities: number[] = [];
  for (const outcome of outcomes) {
    const range = exactRange(outcome.range);
    if (range === null || bins === null) return withheld('bounds-unknown');
    const { list, ordered } = bins;
    let sum = 0;
    // In order, the bins wholly below the outcome come first and those wholly above it last: the ones between are read alone.
    for (let k = ordered ? firstNotBelow(list, range) : 0; k < list.length; k++) {
      const bin = list[k]!;
      if (!overlaps(bin.range, range)) {
        if (ordered) break; // past the first bin not below the outcome, one that doesn't meet it lies above it, as do all after it
        continue;
      }
      if (!inside(bin.range, range)) return withheld('bounds-unknown');
      sum += bin.probability;
    }
    probabilities.push(sum);
  }
  return { kind: 'value', source: 'reference', method: null, probabilities, adjusted: distribution.value.adjusted };
}

/** A bin that holds a value, its range parsed. */
interface ExactBin {
  range: ExactRange;
  probability: number;
}

/**
 * A distribution's bins that hold a value, in order. `ordered`: each holds a value by its ends (`holdsValue`) and lies wholly below
 * the next, as a ladder's bins do from −∞ upward. Then the bins wholly below any range come first and those wholly above it last,
 * so `fromDistribution` searches for the first that isn't below; otherwise it reads every bin.
 */
interface ExactBins {
  list: readonly ExactBin[];
  ordered: boolean;
}

/**
 * The bins that hold a value, their ranges parsed, or null when one's end isn't an exact decimal. An empty bin holds no value, so
 * it belongs to no outcome and adds nothing. Parsed once per distribution and kept while it lives: a ladder's cards price hundreds
 * of small lines against the same bins each update (2026-11-26). A distribution's bins are never changed once made.
 */
const parsedBins = new WeakMap<readonly Bin[], ExactBins | null>();
function exactBins(bins: readonly Bin[]): ExactBins | null {
  const kept = parsedBins.get(bins);
  if (kept !== undefined) return kept;
  const list: ExactBin[] = [];
  for (const bin of bins) {
    if (bin.empty) continue;
    const range = exactRange(bin.range);
    if (range === null) {
      parsedBins.set(bins, null);
      return null;
    }
    list.push({ range, probability: bin.probability });
  }
  const parsed = { list, ordered: list.every((b, i) => holdsValue(b.range) && (i === 0 || entirelyBelow(list[i - 1]!.range, b.range))) };
  parsedBins.set(bins, parsed);
  return parsed;
}

/** The first of `bins` (in order) not wholly below `range`, or their count when all are. */
function firstNotBelow(bins: readonly ExactBin[], range: ExactRange): number {
  let lo = 0;
  let hi = bins.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entirelyBelow(bins[mid]!.range, range)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---- Exact ranges ---------------------------------------------------------------------------------------------------

interface ExactEnd {
  value: ExactDecimal;
  inclusive: boolean;
}

interface ExactRange {
  lower: ExactEnd | null;
  upper: ExactEnd | null;
}

/** A range with its ends parsed, or null when an end isn't an exact decimal. */
function exactRange(range: ValueRange): ExactRange | null {
  const lower = exactEnd(range.lower);
  const upper = exactEnd(range.upper);
  if (lower === undefined || upper === undefined) return null;
  return { lower, upper };
}

/** An end parsed; null for an open end; undefined when the text isn't an exact decimal. */
function exactEnd(end: RangeEnd | null): ExactEnd | null | undefined {
  if (end === null) return null;
  const value = parseExactDecimal(end.value);
  return value === null ? undefined : { value, inclusive: end.inclusive };
}

/** Whether the bin lies wholly inside the outcome's range: no value of the bin falls outside it. */
function inside(bin: ExactRange, outcome: ExactRange): boolean {
  if (outcome.lower !== null) {
    if (bin.lower === null) return false;
    const c = compareExact(bin.lower.value, outcome.lower.value);
    if (c < 0 || (c === 0 && bin.lower.inclusive && !outcome.lower.inclusive)) return false;
  }
  if (outcome.upper !== null) {
    if (bin.upper === null) return false;
    const c = compareExact(bin.upper.value, outcome.upper.value);
    if (c > 0 || (c === 0 && bin.upper.inclusive && !outcome.upper.inclusive)) return false;
  }
  return true;
}

/** Whether the range holds a value by its ends: an open end, a lower end below the upper, or one point both ends include. */
function holdsValue(r: ExactRange): boolean {
  if (r.lower === null || r.upper === null) return true;
  const c = compareExact(r.lower.value, r.upper.value);
  return c < 0 || (c === 0 && r.lower.inclusive && r.upper.inclusive);
}

/** Whether the two ranges share a value: neither lies wholly below the other. */
function overlaps(a: ExactRange, b: ExactRange): boolean {
  return !entirelyBelow(a, b) && !entirelyBelow(b, a);
}

/** Whether every value of `a` is below every value of `b`: a's upper end meets b's lower end without a shared point. */
function entirelyBelow(a: ExactRange, b: ExactRange): boolean {
  if (a.upper === null || b.lower === null) return false;
  const c = compareExact(a.upper.value, b.lower.value);
  return c < 0 || (c === 0 && !(a.upper.inclusive && b.lower.inclusive));
}

function withheld(reason: WithheldReason): OutcomeProbabilities {
  return { kind: 'withheld', reason };
}
