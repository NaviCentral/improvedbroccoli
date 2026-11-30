import { describe, expect, it } from 'vitest';
import { ownerOutcomeProbabilities } from './owner-outcomes';
import { outcomePieces, type Outcome } from './threshold';

// Invented values only. The outcomes come from the real `outcomePieces`, so the `yes` lists are real.

function strike(ticker: string, strikeType: string, floor: string | null, cap: string | null) {
  return { ticker, strikeType, floorStrike: floor, capStrike: cap, unreadable: [] as string[] };
}

function pieces(markets: ReturnType<typeof strike>[]): Outcome[] {
  const o = outcomePieces(markets);
  if (o === null) throw new Error('no outcomes');
  return o;
}

const bracketMarkets = [strike('B1', 'between', '0', '1'), strike('B2', 'between', '1.5', '2'), strike('B3', 'between', '2.5', '3')];
const bracketTickers = bracketMarkets.map((m) => m.ticker);
const bracketOutcomes = pieces(bracketMarkets).filter((o) => o.yes.length > 0);

function bracketOf(values: Record<string, number>) {
  return ownerOutcomeProbabilities({ outcomes: bracketOutcomes, kind: 'bracket', owner: new Map(Object.entries(values)), markets: bracketTickers });
}

const aboveMarkets = [strike('A10', 'greater', '10', null), strike('A20', 'greater', '20', null), strike('A30', 'greater', '30', null)];
const belowMarkets = [strike('L10', 'less', null, '10'), strike('L20', 'less', null, '20'), strike('L30', 'less', null, '30')];

function ladderOf(markets: ReturnType<typeof strike>[], values: Record<string, number>) {
  return ownerOutcomeProbabilities({
    outcomes: pieces(markets),
    kind: 'threshold',
    owner: new Map(Object.entries(values)),
    markets: markets.map((m) => m.ticker),
  });
}

