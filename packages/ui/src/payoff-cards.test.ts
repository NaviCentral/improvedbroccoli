import type { PayoffPresets, PayoffPresetSpec } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { CARD_OUTLOOK, cardUpdating, moveTarget, presetSpecs, targetWords, type CardMove } from './payoff-cards';
import { DEFAULT_CARDS, type CardSettings } from './payoff-drafts';

type Line = PayoffPresets['line'];

/** A line of outcomes with the given probabilities (null for none): "below 70", "70–72", "72–74", ... along edges 70, 72, 74, .... */
function lineOf(markets: (number | null)[]): Line {
  const n = markets.length;
  return markets.map((market, i) => ({
    lower: i === 0 ? null : { value: String(68 + i * 2), inclusive: true },
    upper: i === n - 1 ? null : { value: String(70 + i * 2), inclusive: false },
    market,
  }));
}

/** The same, along edges -5, -3, -1, 1 (so some ends are negative). */
function negLine(markets: (number | null)[]): Line {
  const n = markets.length;
  return markets.map((market, i) => ({
    lower: i === 0 ? null : { value: String(-7 + i * 2), inclusive: true },
    upper: i === n - 1 ? null : { value: String(-5 + i * 2), inclusive: false },
    market,
  }));
}

const FIVE = lineOf([0.1, 0.2, 0.4, 0.2, 0.1]);
const NO_VIEW = lineOf([null, null, null, null, null]);

describe('CARD_OUTLOOK', () => {
  it('names each card by its outlook and its title', () => {
    expect(CARD_OUTLOOK.above).toEqual({ outlook: 'Bullish', title: 'Above a level' });
    expect(CARD_OUTLOOK.below).toEqual({ outlook: 'Bearish', title: 'Below a level' });
    expect(CARD_OUTLOOK.inside).toEqual({ outlook: 'Neutral', title: 'In a range' });
    expect(CARD_OUTLOOK.outside).toEqual({ outlook: 'Volatile', title: 'Outside a range' });
    expect(CARD_OUTLOOK.not).toEqual({ outlook: 'Against one', title: 'Not this outcome' });
  });
});

describe('presetSpecs', () => {
  it('sends all five cards in order, a card with no size taking the reference size', () => {
    const cards: CardSettings = {
      ...DEFAULT_CARDS,
      below: { from: null, to: 2, quantity: 250 },
      inside: { from: 1, to: 3, quantity: null },
    };
    expect(presetSpecs(cards, 100)).toEqual([
      { kind: 'above', from: null, to: null, quantity: 100 },
      { kind: 'below', from: null, to: 2, quantity: 250 },
      { kind: 'inside', from: 1, to: 3, quantity: 100 },
      { kind: 'outside', from: null, to: null, quantity: 100 },
      { kind: 'not', from: null, to: null, quantity: 100 },
    ]);
  });

  it('follows a change of the reference size for the cards that have none', () => {
    expect(presetSpecs(DEFAULT_CARDS, 500).map((s) => s.quantity)).toEqual([500, 500, 500, 500, 500]);
  });
});

