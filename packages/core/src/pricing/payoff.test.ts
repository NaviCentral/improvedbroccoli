import { describe, expect, it } from 'vitest';
import type { Outcome } from './threshold';
import { interestOnOrders, LONG_DATED_DAYS, outcomePayoffs, payoffSummary, profitOdds, type OutcomePayoff, type PayoffLeg } from './payoff';

// Every value is invented. Money is in $0.000001 units: one 0.01 contract pays 10_000.

const R = (lower: string | null, upper: string | null) => ({
  lower: lower === null ? null : { value: lower, inclusive: true },
  upper: upper === null ? null : { value: upper, inclusive: false },
});
// A three-bracket line: A below 10, B from 10 to 20, C from 20 up. Exactly one market resolves YES on each.
const LINE: Outcome[] = [
  { range: R(null, '10'), yes: ['A'] },
  { range: R('10', '20'), yes: ['B'] },
  { range: R('20', null), yes: ['C'] },
];

describe('outcomePayoffs', () => {
  // YES on B, 200 (2 contracts), and NO on C, 100 (1 contract), costing 12_000 together.
  const legs: PayoffLeg[] = [
    { ticker: 'B', side: 'yes', quantity: 200 },
    { ticker: 'C', side: 'no', quantity: 100 },
  ];
  const payoffs = outcomePayoffs(LINE, legs, 12_000);

  it('pays each leg on the outcomes where it wins', () => {
    // A: NO on C wins, 100 × 10_000 = 1_000_000. B: both win, 200 × 10_000 + 1_000_000 = 3_000_000. C: neither.
    expect(payoffs.map((p) => p.payout)).toEqual([1_000_000, 3_000_000, 0]);
  });

  it('gives the settle as the payout less the cost', () => {
    expect(payoffs.map((p) => p.settle)).toEqual([988_000, 2_988_000, -12_000]);
  });

  it("keeps each outcome's range and markets, in order", () => {
    expect(payoffs.map((p) => p.yes)).toEqual([['A'], ['B'], ['C']]);
    expect(payoffs[1]?.range).toEqual(R('10', '20'));
  });

  it('pays on an outcome held by several markets, and on one held by none', () => {
    const outcomes: Outcome[] = [
      { range: R(null, '10'), yes: ['A', 'B'] },
      { range: R('10', null), yes: [] },
    ];
    // YES on A (100) and NO on B (100), costing 0: on the first only YES-A wins; on the second only NO-B wins.
    const two = outcomePayoffs(outcomes, [{ ticker: 'A', side: 'yes', quantity: 100 }, { ticker: 'B', side: 'no', quantity: 100 }], 0);
    expect(two.map((p) => p.payout)).toEqual([1_000_000, 1_000_000]);
    // YES on A and NO on A: exactly one wins on each outcome.
    const both = outcomePayoffs(outcomes, [{ ticker: 'A', side: 'yes', quantity: 300 }, { ticker: 'A', side: 'no', quantity: 100 }], 0);
    expect(both.map((p) => p.payout)).toEqual([3_000_000, 1_000_000]);
    // A YES leg never wins on an outcome held by none.
    expect(outcomePayoffs(outcomes, [{ ticker: 'A', side: 'yes', quantity: 100 }], 0)[1]?.payout).toBe(0);
  });

  it('pays nothing with no legs', () => {
    expect(outcomePayoffs(LINE, [], 0).map((p) => p.settle)).toEqual([0, 0, 0]);
  });
});

const P = (settles: number[]): OutcomePayoff[] =>
  settles.map((settle, i) => ({ range: { lower: null, upper: { value: String(i + 1), inclusive: false } }, yes: [], payout: settle, settle }));