describe('a bracket event', () => {
  it('uses each market value over 1000, with their sum', () => {
    expect(bracketOf({ B1: 200, B2: 500, B3: 300 })).toEqual({ kind: 'value', probabilities: [0.2, 0.5, 0.3], sumTenths: 1000 });
  });

  it('never rescales values that do not sum to 1000', () => {
    expect(bracketOf({ B1: 200, B2: 500, B3: 400 })).toEqual({ kind: 'value', probabilities: [0.2, 0.5, 0.4], sumTenths: 1100 });
    expect(bracketOf({ B1: 100, B2: 100, B3: 100 })).toEqual({ kind: 'value', probabilities: [0.1, 0.1, 0.1], sumTenths: 300 });
  });

  it('withholds a missing value', () => {
    expect(bracketOf({ B1: 200, B2: 500 })).toEqual({ kind: 'withheld', reason: 'no-probability' });
  });

  it('withholds a value outside 0 to 1000 or not finite', () => {
    for (const bad of [-1, 1001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(bracketOf({ B1: 200, B2: bad, B3: 300 })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    }
  });

  it('takes the ends of the range', () => {
    expect(bracketOf({ B1: 0, B2: 1000, B3: 0 })).toEqual({ kind: 'value', probabilities: [0, 1, 0], sumTenths: 1000 });
  });
});

describe('a threshold event with "above" strikes', () => {
  it('turns the values into one probability per piece, tails included', () => {
    const outcomes = pieces(aboveMarkets);
    expect(outcomes.map((o) => o.yes)).toEqual([[], ['A10'], ['A10', 'A20'], ['A10', 'A20', 'A30']]);
    // Below the lowest strike: 1 - 0.8. Then each step down the values, and the top range's own value at the far end.
    expect(ladderOf(aboveMarkets, { A10: 800, A20: 500, A30: 200 })).toEqual({ kind: 'value', probabilities: [0.2, 0.3, 0.3, 0.2], sumTenths: null });
  });

  it('sums to 1', () => {
    const result = ladderOf(aboveMarkets, { A10: 900, A20: 450, A30: 100 });
    if (result.kind !== 'value') throw new Error('expected a value');
    expect(result.probabilities.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    expect(result.probabilities).toEqual([0.1, 0.45, 0.35, 0.1]);
  });

  it('does not depend on the order of the markets', () => {
    const result = ownerOutcomeProbabilities({
      outcomes: pieces(aboveMarkets),
      kind: 'threshold',
      owner: new Map([['A10', 800], ['A20', 500], ['A30', 200]]),
      markets: ['A30', 'A10', 'A20'],
    });
    expect(result).toEqual({ kind: 'value', probabilities: [0.2, 0.3, 0.3, 0.2], sumTenths: null });
  });

  it('withholds values that rise with the strike', () => {
    expect(ladderOf(aboveMarkets, { A10: 500, A20: 800, A30: 200 })).toEqual({ kind: 'withheld', reason: 'out-of-order' });
  });

  it('allows equal neighbours, which make a piece of probability 0', () => {
    expect(ladderOf(aboveMarkets, { A10: 500, A20: 500, A30: 200 })).toEqual({ kind: 'value', probabilities: [0.5, 0, 0.3, 0.2], sumTenths: null });
  });

  it('withholds a missing or bad value', () => {
    expect(ladderOf(aboveMarkets, { A10: 800, A30: 200 })).toEqual({ kind: 'withheld', reason: 'no-probability' });
    expect(ladderOf(aboveMarkets, { A10: 1200, A20: 500, A30: 200 })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });
});

describe('a threshold event with "below" strikes', () => {
  it('turns the values into one probability per piece', () => {
    const outcomes = pieces(belowMarkets);
    expect(outcomes.map((o) => o.yes)).toEqual([['L10', 'L20', 'L30'], ['L20', 'L30'], ['L30'], []]);
    // The values rise with the strike here; the smallest range is the lowest strike's.
    expect(ladderOf(belowMarkets, { L10: 200, L20: 500, L30: 800 })).toEqual({ kind: 'value', probabilities: [0.2, 0.3, 0.3, 0.2], sumTenths: null });
  });

  it('withholds values that fall with the strike', () => {
    expect(ladderOf(belowMarkets, { L10: 500, L20: 200, L30: 800 })).toEqual({ kind: 'withheld', reason: 'out-of-order' });
  });
});

describe('a bracket event: the outcomes and the markets', () => {
  const owner = new Map([['B1', 200], ['B2', 500], ['B3', 300]]);

  it('gives the probabilities in the order of the outcomes, whatever the order of the markets', () => {
    const result = ownerOutcomeProbabilities({ outcomes: bracketOutcomes, kind: 'bracket', owner, markets: ['B3', 'B1', 'B2'] });
    expect(result).toEqual({ kind: 'value', probabilities: [0.2, 0.5, 0.3], sumTenths: 1000 });
  });

  it('withholds an outcome with several markets as invalid input, not as its first market', () => {
    const outcomes: Outcome[] = [{ range: { lower: null, upper: null }, yes: ['B1', 'B2'] }];
    expect(ownerOutcomeProbabilities({ outcomes, kind: 'bracket', owner, markets: ['B1', 'B2'] })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('withholds an outcome with no market as invalid input, even with every value there', () => {
    const outcomes = pieces(bracketMarkets); // includes the pieces no market holds
    expect(outcomes.some((o) => o.yes.length === 0)).toBe(true);
    expect(ownerOutcomeProbabilities({ outcomes, kind: 'bracket', owner, markets: bracketTickers })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('withholds a value that is not an integer', () => {
    for (const bad of [200.5, 0.1, 999.9]) {
      expect(bracketOf({ B1: 200, B2: bad, B3: 300 })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    }
  });

  it('tells a missing value before a bad or fractional one, wherever they are', () => {
    expect(bracketOf({ B1: -1, B2: 500 })).toEqual({ kind: 'withheld', reason: 'no-probability' });
    expect(bracketOf({ B1: 200.5, B3: 300 })).toEqual({ kind: 'withheld', reason: 'no-probability' });
    expect(bracketOf({ B1: 200, B2: 1001 })).toEqual({ kind: 'withheld', reason: 'no-probability' });
  });
});

describe('a threshold event: the markets against the outcomes', () => {
  const aboveOwner = new Map([['A10', 800], ['A20', 500], ['A30', 200]]);

  it('withholds an outcome naming a ticker that is not in the markets', () => {
    const result = ownerOutcomeProbabilities({ outcomes: pieces(aboveMarkets), kind: 'threshold', owner: aboveOwner, markets: ['A10', 'A20'] });
    expect(result).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('withholds a market that holds no outcome', () => {
    const owner = new Map([...aboveOwner, ['ZZ', 100]]);
    const result = ownerOutcomeProbabilities({ outcomes: pieces(aboveMarkets), kind: 'threshold', owner, markets: ['A10', 'A20', 'A30', 'ZZ'] });
    expect(result).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('tells a missing value before a mismatch', () => {
    const owner = new Map([['A10', 800], ['A30', 200]]);
    expect(ownerOutcomeProbabilities({ outcomes: pieces(aboveMarkets), kind: 'threshold', owner, markets: ['A10', 'A20', 'A30', 'ZZ'] })).toEqual({
      kind: 'withheld',
      reason: 'no-probability',
    });
    expect(ownerOutcomeProbabilities({ outcomes: pieces(aboveMarkets), kind: 'threshold', owner: new Map<string, number>(), markets: ['A10'] })).toEqual({
      kind: 'withheld',
      reason: 'no-probability',
    });
  });

  it('withholds a value that is not an integer, and tells a missing one first', () => {
    expect(ladderOf(aboveMarkets, { A10: 800, A20: 500.5, A30: 200 })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(ladderOf(aboveMarkets, { A10: -1, A20: 500 })).toEqual({ kind: 'withheld', reason: 'no-probability' });
  });

  it('withholds a ladder with no markets, with or without outcomes', () => {
    const none = new Map<string, number>();
    expect(ownerOutcomeProbabilities({ outcomes: pieces(aboveMarkets), kind: 'threshold', owner: none, markets: [] })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(ownerOutcomeProbabilities({ outcomes: [], kind: 'threshold', owner: none, markets: [] })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });
});

describe('markets with the same range', () => {
  const twin = [strike('A10', 'greater', '10', null), strike('A10b', 'greater', '10', null), strike('A20', 'greater', '20', null)];

  it('are one range when their values agree', () => {
    expect(ladderOf(twin, { A10: 600, A10b: 600, A20: 200 })).toEqual({ kind: 'value', probabilities: [0.4, 0.4, 0.2], sumTenths: null });
  });

  it('are out of order when their values differ, whichever is the higher', () => {
    expect(ladderOf(twin, { A10: 300, A10b: 500, A20: 200 })).toEqual({ kind: 'withheld', reason: 'out-of-order' });
    expect(ladderOf(twin, { A10: 500, A10b: 300, A20: 200 })).toEqual({ kind: 'withheld', reason: 'out-of-order' });
    expect(ladderOf(twin.slice(0, 2), { A10: 300, A10b: 500 })).toEqual({ kind: 'withheld', reason: 'out-of-order' });
  });
});

describe('a ladder of strikes that include and exclude their value', () => {
  it('with a point piece: "above" 10 and "at or above" 10', () => {
    const markets = [strike('G10', 'greater', '10', null), strike('G10E', 'greater_or_equal', '10', null)];
    expect(pieces(markets).map((o) => o.yes)).toEqual([[], ['G10E'], ['G10', 'G10E']]);
    expect(ladderOf(markets, { G10E: 600, G10: 400 })).toEqual({ kind: 'value', probabilities: [0.4, 0.2, 0.4], sumTenths: null });
    expect(ladderOf(markets, { G10E: 400, G10: 600 })).toEqual({ kind: 'withheld', reason: 'out-of-order' });
  });

  it('"below" with less and less_or_equal at one strike', () => {
    const markets = [strike('L10', 'less', null, '10'), strike('L10E', 'less_or_equal', null, '10')];
    expect(pieces(markets).map((o) => o.yes)).toEqual([['L10', 'L10E'], ['L10E'], []]);
    expect(ladderOf(markets, { L10: 300, L10E: 500 })).toEqual({ kind: 'value', probabilities: [0.3, 0.2, 0.5], sumTenths: null });
    expect(ladderOf(markets, { L10: 500, L10E: 300 })).toEqual({ kind: 'withheld', reason: 'out-of-order' });
  });
});

describe('markets whose ranges are not nested', () => {
  const run = (outcomes: Outcome[], values: Record<string, number>) =>
    ownerOutcomeProbabilities({ outcomes, kind: 'threshold', owner: new Map(Object.entries(values)), markets: Object.keys(values) });
  const o = (...yes: string[]): Outcome => ({ range: { lower: null, upper: null }, yes });

  it('are invalid input before they are out of order', () => {
    // X holds outcome 0, Y holds 1 and 2: not nested, and the value of X is above that of Y.
    expect(run([o('X'), o('Y'), o('Y')], { X: 800, Y: 100 })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('are invalid input when only the larger two of three ranges are not nested', () => {
    // A held {0}, B held {0, 1}, C held {1, 2, 3}: A is in B, B is not in C.
    expect(run([o('A', 'B'), o('B', 'C'), o('C'), o('C')], { A: 100, B: 200, C: 300 })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('are invalid input when they only share an outcome', () => {
    // A held {0, 1}, B held {1, 2}.
    expect(run([o('A'), o('A', 'B'), o('B')], { A: 300, B: 500 })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });
});

describe('markets that are not a ladder', () => {
  it('are invalid input', () => {
    const outcomes: Outcome[] = [
      { range: { lower: null, upper: null }, yes: ['X'] },
      { range: { lower: null, upper: null }, yes: ['Y'] },
    ];
    const result = ownerOutcomeProbabilities({
      outcomes,
      kind: 'threshold',
      owner: new Map([['X', 400], ['Y', 400]]),
      markets: ['X', 'Y'],
    });
    expect(result).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });
});