describe('targetWords', () => {
  it('says "<outcome> and up" for above and "up to <outcome>" for below', () => {
    expect(targetWords('above', 3, 3, FIVE)).toBe('74–76 and up');
    expect(targetWords('below', 0, 1, FIVE)).toBe('up to 70–72');
  });

  it('says a tail in its own words alone for above and below', () => {
    expect(targetWords('above', 4, 4, FIVE)).toBe('76 or above');
    expect(targetWords('below', 0, 0, FIVE)).toBe('below 70');
  });

  it('says a tail in its own words alone for inside and outside', () => {
    expect(targetWords('inside', 0, 0, FIVE)).toBe('below 70');
    expect(targetWords('inside', 4, 4, FIVE)).toBe('76 or above');
    expect(targetWords('outside', 0, 0, FIVE)).toBe('outside below 70');
    expect(targetWords('outside', 4, 4, FIVE)).toBe('outside 76 or above');
  });

  it('says a run of outcomes as one merged span, an open end in the tail words', () => {
    expect(targetWords('inside', 2, 2, FIVE)).toBe('72–74');
    expect(targetWords('inside', 1, 3, FIVE)).toBe('70–76');
    expect(targetWords('inside', 1, 2, FIVE)).toBe('70–74');
    expect(targetWords('inside', 0, 2, FIVE)).toBe('below 74');
    expect(targetWords('inside', 3, 4, FIVE)).toBe('74 or above');
    expect(targetWords('outside', 1, 3, FIVE)).toBe('outside 70–76');
    expect(targetWords('outside', 0, 2, FIVE)).toBe('outside below 74');
    expect(targetWords('outside', 3, 4, FIVE)).toBe('outside 74 or above');
  });

  it('says a run with a negative end as "<from> to <to>"', () => {
    const NEG = negLine([0.1, 0.2, 0.4, 0.2, 0.1]); // below -5, -5 to -3, -3 to -1, -1 to 1, 1 or above
    expect(targetWords('inside', 1, 2, NEG)).toBe('−5 to −1');
    expect(targetWords('inside', 1, 3, NEG)).toBe('−5 to 1');
    expect(targetWords('inside', 2, 3, NEG)).toBe('−3 to 1');
    expect(targetWords('inside', 0, 1, NEG)).toBe('below −3');
    expect(targetWords('inside', 3, 4, NEG)).toBe('−1 or above');
    expect(targetWords('outside', 1, 2, NEG)).toBe('outside −5 to −1');
    expect(targetWords('inside', 2, 2, NEG)).toBe('−3 to −1');
  });

  it('says "outside <the inside words>" for outside and "not <outcome>" for not', () => {
    expect(targetWords('outside', 2, 2, FIVE)).toBe('outside 72–74');
    expect(targetWords('not', 2, 2, FIVE)).toBe('not 72–74');
    expect(targetWords('not', 0, 0, FIVE)).toBe('not below 70');
    expect(targetWords('not', 4, 4, FIVE)).toBe('not 76 or above');
  });

  it('is empty for an end off the line', () => {
    expect(targetWords('above', 5, 5, FIVE)).toBe('');
    expect(targetWords('above', -1, 0, FIVE)).toBe('');
    expect(targetWords('below', 0, 5, FIVE)).toBe('');
    expect(targetWords('inside', 1, 5, FIVE)).toBe('');
    expect(targetWords('inside', -1, 2, FIVE)).toBe('');
    expect(targetWords('outside', 5, 6, FIVE)).toBe('');
    expect(targetWords('not', 9, 9, FIVE)).toBe('');
  });

  it('only reads the ends a kind uses', () => {
    expect(targetWords('above', 3, 99, FIVE)).toBe('74–76 and up');
    expect(targetWords('below', 99, 1, FIVE)).toBe('up to 70–72');
    expect(targetWords('not', 2, 99, FIVE)).toBe('not 72–74');
  });
});

describe('moveTarget: above and below', () => {
  const at = (kind: 'above' | 'below', from: number, to: number, move: CardMove, line = FIVE) => moveTarget(kind, { from, to }, move, line);

  it('moves the level of above one edge, within 1..n−1', () => {
    expect(at('above', 2, 2, 'left')).toEqual({ from: 1, to: 2 });
    expect(at('above', 2, 2, 'right')).toEqual({ from: 3, to: 2 });
    expect(at('above', 1, 1, 'left')).toBeNull();
    expect(at('above', 4, 4, 'right')).toBeNull();
    expect(at('above', 4, 4, 'left')).toEqual({ from: 3, to: 4 });
  });

  it('moves the level of below one edge, within 0..n−2', () => {
    expect(at('below', 2, 2, 'left')).toEqual({ from: 2, to: 1 });
    expect(at('below', 2, 2, 'right')).toEqual({ from: 2, to: 3 });
    expect(at('below', 0, 0, 'left')).toBeNull();
    expect(at('below', 3, 3, 'right')).toBeNull();
    expect(at('below', 3, 3, 'left')).toEqual({ from: 3, to: 2 });
  });

  it('takes no widening or narrowing', () => {
    expect(at('above', 2, 2, 'wider')).toBeNull();
    expect(at('above', 2, 2, 'narrower')).toBeNull();
    expect(at('below', 2, 2, 'wider')).toBeNull();
    expect(at('below', 2, 2, 'narrower')).toBeNull();
  });

  it('is null for a target off the line or on no level', () => {
    expect(at('above', 0, 0, 'right')).toBeNull(); // from 0 would be every outcome
    expect(at('above', 7, 7, 'left')).toBeNull();
    expect(at('below', 4, 4, 'left')).toBeNull(); // to n−1 would be every outcome
    expect(at('below', -1, -1, 'right')).toBeNull();
  });
});