describe('payoffSummary', () => {
  it('is 0 and 0 with no breakevens when there are no outcomes', () => {
    expect(payoffSummary([])).toEqual({ maxProfit: 0, maxLoss: 0, breakevens: [] });
  });

  it('gives the largest and smallest settle', () => {
    const s = payoffSummary(P([-50, 200, -50, 10]));
    expect(s.maxProfit).toBe(200);
    expect(s.maxLoss).toBe(-50);
  });

  it('allows a best settle at or below 0 and a worst above 0', () => {
    expect(payoffSummary(P([-5, -9])).maxProfit).toBe(-5);
    expect(payoffSummary(P([5, 9])).maxLoss).toBe(5);
  });

  it('has no breakeven when the sign never changes', () => {
    expect(payoffSummary(P([5, 9, 1])).breakevens).toEqual([]);
    expect(payoffSummary(P([-5, -9, 0])).breakevens).toEqual([]);
  });

  it("puts one breakeven at the lower outcome's upper end", () => {
    expect(payoffSummary(P([-5, -1, 7, 9])).breakevens).toEqual([{ value: '2', inclusive: false }]);
  });

  it('puts two breakevens where it goes into profit and out again', () => {
    expect(payoffSummary(P([-5, 7, 9, -1])).breakevens).toEqual([
      { value: '1', inclusive: false },
      { value: '3', inclusive: false },
    ]);
  });

  it('keeps an inclusive upper end as the breakeven as it is', () => {
    const payoffs: OutcomePayoff[] = [
      { range: { lower: null, upper: { value: '5', inclusive: true } }, yes: [], payout: -1, settle: -1 },
      { range: { lower: { value: '5', inclusive: false }, upper: null }, yes: [], payout: 4, settle: 4 },
    ];
    expect(payoffSummary(payoffs).breakevens).toEqual([{ value: '5', inclusive: true }]);
  });

  it('counts a settle of exactly 0 as not a profit', () => {
    expect(payoffSummary(P([0, 7])).breakevens).toEqual([{ value: '1', inclusive: false }]);
    expect(payoffSummary(P([7, 0])).breakevens).toEqual([{ value: '1', inclusive: false }]);
  });
});

describe('profitOdds', () => {
  const payoffs = P([-100, 300, 0]);

  it('sums the probability of the outcomes above 0 and weights the settles', () => {
    const odds = profitOdds(payoffs, [0.5, 0.25, 0.25]);
    expect(odds?.pProfit).toBeCloseTo(0.25, 12);
    expect(odds?.expected).toBeCloseTo(-50 + 75, 12);
  });

  it('adds the probabilities of every profitable outcome, not replacing', () => {
    expect(profitOdds(P([5, 6, -1]), [0.25, 0.5, 0.25])?.pProfit).toBeCloseTo(0.75, 12);
  });

  it('is null when the counts differ, either way', () => {
    expect(profitOdds(payoffs, [0.5, 0.5])).toBeNull();
    expect(profitOdds(payoffs, [0.25, 0.25, 0.25, 0.25])).toBeNull();
    expect(profitOdds(payoffs, [])).toBeNull();
  });

  it('gives the sum of the probabilities as given as the total', () => {
    expect(profitOdds(payoffs, [0.5, 0.25, 0.25])?.total).toBeCloseTo(1, 12);
    expect(profitOdds(payoffs, [0.5, 0.25, 0.05])?.total).toBeCloseTo(0.8, 12);
  });

  it('accepts a probability of 0 and of 1', () => {
    expect(profitOdds(payoffs, [0, 1, 0])).toEqual({ pProfit: 1, expected: 300, total: 1 });
    expect(profitOdds(payoffs, [1, 0, 0])).toEqual({ pProfit: 0, expected: -100, total: 1 });
  });

  it('holds a probability of a profit at 1 when the sum is above 1 only by rounding drift', () => {
    const all = P([1, 1, 1, 1]);
    const probs = [0.2, 0.4, 0.3, 0.1];
    expect(probs.reduce((a, b) => a + b, 0)).toBe(1.0000000000000002);
    const odds = profitOdds(all, probs);
    expect(odds?.pProfit).toBe(1);
    expect(odds?.total).toBe(1.0000000000000002);
  });

  it('leaves a real mis-sum as it is, and shows it in the total', () => {
    const odds = profitOdds(P([5, 6, 7]), [0.4, 0.4, 0.4]);
    expect(odds?.pProfit).toBeCloseTo(1.2, 12);
    expect(odds?.total).toBeCloseTo(1.2, 12);
  });

  it('does not hold a sum a little above 1 (1e-4, far beyond drift) at 1: it is a real mis-sum', () => {
    const odds = profitOdds(P([1, 1]), [0.5, 0.5001]);
    expect(odds?.pProfit).toBeGreaterThan(1);
    expect(odds?.pProfit).toBeCloseTo(1.0001, 12);
    expect(odds?.total).toBeCloseTo(1.0001, 12);
  });

  it('is null on a probability outside 0 to 1 or not a number', () => {
    expect(profitOdds(payoffs, [1.1, 0, 0])).toBeNull();
    expect(profitOdds(payoffs, [-0.1, 0.5, 0.6])).toBeNull();
    expect(profitOdds(payoffs, [Number.NaN, 0.5, 0.5])).toBeNull();
  });

  it('does not rescale probabilities that miss 1', () => {
    expect(profitOdds(payoffs, [0, 0.5, 0])?.expected).toBeCloseTo(150, 12);
  });
});

