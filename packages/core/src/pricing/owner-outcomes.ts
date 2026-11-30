/**
 * The owner's own probabilities, turned into one probability per outcome of a payoff preview.
 *
 * The owner types a value per market, in tenths of a percent (0 to 1000). improvedbroccoli never rescales them. On a bracket event each
 * outcome is one market, so its probability is that market's value / 1000, and their sum is reported for the screen to flag when
 * it isn't 1000. On a threshold event (a ladder) the markets' YES ranges are nested, and the value typed on each is the
 * probability of its whole range, so an outcome's probability is the difference between the smallest range holding it and the
 * next smaller one, and an outcome in no range gets what the largest range leaves (1 minus its value). The ranges are put in
 * order from the outcomes' `yes` lists, not from strikes: a market whose held outcomes contain another's is the larger range.
 *
 * Nothing is tolerated: values are integers in tenths, so every comparison and difference is made in tenths and divided by 1000
 * once, at the end. A missing value withholds the result (`no-probability`), then a value that is not an integer or outside 0 to 1000
 * (`input-invalid`), then a range whose value is below that of a smaller range inside it (`out-of-order`). Markets whose `yes`
 * lists are not nested, an outcome of a bracket event without exactly one market, and on a ladder an outcome naming a market
 * that isn't in `markets` or a market that holds no outcome, are `input-invalid`.
 *
 * Pure: everything is passed in.
 */

import type { Outcome } from './threshold';

export type OwnerOutcomes =
  /** One probability per outcome, in the outcomes' order. `sumTenths` only on a bracket event, flagged by the screen when it isn't 1000. */
  | { kind: 'value'; probabilities: number[]; sumTenths: number | null }
  | { kind: 'withheld'; reason: 'no-probability' | 'out-of-order' | 'input-invalid' };

export interface OwnerOutcomesInput {
  outcomes: readonly Outcome[];
  kind: 'bracket' | 'threshold';
  /** The owner's values, tenths of a percent (0 to 1000), by ticker; the preview's markets only. */
  owner: ReadonlyMap<string, number>;
  /** The markets in the preview, by ticker (the ones the outcomes' `yes` lists draw on). */
  markets: readonly string[];
}

const FULL = 1000;

export function ownerOutcomeProbabilities(input: OwnerOutcomesInput): OwnerOutcomes {
  return input.kind === 'bracket' ? bracket(input) : threshold(input);
}

/**
 * The owner's outcome probabilities once their file has been read; until then (`loading` or `failed`) the store hands out no values,
 * so "no probability" would be false and the view is withheld as `owner-not-read` instead.
 */
export function ownerOutcomeProbabilitiesWhenRead(state: 'loading' | 'ready' | 'failed', input: OwnerOutcomesInput): OwnerOutcomes | { kind: 'withheld'; reason: 'owner-not-read' } {
  return state === 'ready' ? ownerOutcomeProbabilities(input) : { kind: 'withheld', reason: 'owner-not-read' };
}

function withheld(reason: 'no-probability' | 'out-of-order' | 'input-invalid'): OwnerOutcomes {
  return { kind: 'withheld', reason };
}

/** The values of these tickers, or the reason one can't be used: a missing one first, then one that isn't an integer from 0 to 1000. */
function valuesOf(owner: ReadonlyMap<string, number>, tickers: readonly string[]): number[] | 'no-probability' | 'input-invalid' {
  const values: number[] = [];
  for (const t of tickers) {
    const v = owner.get(t);
    if (v === undefined) return 'no-probability';
    values.push(v);
  }
  if (values.some((v) => typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > FULL)) return 'input-invalid';
  return values;
}

function bracket(input: OwnerOutcomesInput): OwnerOutcomes {
  const tickers: string[] = [];
  for (const o of input.outcomes) {
    const [ticker] = o.yes;
    if (o.yes.length !== 1 || ticker === undefined) return withheld('input-invalid');
    tickers.push(ticker);
  }
  const values = valuesOf(input.owner, tickers);
  if (typeof values === 'string') return withheld(values);
  const sumTenths = values.reduce((a, b) => a + b, 0);
  return { kind: 'value', probabilities: values.map((v) => v / FULL), sumTenths };
}

/** One range of the ladder: the outcomes it holds (by index), and the owner's value for it. */
interface Rung {
  held: number[];
  value: number;
}

function threshold(input: OwnerOutcomesInput): OwnerOutcomes {
  if (input.markets.length === 0) return withheld('input-invalid');
  const values = valuesOf(input.owner, input.markets);
  if (typeof values === 'string') return withheld(values);

  // The markets and the outcomes must describe the same ladder: every ticker an outcome names is a market, and every market holds an outcome.
  const known = new Set(input.markets);
  if (input.outcomes.some((o) => o.yes.some((t) => !known.has(t)))) return withheld('input-invalid');
  const named = new Set(input.outcomes.flatMap((o) => o.yes));
  if (input.markets.some((t) => !named.has(t))) return withheld('input-invalid');

  // Each market's range, as the outcomes it holds; markets holding the same outcomes are one range and must agree.
  const rungs: Rung[] = [];
  for (const [i, ticker] of input.markets.entries()) {
    const held: number[] = [];
    input.outcomes.forEach((o, j) => {
      if (o.yes.includes(ticker)) held.push(j);
    });
    const value = values[i] as number;
    const same = rungs.find((r) => r.held.length === held.length && r.held.every((j, k) => j === held[k]));
    if (same === undefined) rungs.push({ held, value });
    else if (same.value !== value) return withheld('out-of-order');
  }

  // Smallest range first; each must lie inside the next, or the markets aren't a ladder.
  rungs.sort((a, b) => a.held.length - b.held.length);
  for (let k = 1; k < rungs.length; k++) {
    const smaller = (rungs[k - 1] as Rung).held;
    const larger = new Set((rungs[k] as Rung).held);
    if (!smaller.every((j) => larger.has(j))) return withheld('input-invalid');
  }
  // A larger range can't be less likely than the one inside it.
  for (let k = 1; k < rungs.length; k++) {
    if ((rungs[k] as Rung).value < (rungs[k - 1] as Rung).value) return withheld('out-of-order');
  }

  const top = (rungs[rungs.length - 1] as Rung).value;
  const probabilities = input.outcomes.map((_, j) => {
    const k = rungs.findIndex((r) => r.held.includes(j));
    if (k < 0) return (FULL - top) / FULL;
    const below = k > 0 ? (rungs[k - 1] as Rung).value : 0;
    return ((rungs[k] as Rung).value - below) / FULL;
  });
  return { kind: 'value', probabilities, sumTenths: null };
}
