/**
 * The profit or loss of a set of legs on each outcome: what the legs
 * pay on an outcome, the settle (the payout less what they cost), the best and worst settle with its breakevens, the
 * probability of a profit and the expected settle under a set of probabilities, and the interest a long hold would earn.
 *
 * Units: money is in $0.000001 units, so one 0.01 contract that wins pays 10_000, and every payout, settle and cost is an
 * exact integer. Only the probabilities and the expected settle are floats. Quantities are in 0.01-contract units.
 *
 * Pure: the cost, the legs, the outcomes and the clock are all passed in. `profitOdds` is null when the counts differ or a
 * probability isn't a number in [0, 1], and `interestOnOrders` is null when the rate, a cost or the clock can't be used (or
 * no order counts). The other functions don't check their input: the caller passes legs and outcomes it already checked.
 */

import type { Outcome, RangeEnd, ValueRange } from './threshold';
import type { Side } from './value';

/** What one 0.01 contract pays when it wins, in money units ($1 per contract). */
const PAYS_PER_UNIT = 10_000;
const SECONDS_PER_DAY = 86_400;

/** A leg as the payoff sees it: a buy of YES or NO, its size in 0.01 contracts. Its price is already in the cost. */
export interface PayoffLeg {
  ticker: string;
  side: Side;
  quantity: number;
}

/** One outcome's result. */
export interface OutcomePayoff {
  range: ValueRange;
  yes: string[];
  /** Money units the legs pay on this outcome: Σ quantity × 10_000 over the legs that win here. */
  payout: number;
  /** payout − cost, money units. */
  settle: number;
}

/**
 * Each outcome's payout and settle, in the order given. A YES leg wins on an outcome when its ticker is among the markets
 * that resolve YES there; a NO leg wins when it isn't.
 */
export function outcomePayoffs(outcomes: readonly Outcome[], legs: readonly PayoffLeg[], cost: number): OutcomePayoff[] {
  return outcomes.map((o) => {
    let payout = 0;
    for (const leg of legs) {
      const inYes = o.yes.includes(leg.ticker);
      if (leg.side === 'yes' ? inYes : !inYes) payout += leg.quantity * PAYS_PER_UNIT;
    }
    return { range: o.range, yes: o.yes, payout, settle: payout - cost };
  });
}

export interface PayoffSummary {
  /** The largest settle; it may be zero or negative. */
  maxProfit: number;
  /** The smallest settle; it may be positive. */
  maxLoss: number;
  /**
   * Where the settle changes between a profit and not a profit (a settle of exactly 0 is not a profit), as the upper end of
   * the lower of the two neighbouring outcomes, in line order.
   */
  breakevens: RangeEnd[];
}

/** The best and worst settle, and the breakevens, of outcomes given in line order. With no outcomes, both are 0 and there are no breakevens. */
export function payoffSummary(payoffs: readonly OutcomePayoff[]): PayoffSummary {
  const breakevens: RangeEnd[] = [];
  if (payoffs.length === 0) return { maxProfit: 0, maxLoss: 0, breakevens };
  let maxProfit = -Infinity;
  let maxLoss = Infinity;
  payoffs.forEach((p, i) => {
    maxProfit = Math.max(maxProfit, p.settle);
    maxLoss = Math.min(maxLoss, p.settle);
    const next = payoffs[i + 1];
    const edge = p.range.upper;
    if (next !== undefined && edge !== null && p.settle > 0 !== next.settle > 0) breakevens.push(edge);
  });
  return { maxProfit, maxLoss, breakevens };
}

export interface ProfitOdds {
  /** The probability of a settle above 0. */
  pProfit: number;
  /** The probability-weighted settle, money units, a float. */
  expected: number;
  /** The sum of the probabilities as given: a value away from 1 shows a mis-sum. */
  total: number;
}

/** How far above 1 a summed probability may be and still be taken for rounding drift. */
const DRIFT = 1e-9;

/**
 * The probability of a profit and the expected settle, under one probability per outcome (same order). Null when the
 * counts differ or a probability isn't a number in [0, 1]. The probabilities are used as given, never rescaled. The
 * probability of a profit is held at 1 when its sum is above 1 by no more than rounding drift (1e-9); a real mis-sum is left
 * as it is, and `total` shows it.
 */
export function profitOdds(payoffs: readonly OutcomePayoff[], probabilities: readonly number[]): ProfitOdds | null {
  if (payoffs.length !== probabilities.length) return null;
  let pProfit = 0;
  let expected = 0;
  let total = 0;
  for (let i = 0; i < payoffs.length; i++) {
    const p = probabilities[i];
    const payoff = payoffs[i];
    if (p === undefined || payoff === undefined || !Number.isFinite(p) || p < 0 || p > 1) return null;
    total += p;
    if (payoff.settle > 0) pProfit += p;
    expected += p * payoff.settle;
  }
  if (pProfit > 1 && pProfit <= 1 + DRIFT) pProfit = 1;
  return { pProfit, expected, total };
}

/** A hold is long-dated, and its interest worth showing, when the market closes more than this many days away. */
export const LONG_DATED_DAYS = 30;

export interface InterestEstimate {
  /** Whole days to the close of the longest of the counted orders, rounded down. */
  days: number;
  /** Money units, summed over the counted orders, each rounded down. */
  amount: number;
}

/**
 * The interest the orders would earn to their markets' closes, summed per order: for each order that counts, ⌊cost × rate ×
 * days / 365⌋ with its days rounded down. An order counts when its close is more than `LONG_DATED_DAYS` days away, compared
 * in seconds, so 30 days and 1 second counts and exactly 30 days doesn't; an order with no close time, or one that isn't a
 * finite number, doesn't count. `days` is the longest of the counted orders. Null when no order counts, or when the rate,
 * a cost or the clock can't be used (not finite, or below 0 for the rate and the cost).
 */
export function interestOnOrders(
  orders: readonly { cost: number; closeTs: number | null }[],
  ratePerYear: number,
  nowSec: number,
): InterestEstimate | null {
  if (!Number.isFinite(nowSec) || !Number.isFinite(ratePerYear) || ratePerYear < 0) return null;
  let days = 0;
  let amount = 0;
  let counted = false;
  for (const order of orders) {
    if (!Number.isFinite(order.cost) || order.cost < 0) return null;
    const closeTs = order.closeTs;
    if (closeTs === null || !Number.isFinite(closeTs)) continue;
    if (closeTs - nowSec <= LONG_DATED_DAYS * SECONDS_PER_DAY) continue;
    const orderDays = Math.floor((closeTs - nowSec) / SECONDS_PER_DAY);
    counted = true;
    days = Math.max(days, orderDays);
    amount += Math.floor((order.cost * ratePerYear * orderDays) / 365);
  }
  return counted ? { days, amount } : null;
}