describe('interestOnOrders', () => {
  const NOW = 1_800_000_000;
  const DAY = 86_400;
  const one = (cost: number, closeTs: number | null) => [{ cost, closeTs }];

  it('gives 31 days at 3.5% on 1,000,000,000', () => {
    // 1e9 × 0.035 × 31 / 365 = 2_972_602.73..., rounded down.
    expect(interestOnOrders(one(1_000_000_000, NOW + 31 * DAY), 0.035, NOW)).toEqual({ days: 31, amount: 2_972_602 });
  });

  it('counts 30 days and 1 second, and not exactly 30 days, nor shorter', () => {
    expect(LONG_DATED_DAYS).toBe(30);
    expect(interestOnOrders(one(1_000_000_000, NOW + 30 * DAY + 1), 0.035, NOW)?.days).toBe(30);
    expect(interestOnOrders(one(1_000_000_000, NOW + 30 * DAY), 0.035, NOW)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, NOW + 5 * DAY), 0.035, NOW)).toBeNull();
  });

  it('is null with no orders, or when no order counts', () => {
    expect(interestOnOrders([], 0.035, NOW)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, null), 0.035, NOW)).toBeNull();
  });

  it('does not count an order whose close is not a finite number', () => {
    expect(interestOnOrders(one(1_000_000_000, Number.NaN), 0.035, NOW)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, Infinity), 0.035, NOW)).toBeNull();
    // ...and leaves the others as they are.
    const mixed = [{ cost: 1_000_000_000, closeTs: Infinity }, { cost: 1_000_000_000, closeTs: NOW + 31 * DAY }];
    expect(interestOnOrders(mixed, 0.035, NOW)).toEqual({ days: 31, amount: 2_972_602 });
  });

  it('is null on an unusable rate, cost or clock', () => {
    const close = NOW + 40 * DAY;
    expect(interestOnOrders(one(1_000_000_000, close), -0.01, NOW)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, close), Number.NaN, NOW)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, close), Infinity, NOW)).toBeNull();
    expect(interestOnOrders(one(-1, close), 0.035, NOW)).toBeNull();
    expect(interestOnOrders(one(Number.NaN, close), 0.035, NOW)).toBeNull();
    expect(interestOnOrders(one(Infinity, close), 0.035, NOW)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, close), 0.035, Number.NaN)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, close), 0.035, Infinity)).toBeNull();
    expect(interestOnOrders(one(1_000_000_000, close), 0.035, -Infinity)).toBeNull();
    // A bad cost on one order is enough, even next to a good one.
    expect(interestOnOrders([{ cost: 1_000_000_000, closeTs: close }, { cost: -1, closeTs: close }], 0.035, NOW)).toBeNull();
  });

  it('refuses the whole result on a bad cost even on an order that is skipped (no close, or too short-dated)', () => {
    const good = { cost: 1_000_000_000, closeTs: NOW + 40 * DAY };
    for (const bad of [-1, Number.NaN, Infinity]) {
      expect(interestOnOrders([good, { cost: bad, closeTs: null }], 0.035, NOW)).toBeNull();
      expect(interestOnOrders([{ cost: bad, closeTs: null }, good], 0.035, NOW)).toBeNull();
      expect(interestOnOrders([good, { cost: bad, closeTs: Number.NaN }], 0.035, NOW)).toBeNull();
      expect(interestOnOrders([good, { cost: bad, closeTs: NOW + 5 * DAY }], 0.035, NOW)).toBeNull();
      expect(interestOnOrders([{ cost: bad, closeTs: NOW + 5 * DAY }, good], 0.035, NOW)).toBeNull();
    }
  });

  it('gives an amount of 0, not null, at a rate of 0 or a cost of 0', () => {
    expect(interestOnOrders(one(1_000_000_000, NOW + 40 * DAY), 0, NOW)).toEqual({ days: 40, amount: 0 });
    expect(interestOnOrders(one(0, NOW + 40 * DAY), 0.035, NOW)).toEqual({ days: 40, amount: 0 });
  });

  it('rounds the days down: 31 days and 23 hours is 31 days', () => {
    expect(interestOnOrders(one(1_000_000_000, NOW + 31 * DAY + 82_800), 0.035, NOW)?.days).toBe(31);
    // 30 days and 23 hours is more than 30 days in seconds, so it counts, as 30 days.
    expect(interestOnOrders(one(1_000_000_000, NOW + 30 * DAY + 82_800), 0.035, NOW)?.days).toBe(30);
  });

  it('rounds the amount down, not to nearest', () => {
    // 100 × 0.1 × 31 / 365 = 0.849, down to 0.
    expect(interestOnOrders(one(100, NOW + 31 * DAY), 0.1, NOW)?.amount).toBe(0);
    // 1000 × 0.1 × 31 / 365 = 8.49..., down to 8.
    expect(interestOnOrders(one(1000, NOW + 31 * DAY), 0.1, NOW)?.amount).toBe(8);
  });

  it('sums the orders, each rounded down on its own days, and gives the longest days', () => {
    // 100 × 0.1 × 31 / 365 = 0.849 (down to 0) and 100 × 0.1 × 60 / 365 = 1.64 (down to 1): 1 together, not ⌊2.49⌋ = 2.
    const orders = [{ cost: 100, closeTs: NOW + 31 * DAY }, { cost: 100, closeTs: NOW + 60 * DAY }];
    expect(interestOnOrders(orders, 0.1, NOW)).toEqual({ days: 60, amount: 1 });
    // The longest comes first or last alike.
    expect(interestOnOrders([...orders].reverse(), 0.1, NOW)).toEqual({ days: 60, amount: 1 });
    // Three orders of 100 at 31 days give 0 each, not the 2 that one order of 300 gives (2.55).
    const three = [100, 100, 100].map((cost) => ({ cost, closeTs: NOW + 31 * DAY }));
    expect(interestOnOrders(three, 0.1, NOW)).toEqual({ days: 31, amount: 0 });
    expect(interestOnOrders(one(300, NOW + 31 * DAY), 0.1, NOW)?.amount).toBe(2);
  });

  it('leaves out an order at 10 days and counts the one at 40', () => {
    const orders = [{ cost: 1_000_000_000, closeTs: NOW + 10 * DAY }, { cost: 1_000_000_000, closeTs: NOW + 40 * DAY }];
    expect(interestOnOrders(orders, 0.035, NOW)).toEqual({ days: 40, amount: Math.floor((1_000_000_000 * 0.035 * 40) / 365) });
  });
});