describe('moveTarget: not', () => {
  const at = (from: number, move: CardMove, line = FIVE) => moveTarget('not', { from, to: from }, move, line);

  it('moves its outcome one at a time within 0..n−1, the end following', () => {
    expect(at(2, 'left')).toEqual({ from: 1, to: 1 });
    expect(at(2, 'right')).toEqual({ from: 3, to: 3 });
    expect(at(0, 'left')).toBeNull();
    expect(at(0, 'right')).toEqual({ from: 1, to: 1 });
    expect(at(4, 'right')).toBeNull();
    expect(at(4, 'left')).toEqual({ from: 3, to: 3 });
  });

  it('takes no widening or narrowing, and is null off the line', () => {
    expect(at(2, 'wider')).toBeNull();
    expect(at(2, 'narrower')).toBeNull();
    expect(at(5, 'left')).toBeNull();
  });
});

describe.each(['inside', 'outside'] as const)('moveTarget: %s', (kind) => {
  const at = (from: number, to: number, move: CardMove, line = FIVE) => moveTarget(kind, { from, to }, move, line);

  it('moves the whole run with left and right, stopping at the line', () => {
    expect(at(1, 2, 'left')).toEqual({ from: 0, to: 1 });
    expect(at(1, 2, 'right')).toEqual({ from: 2, to: 3 });
    expect(at(0, 1, 'left')).toBeNull();
    expect(at(3, 4, 'right')).toBeNull();
    expect(at(0, 1, 'right')).toEqual({ from: 1, to: 2 });
    expect(at(3, 4, 'left')).toEqual({ from: 2, to: 3 });
    expect(at(2, 2, 'right')).toEqual({ from: 3, to: 3 });
  });

  it('widens toward the more likely neighbour', () => {
    expect(at(1, 1, 'wider', lineOf([0.1, 0.2, 0.3, 0.4, 0.0]))).toEqual({ from: 1, to: 2 }); // above (0.3) beats below (0.1)
    expect(at(3, 3, 'wider', lineOf([0.0, 0.3, 0.1, 0.2, 0.4]))).toEqual({ from: 3, to: 4 }); // above (0.4) beats below (0.1)
    expect(at(2, 2, 'wider', lineOf([0.0, 0.4, 0.1, 0.2, 0.3]))).toEqual({ from: 1, to: 2 }); // below (0.4) beats above (0.2)
    expect(at(2, 3, 'wider', lineOf([0.1, 0.5, 0.1, 0.1, 0.2]))).toEqual({ from: 1, to: 3 }); // below (0.5) beats above (0.2)
  });

  it('widens on the side that exists when only one does', () => {
    expect(at(0, 1, 'wider', lineOf([0.9, 0.0, 0.0, 0.0, 0.1]))).toEqual({ from: 0, to: 2 });
    expect(at(3, 4, 'wider', lineOf([0.1, 0.0, 0.0, 0.0, 0.9]))).toEqual({ from: 2, to: 4 });
    expect(at(0, 0, 'wider')).toEqual({ from: 0, to: 1 });
    expect(at(4, 4, 'wider')).toEqual({ from: 3, to: 4 });
  });

  it('widens to the upper side on a tie or without probabilities', () => {
    expect(at(2, 2, 'wider', lineOf([0.1, 0.3, 0.1, 0.3, 0.2]))).toEqual({ from: 2, to: 3 });
    expect(at(2, 2, 'wider', NO_VIEW)).toEqual({ from: 2, to: 3 });
    expect(at(2, 2, 'wider', lineOf([0.1, 0.9, 0.1, null, 0.2]))).toEqual({ from: 2, to: 3 });
  });

  it('narrows by dropping the less likely end, the upper end on a tie or without probabilities', () => {
    expect(at(1, 3, 'narrower', lineOf([0.1, 0.1, 0.5, 0.3, 0.0]))).toEqual({ from: 2, to: 3 }); // lower end less likely
    expect(at(1, 3, 'narrower', lineOf([0.1, 0.3, 0.5, 0.1, 0.0]))).toEqual({ from: 1, to: 2 }); // upper end less likely
    expect(at(1, 3, 'narrower', lineOf([0.1, 0.2, 0.5, 0.2, 0.0]))).toEqual({ from: 1, to: 2 }); // tie
    expect(at(1, 3, 'narrower', NO_VIEW)).toEqual({ from: 1, to: 2 });
  });

  it('never narrows below one outcome', () => {
    expect(at(2, 2, 'narrower')).toBeNull();
    expect(at(1, 2, 'narrower', lineOf([0.1, 0.1, 0.5, 0.2, 0.1]))).toEqual({ from: 2, to: 2 });
  });

  it('never makes a run of every outcome', () => {
    expect(at(0, 3, 'wider')).toBeNull(); // would be 0..4
    expect(at(1, 4, 'wider')).toBeNull();
    expect(at(0, 4, 'narrower')).toBeNull(); // already every outcome
    expect(at(0, 4, 'left')).toBeNull();
    expect(at(0, 4, 'right')).toBeNull();
    // A one-outcome line has no run that is not the whole line.
    expect(moveTarget(kind, { from: 0, to: 0 }, 'wider', lineOf([1]))).toBeNull();
  });

  it('is null for a run off the line or backwards', () => {
    expect(at(3, 5, 'left')).toBeNull();
    expect(at(-1, 1, 'right')).toBeNull();
    expect(at(3, 1, 'wider')).toBeNull();
  });
});

