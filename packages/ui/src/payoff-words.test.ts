import type { PayoffFigures, PayoffOutcome, PayoffView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { addLeg, lineValueText, moneyText, payoffDisplay, rangeText, setQuantity, wireLegs } from './payoff-model';
import { end, leg } from './test-support/model-fixtures';
import { MINUS } from './theme/numbers';

const outcome = (settle: number, over: Partial<PayoffOutcome> = {}): PayoffOutcome => ({
  lower: null,
  upper: end('70', false),
  yes: [],
  payout: 0,
  settle,
  market: 0.25,
  mine: 0.5,
  ...over,
});

const figures = (over: Partial<PayoffFigures> = {}): PayoffFigures => ({
  outcomes: [outcome(590_000)],
  orders: [],
  cost: 835_000,
  closeNow: { kind: 'value', value: { proceeds: 700_000, feeBound: 10_000, value: 690_000, pnl: -150_000 } },
  maxProfit: 1_230_000,
  maxLoss: -835_000,
  breakevens: [],
  market: { kind: 'value', value: { pProfit: 0.62, expected: 1_230_000, total: 1, source: 'fair', method: 'power', adjusted: false } },
  mine: { kind: 'value', value: { pProfit: 0.4, expected: -500_000, total: 1, sumTenths: 1000 } },
  interest: null,
  ...over,
});

const view = (over: Partial<PayoffFigures> = {}): PayoffView => ({
  eventTicker: 'EV',
  kind: 'bracket',
  legs: [],
  markets: [],
  figures: { kind: 'value', value: figures(over) },
  presets: null,
  refusedLeg: null,
  holdsAny: false,
  ownerState: 'ready',
});

const summaryOf = (over: Partial<PayoffFigures> = {}) => payoffDisplay(view(over), [], []).summary!;

describe('moneyText', () => {
  it('adds thousands separators', () => {
    expect(moneyText(1_234_560_000)).toBe('$1,234.56');
    expect(moneyText(1_234_560_000, true)).toBe('+$1,234.56');
  });

  it('puts the minus sign before a negative amount with thousands separators', () => {
    expect(moneyText(-1_234_560_000, true)).toBe(`${MINUS}$1,234.56`);
    expect(moneyText(-1_234_560_000)).toBe(`${MINUS}$1,234.56`);
  });

  it('always shows two decimals', () => {
    expect(moneyText(1_000_000)).toBe('$1.00');
    expect(moneyText(1_500_000)).toBe('$1.50');
  });

  it('rounds by magnitude, so a loss and the equal cost read alike', () => {
    expect(moneyText(-415_000, true)).toBe(`${MINUS}$0.42`);
    expect(moneyText(415_000)).toBe('$0.42');
    expect(moneyText(-15_000, true)).toBe(`${MINUS}$0.02`);
    expect(moneyText(15_000, true)).toBe('+$0.02');
  });

  it('shows zero with no sign, and a tiny negative that rounds to zero as zero', () => {
    expect(moneyText(0, true)).toBe('$0.00');
    expect(moneyText(0)).toBe('$0.00');
    expect(moneyText(-4_000, true)).toBe('$0.00');
    expect(moneyText(-4_000)).toBe('$0.00');
    expect(moneyText(4_000, true)).toBe('$0.00');
  });

  it('uses the minus character of the number theme', () => {
    expect(moneyText(-1_000_000, true).startsWith(MINUS)).toBe(true);
    expect(moneyText(-1_000_000, true)).not.toContain('-');
  });
});

describe('tones', () => {
  it('colours a negative max profit down and a positive max loss up', () => {
    const s = summaryOf({ maxProfit: -1_000_000, maxLoss: 2_000_000 });
    expect(s.maxProfitTone).toBe('down');
    expect(s.maxLossTone).toBe('up');
  });

  it('gives flat to an outcome whose settle rounds to $0.00', () => {
    const d = payoffDisplay(view({ outcomes: [outcome(3_000), outcome(-3_000), outcome(60_000), outcome(-60_000)] }), [], []);
    expect(d.outcomes.map((o) => o.settle)).toEqual(['$0.00', '$0.00', '+$0.06', `${MINUS}$0.06`]);
    expect(d.outcomes.map((o) => o.tone)).toEqual(['flat', 'flat', 'up', 'down']);
  });

  it('gives no tone when close now is withheld', () => {
    const d = payoffDisplay(view({ closeNow: { kind: 'withheld', reason: 'not-enough-size' } }), [], []);
    expect(d.summary!.closeNowTone).toBeNull();
    expect(d.closeNow).toBeNull();
  });
});

describe('probabilities', () => {
  const marketsOf = (...ps: number[]) => payoffDisplay(view({ outcomes: ps.map((p) => outcome(0, { market: p })) }), [], []).outcomes.map((o) => o.market);

  it('reads the ends and the middle', () => {
    expect(marketsOf(0.0004, 0.9996, 0, 1, 0.62)).toEqual(['under 0.1%', 'over 99.9%', '0.0%', '100.0%', '62.0%']);
  });

  it('reads the edges of the words: a nonzero probability is never 0.0% and one below 1 is never 100.0%', () => {
    expect(marketsOf(0.0005, 0.0006, 0.9994, 0.9995)).toEqual(['0.1%', '0.1%', '99.9%', 'over 99.9%']);
  });
});

describe('rangeText', () => {
  it('words an exclusive lower end with an inclusive upper end', () => {
    expect(rangeText(end('70', false), end('72', true))).toBe('above 70, up to and including 72');
  });

  it('keeps the other shapes', () => {
    expect(rangeText(null, end('70', false))).toBe('below 70');
    expect(rangeText(null, end('70', true))).toBe('70 or below');
    expect(rangeText(end('72', true), null)).toBe('72 or above');
    expect(rangeText(end('72', true), end('72', true))).toBe('exactly 72');
    expect(rangeText(null, null)).toBe('any value');
  });

  it('writes a negative value with the minus sign', () => {
    expect(lineValueText('-5')).toBe('−5');
    expect(lineValueText('5')).toBe('5');
    expect(rangeText(end('-5', true), end('-3', true))).toBe('−5 up to −3, both included');
    expect(rangeText(null, end('-10', false))).toBe('below −10');
    expect(rangeText(end('-1', true), end('-1', true))).toBe('exactly −1');
  });
});

describe('the owner view', () => {
  it('says nothing about a sum when it is not known', () => {
    const s = summaryOf({ mine: { kind: 'value', value: { pProfit: 0.4, expected: 0, total: 1, sumTenths: null } } });
    expect(s.mine).not.toContain('sum to');
  });

  it('says in full that the values are not in order for a ladder', () => {
    const s = summaryOf({ mine: { kind: 'withheld', reason: 'out-of-order' } });
    expect(s.mine).toBe("Not shown: your values aren't in order for this ladder");
  });

  it('speaks of an outcome, not a market, when there is no probability', () => {
    expect(summaryOf({ mine: { kind: 'withheld', reason: 'no-probability' } }).mine).toBe('Not shown: there is no probability for an outcome');
  });

  it('shows the sum when the values do not add to 100%', () => {
    const s = summaryOf({ mine: { kind: 'value', value: { pProfit: 0.4, expected: 0, total: 0.97, sumTenths: 970 } } });
    expect(s.mine).toContain('97.0%');
  });
});

describe('the market view on a ladder', () => {
  const ladder = (adjusted: boolean) =>
    summaryOf({ market: { kind: 'value', value: { pProfit: 0.5, expected: 0, total: 1, source: 'reference', method: null, adjusted } } }).market;

  it('says "reference prices", and "smoothed where out of order" when adjusted', () => {
    expect(ladder(false)).toContain('reference prices');
    expect(ladder(false)).not.toContain('smoothed');
    expect(ladder(true)).toContain('reference prices, smoothed where out of order');
  });
});

describe('the interest line', () => {
  it('reads "up to N days"', () => {
    const s = summaryOf({ interest: { days: 90, amount: 1_230_000, rate: 0.035 } });
    expect(s.interest).toContain('up to 90 days');
    expect(s.interest).toContain('$1.23');
  });
});

describe('close now withheld', () => {
  it('says there are not enough bids, never "reference size"', () => {
    const s = summaryOf({ closeNow: { kind: 'withheld', reason: 'not-enough-size' } });
    expect(s.closeNow).toContain('not enough bids');
    expect(s.closeNow).not.toContain('reference size');
  });
});

describe('size limits', () => {
  it('sends the smallest and the largest size', () => {
    expect(wireLegs([leg('a', 'A', { quantity: 1 }), leg('b', 'B', { quantity: 100_000_000 })]).legs.map((l) => l.quantity)).toEqual([1, 100_000_000]);
  });

  it('refuses a size of 0 and one past the largest, as a size problem', () => {
    const w = wireLegs([leg('a', 'A', { quantity: 0 }), leg('b', 'B', { quantity: 100_000_001 })]);
    expect(w.legs).toEqual([]);
    expect(w.problems.get('a')!.field).toBe('size');
    expect(w.problems.get('b')!.field).toBe('size');
  });

  it('reads typed sizes from 0.01 to 1000000 contracts', () => {
    const legs = [leg('a', 'A')];
    expect(setQuantity(legs, 'a', '0.01')).toMatchObject({ problem: null });
    expect(setQuantity(legs, 'a', '0.01').legs[0]!.quantity).toBe(1);
    expect(setQuantity(legs, 'a', '1000000')).toMatchObject({ problem: null });
    expect(setQuantity(legs, 'a', '1000000').legs[0]!.quantity).toBe(100_000_000);
  });

  it('names a bad typed price as a price problem', () => {
    const w = wireLegs([leg('a', 'A', { priceText: 'abc' })]);
    expect(w.legs).toEqual([]);
    expect(w.problems.get('a')!.field).toBe('price');
  });

  it('names the 41st leg as a leg problem', () => {
    const w = wireLegs(Array.from({ length: 41 }, (_, i) => leg(`k${i}`, `T${i}`)));
    expect(w.legs).toHaveLength(40);
    expect(w.problems.get('k40')!.field).toBe('leg');
    expect(w.problems.size).toBe(1);
  });
});

describe('adding a leg', () => {
  it('merges into a same-market, same-side leg whose price text is only spaces', () => {
    const legs = addLeg([leg('a', 'A', { quantity: 100, priceText: '  ' })], { ticker: 'A', side: 'yes', quantity: 50 });
    expect(legs).toHaveLength(1);
    expect(legs[0]!.quantity).toBe(150);
  });

  it('does not merge into a leg with a typed price', () => {
    const legs = addLeg([leg('a', 'A', { priceText: '41.5' })], { ticker: 'A', side: 'yes', quantity: 50 });
    expect(legs).toHaveLength(2);
    expect(legs[0]!.quantity).toBe(100);
  });
});