describe('cardUpdating', () => {
  const sent = (over: Partial<PayoffPresetSpec> = {}): PayoffPresetSpec => ({ kind: 'inside', from: 1, to: 3, quantity: 100, ...over });
  const used = (over: Partial<{ kind: PayoffPresetSpec['kind']; from: number; to: number; quantity: number }> = {}) => ({ kind: 'inside' as const, from: 1, to: 3, quantity: 100, ...over });

  it('is false when the push carries what was sent', () => {
    expect(cardUpdating(sent(), used())).toBe(false);
  });

  it('is true for a different kind or size', () => {
    expect(cardUpdating(sent(), used({ kind: 'outside' }))).toBe(true);
    expect(cardUpdating(sent(), used({ quantity: 200 }))).toBe(true);
  });

  it('is true for an end the sent spec set that differs', () => {
    expect(cardUpdating(sent(), used({ from: 2 }))).toBe(true);
    expect(cardUpdating(sent(), used({ to: 4 }))).toBe(true);
  });

  it('is answered by any resolved value for a null end, the core having chosen it', () => {
    expect(cardUpdating(sent({ from: null, to: null }), used({ from: 0, to: 4 }))).toBe(false);
    expect(cardUpdating(sent({ from: null }), used({ from: 0 }))).toBe(false);
    expect(cardUpdating(sent({ from: null }), used({ to: 4 }))).toBe(true); // the set end still has to match
    expect(cardUpdating(sent({ from: null, to: null, quantity: 100 }), used({ quantity: 300 }))).toBe(true);
  });

  it('ignores an end the kind does not use', () => {
    expect(cardUpdating(sent({ kind: 'above', from: 2, to: 4 }), used({ kind: 'above', from: 2, to: 3 }))).toBe(false);
    expect(cardUpdating(sent({ kind: 'below', from: 2, to: 4 }), used({ kind: 'below', from: 0, to: 4 }))).toBe(false);
    expect(cardUpdating(sent({ kind: 'not', from: 2, to: 4 }), used({ kind: 'not', from: 2, to: 2 }))).toBe(false);
    expect(cardUpdating(sent({ kind: 'above', from: 2 }), used({ kind: 'above', from: 3, to: 3 }))).toBe(true);
    expect(cardUpdating(sent({ kind: 'below', to: 2 }), used({ kind: 'below', from: 0, to: 3 }))).toBe(true);
  });

  it('is false for a card with no push to compare', () => {
    expect(cardUpdating(sent(), null)).toBe(false);
  });
});
