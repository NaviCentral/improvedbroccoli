import { describe, expect, it } from 'vitest';
import type { PriceRange } from '../kalshi/types';
import { priceValidity } from '../pricing/ticks';
import { bookReadable, judgeSlippage, SLIPPAGE_TICKS, slippageBase, slippageLimit, wouldCross } from './price-band';

/**
 * The slippage limit (price-band.ts; fluffyfiesta's decision 15 cut 3, fluffyfiesta's decision 26 point 3, fluffyfiesta's decision 28 points 1 and 3): a take or a Close goes as a limit 3 steps of
 * the market's own price grid through the best opposite price. A bid (a YES buy or a NO sell) fills against the asks, an ask against the bids.
 */

/** A grid of every unit: every price from 1 to 9999 ($0.0001 apart, a hundredth of a cent) is valid. Not a grid Kalshi uses; it keeps the sums plain. */
const EVERY_UNIT: PriceRange[] = [{ start: 1, end: 9999, step: 1 }];
/** Kalshi's `linear_cent`: one range, a step of 1 cent (100 units). */
const LINEAR_CENT: PriceRange[] = [{ start: 0, end: 10000, step: 100 }];
/** Kalshi's `tapered_deci_cent`: a tenth of a cent (10 units) below 10 cents and above 90 cents, a cent between; the ranges share their end points. */
const TAPERED_DECI_CENT: PriceRange[] = [
  { start: 0, end: 1000, step: 10 },
  { start: 1000, end: 9000, step: 100 },
  { start: 9000, end: 10000, step: 10 },
];
/** Values that are not prices: a price is a whole number of $0.0001 from 1 to 9999. */
const NOT_PRICES: [string, unknown][] = [
  ['0', 0],
  ['10000', 10000],
  ['a fraction', 5000.5],
  ['NaN', Number.NaN],
  ['a string', '5000'],
  ['undefined', undefined],
  ['negative', -5000],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['an object', {}],
];
const NOT_SIDES = ['', 'BID', 'yes', null, undefined, 1] as unknown as 'bid'[];
const NOT_GRIDS: [string, unknown][] = [
  ['null', null],
  ['undefined', undefined],
  ['an object', {}],
  ['a string', 'x'],
  ['a range on its own, not in a list', { start: 1, end: 9999, step: 1 }],
];

const limit = (bookSide: 'bid' | 'ask', best: unknown, priceRanges: unknown = LINEAR_CENT) => slippageLimit({ bookSide, best, priceRanges });

describe('the slippage limit: the constant', () => {
  it('is 3 ticks', () => {
    expect(SLIPPAGE_TICKS).toBe(3);
  });
});

describe('slippageLimit: 3 steps of the grid through the best opposite price', () => {
  it("linear_cent: a bid counts up from the best ask (5000 gives 5300), an ask down from the best bid (5000 gives 4700)", () => {
    expect(limit('bid', 5000)).toBe(5300);
    expect(limit('ask', 5000)).toBe(4700);
  });
  it('a grid of every unit: 3 ticks is 3 units', () => {
    expect(limit('bid', 5010, EVERY_UNIT)).toBe(5013);
    expect(limit('ask', 5000, EVERY_UNIT)).toBe(4997);
  });
  it('counts grid prices, not cents: on a grid of 10 units, 3 ticks is 30 units', () => {
    const tens: PriceRange[] = [{ start: 10, end: 9990, step: 10 }];
    expect(limit('bid', 5010, tens)).toBe(5040);
    expect(limit('ask', 5000, tens)).toBe(4970);
  });
  it('tapered_deci_cent, across a range boundary: each range counts its own step', () => {
    // up from 8900: 9000 (the shared end point), then 9010 and 9020 in steps of a tenth of a cent
    expect(limit('bid', 8900, TAPERED_DECI_CENT)).toBe(9020);
    // up from 8800: 8900, 9000, 9010
    expect(limit('bid', 8800, TAPERED_DECI_CENT)).toBe(9010);
    // down from 1000 (the shared end point): 990, 980, 970
    expect(limit('ask', 1000, TAPERED_DECI_CENT)).toBe(970);
    // down from 1100: 1000, 990, 980
    expect(limit('ask', 1100, TAPERED_DECI_CENT)).toBe(980);
    // in the middle range, 3 cents
    expect(limit('bid', 5000, TAPERED_DECI_CENT)).toBe(5300);
    expect(limit('ask', 5000, TAPERED_DECI_CENT)).toBe(4700);
    // in the low and high ranges, 3 tenths of a cent
    expect(limit('ask', 500, TAPERED_DECI_CENT)).toBe(470);
    expect(limit('bid', 9500, TAPERED_DECI_CENT)).toBe(9530);
  });
  it('a grid that gets finer at both ends: the walk crosses from steps of 10 into steps of 1', () => {
    const edges: PriceRange[] = [
      { start: 1, end: 100, step: 1 },
      { start: 100, end: 9900, step: 10 },
      { start: 9900, end: 9999, step: 1 },
    ];
    expect(limit('ask', 120, edges)).toBe(99); // 110, 100, 99
    expect(limit('bid', 9880, edges)).toBe(9901); // 9890, 9900, 9901
  });
  it('is clamped at the top: fewer than 3 grid prices above the best ask gives the last one', () => {
    expect(limit('bid', 9800)).toBe(9900);
    expect(limit('bid', 9700)).toBe(9900);
    expect(limit('bid', 9998, EVERY_UNIT)).toBe(9999);
    expect(limit('bid', 9970, TAPERED_DECI_CENT)).toBe(9990);
  });
  it('is clamped at the bottom: fewer than 3 grid prices below the best bid gives the last one', () => {
    expect(limit('ask', 200)).toBe(100);
    expect(limit('ask', 300)).toBe(100);
    expect(limit('ask', 2, EVERY_UNIT)).toBe(1);
    expect(limit('ask', 30, TAPERED_DECI_CENT)).toBe(10);
  });
  it("gives the best price itself when it sits at the grid's end", () => {
    expect(limit('bid', 9900)).toBe(9900);
    expect(limit('ask', 100)).toBe(100);
    expect(limit('bid', 9999, EVERY_UNIT)).toBe(9999);
    expect(limit('ask', 1, EVERY_UNIT)).toBe(1);
    // a grid that stops short of 1 and 9999
    const middle: PriceRange[] = [{ start: 1000, end: 9000, step: 1 }];
    expect(limit('bid', 9000, middle)).toBe(9000);
    expect(limit('ask', 1000, middle)).toBe(1000);
  });
  it('agrees, for every price on the tapered grid and on linear_cent, with the grid price 3 places on (or the last one)', () => {
    for (const ranges of [TAPERED_DECI_CENT, LINEAR_CENT]) {
      const grid: number[] = [];
      for (let p = 1; p <= 9999; p += 1) if (priceValidity(p, ranges) === 'valid') grid.push(p);
      grid.forEach((best, at) => {
        expect(limit('bid', best, ranges)).toBe(grid[Math.min(at + SLIPPAGE_TICKS, grid.length - 1)]);
        expect(limit('ask', best, ranges)).toBe(grid[Math.max(at - SLIPPAGE_TICKS, 0)]);
      });
    }
  });
});

describe('slippageLimit: undefined when it cannot be read', () => {
  it('a best price off the grid', () => {
    expect(limit('bid', 5050)).toBeUndefined();
    expect(limit('ask', 5050)).toBeUndefined();
    expect(limit('bid', 5005, [{ start: 10, end: 9990, step: 10 }])).toBeUndefined();
    expect(limit('ask', 950, [{ start: 1000, end: 9000, step: 1 }])).toBeUndefined();
    expect(limit('ask', 1005, TAPERED_DECI_CENT)).toBeUndefined();
  });
  it('a best price that is not a price', () => {
    for (const [, best] of [...NOT_PRICES, ['null', null] as [string, unknown]]) {
      expect(limit('bid', best, EVERY_UNIT)).toBeUndefined();
      expect(limit('ask', best, EVERY_UNIT)).toBeUndefined();
    }
  });
  it('a grid that is not a list', () => {
    // called directly, since `limit` puts linear_cent in place of an undefined grid
    for (const [, priceRanges] of NOT_GRIDS) {
      expect(slippageLimit({ bookSide: 'bid', best: 5000, priceRanges })).toBeUndefined();
      expect(slippageLimit({ bookSide: 'ask', best: 5000, priceRanges })).toBeUndefined();
    }
  });
  it('a list that holds no usable range', () => {
    expect(limit('bid', 5000, [])).toBeUndefined();
    expect(limit('bid', 5000, [{ start: 1, end: 9999, step: 0 }])).toBeUndefined();
    expect(limit('ask', 5000, [{ start: 9999, end: 1, step: 1 }])).toBeUndefined();
  });
  it('a side that is neither bid nor ask', () => {
    for (const bookSide of NOT_SIDES) expect(limit(bookSide, 5000)).toBeUndefined();
  });
});

describe("slippageBase: the better for the owner of the shown price and the best opposite price", () => {
  const base = (bookSide: 'bid' | 'ask', shown: unknown, bestBid: unknown, bestAsk: unknown) => slippageBase({ bookSide, shown, bestBid, bestAsk });
  it('a bid takes the lower: the shown price when the ask rose, the ask when it fell', () => {
    expect(base('bid', 5000, 4800, 5200)).toBe(5000);
    expect(base('bid', 5000, 4700, 4800)).toBe(4800);
    expect(base('bid', 5000, 4900, 5000)).toBe(5000);
  });
  it('an ask takes the higher: the shown price when the bid fell, the bid when it rose', () => {
    expect(base('ask', 5000, 4800, 5200)).toBe(5000);
    expect(base('ask', 5000, 5200, 5300)).toBe(5200);
    expect(base('ask', 5000, 5000, 5100)).toBe(5000);
  });
  it('an empty opposite side gives undefined', () => {
    expect(base('bid', 5000, 4900, null)).toBeUndefined();
    expect(base('ask', 5000, null, 5100)).toBeUndefined();
  });
  it('a shown price or an opposite side that is not a price gives undefined', () => {
    for (const [, bad] of [...NOT_PRICES, ['null', null] as [string, unknown]]) {
      expect(base('bid', bad, 4900, 5100)).toBeUndefined();
      expect(base('ask', bad, 4900, 5100)).toBeUndefined();
      expect(base('bid', 5000, 4900, bad)).toBeUndefined();
      expect(base('ask', 5000, bad, 5100)).toBeUndefined();
    }
  });
  it('a side that is neither bid nor ask gives undefined', () => {
    for (const bookSide of NOT_SIDES) expect(base(bookSide, 5000, 4900, 5100)).toBeUndefined();
  });
});

describe("bookReadable: check 11's book rule, for every order", () => {
  const readable = (bestBid: unknown, bestAsk: unknown) => bookReadable({ bestBid, bestAsk });
  it('a book with the bid below the ask is readable, one unit apart and at the ends included', () => {
    expect(readable(4000, 6000)).toBe(true);
    expect(readable(5000, 5001)).toBe(true);
    expect(readable(1, 9999)).toBe(true);
  });
  it('an empty side, or both, is readable', () => {
    expect(readable(null, 6000)).toBe(true);
    expect(readable(4000, null)).toBe(true);
    expect(readable(null, null)).toBe(true);
  });
  it('a crossed or locked book is not', () => {
    for (const [bestBid, bestAsk] of [
      [5000, 5000],
      [5001, 5000],
      [6000, 4000],
      [9999, 1],
    ] as const) {
      expect(readable(bestBid, bestAsk)).toBe(false);
    }
  });
  it('a side that is neither a price nor null is not ($0 bid, $1 ask, a fraction, a non-number), whatever the other side', () => {
    for (const [, bad] of NOT_PRICES) {
      expect(readable(bad, 6000)).toBe(false);
      expect(readable(4000, bad)).toBe(false);
      expect(readable(bad, null)).toBe(false);
      expect(readable(null, bad)).toBe(false);
      expect(readable(bad, bad)).toBe(false);
    }
  });
});

type JudgeInput = Parameters<typeof judgeSlippage>[0];
/** Unless a test names them: the book at 5000 / 5100 on linear_cent, so a bid's limit is 5400 and an ask's 4700. */
const judge = (i: Partial<JudgeInput> & { bookSide: 'bid' | 'ask'; yesPrice: unknown }) =>
  judgeSlippage({ bestBid: 5000, bestAsk: 5100, priceRanges: LINEAR_CENT, ...i });

describe('judgeSlippage: check 11 for a take or a Close', () => {
  it('at the limit is ok', () => {
    expect(judge({ bookSide: 'bid', yesPrice: 5400 })).toBe('ok');
    expect(judge({ bookSide: 'ask', yesPrice: 4700 })).toBe('ok');
  });
  it('one tick past the limit is slippage, and so is one unit past it', () => {
    expect(judge({ bookSide: 'bid', yesPrice: 5500 })).toBe('slippage');
    expect(judge({ bookSide: 'ask', yesPrice: 4600 })).toBe('slippage');
    expect(judge({ bookSide: 'bid', yesPrice: 5401 })).toBe('slippage');
    expect(judge({ bookSide: 'ask', yesPrice: 4699 })).toBe('slippage');
    expect(judge({ bookSide: 'bid', yesPrice: 9999 })).toBe('slippage');
    expect(judge({ bookSide: 'ask', yesPrice: 1 })).toBe('slippage');
  });
  it('the passive side of the limit is ok, up to and past the best opposite price (whether it crosses is check 13)', () => {
    for (const yesPrice of [5100, 5300, 5000, 100, 1]) expect(judge({ bookSide: 'bid', yesPrice })).toBe('ok');
    for (const yesPrice of [5000, 4800, 5100, 9900, 9999]) expect(judge({ bookSide: 'ask', yesPrice })).toBe('ok');
  });
  it('judges against the opposite side only: a bid by the best ask, an ask by the best bid', () => {
    // book 4000 / 6000: a bid's limit is 6300, an ask's 3700
    expect(judge({ bookSide: 'bid', yesPrice: 6300, bestBid: 4000, bestAsk: 6000 })).toBe('ok');
    expect(judge({ bookSide: 'bid', yesPrice: 6400, bestBid: 4000, bestAsk: 6000 })).toBe('slippage');
    expect(judge({ bookSide: 'ask', yesPrice: 3700, bestBid: 4000, bestAsk: 6000 })).toBe('ok');
    expect(judge({ bookSide: 'ask', yesPrice: 3600, bestBid: 4000, bestAsk: 6000 })).toBe('slippage');
    // the order's own side may be empty
    expect(judge({ bookSide: 'bid', yesPrice: 5400, bestBid: null })).toBe('ok');
    expect(judge({ bookSide: 'ask', yesPrice: 4700, bestAsk: null })).toBe('ok');
  });
  it('counts the grid, as slippageLimit does: on tapered_deci_cent through 9000, on a grid of every unit 3 units', () => {
    expect(judge({ bookSide: 'bid', yesPrice: 9020, bestBid: 8800, bestAsk: 8900, priceRanges: TAPERED_DECI_CENT })).toBe('ok');
    expect(judge({ bookSide: 'bid', yesPrice: 9030, bestBid: 8800, bestAsk: 8900, priceRanges: TAPERED_DECI_CENT })).toBe('slippage');
    expect(judge({ bookSide: 'ask', yesPrice: 970, bestBid: 1000, bestAsk: 1100, priceRanges: TAPERED_DECI_CENT })).toBe('ok');
    expect(judge({ bookSide: 'ask', yesPrice: 960, bestBid: 1000, bestAsk: 1100, priceRanges: TAPERED_DECI_CENT })).toBe('slippage');
    expect(judge({ bookSide: 'ask', yesPrice: 4997, bestBid: 5000, bestAsk: 5010, priceRanges: EVERY_UNIT })).toBe('ok');
    expect(judge({ bookSide: 'ask', yesPrice: 4996, bestBid: 5000, bestAsk: 5010, priceRanges: EVERY_UNIT })).toBe('slippage');
  });
  it("near the grid's end the limit is fewer ticks, never more", () => {
    // best ask 9800: only 9900 lies above it on linear_cent
    expect(judge({ bookSide: 'bid', yesPrice: 9900, bestBid: 9700, bestAsk: 9800 })).toBe('ok');
    expect(judge({ bookSide: 'bid', yesPrice: 9901, bestBid: 9700, bestAsk: 9800 })).toBe('slippage');
    // best bid 100, the grid's lowest price: the limit is the bid itself
    expect(judge({ bookSide: 'ask', yesPrice: 100, bestBid: 100, bestAsk: 200 })).toBe('ok');
    expect(judge({ bookSide: 'ask', yesPrice: 99, bestBid: 100, bestAsk: 200 })).toBe('slippage');
  });
});

describe('judgeSlippage: fail closed', () => {
  it('an empty opposite side is nothing-to-fill, for either side and with the whole book empty', () => {
    expect(judge({ bookSide: 'bid', yesPrice: 5400, bestAsk: null })).toBe('nothing-to-fill');
    expect(judge({ bookSide: 'ask', yesPrice: 4700, bestBid: null })).toBe('nothing-to-fill');
    expect(judge({ bookSide: 'bid', yesPrice: 5400, bestBid: null, bestAsk: null })).toBe('nothing-to-fill');
    expect(judge({ bookSide: 'ask', yesPrice: 4700, bestBid: null, bestAsk: null })).toBe('nothing-to-fill');
  });
  it('an empty opposite side comes before the grid', () => {
    expect(judge({ bookSide: 'bid', yesPrice: 5400, bestAsk: null, priceRanges: null })).toBe('nothing-to-fill');
  });
  it('a crossed or locked book is unreadable, for either side, before the grid', () => {
    for (const bookSide of ['bid', 'ask'] as const) {
      for (const [bestBid, bestAsk] of [
        [5000, 5000],
        [5100, 5000],
        [5001, 5000],
        [6000, 4000],
      ] as const) {
        expect(judge({ bookSide, yesPrice: 5000, bestBid, bestAsk })).toBe('unreadable');
        expect(judge({ bookSide, yesPrice: 5000, bestBid, bestAsk, priceRanges: null })).toBe('unreadable');
      }
    }
    // a book one unit apart is readable
    expect(judge({ bookSide: 'bid', yesPrice: 5003, bestBid: 5000, bestAsk: 5001, priceRanges: EVERY_UNIT })).toBe('ok');
  });
  it('a side of the book that is neither a price nor null is unreadable: the opposite side or the own one, never nothing-to-fill', () => {
    for (const bookSide of ['bid', 'ask'] as const) {
      for (const [, bad] of NOT_PRICES) {
        expect(judge({ bookSide, yesPrice: 5000, bestBid: bad })).toBe('unreadable');
        expect(judge({ bookSide, yesPrice: 5000, bestAsk: bad })).toBe('unreadable');
        expect(judge({ bookSide, yesPrice: 5000, bestBid: bad, bestAsk: null })).toBe('unreadable');
        expect(judge({ bookSide, yesPrice: 5000, bestBid: null, bestAsk: bad })).toBe('unreadable');
      }
    }
  });
  it("an order price that isn't a price is unreadable, judged before the book", () => {
    for (const bookSide of ['bid', 'ask'] as const) {
      for (const [, yesPrice] of [...NOT_PRICES, ['null', null] as [string, unknown]]) {
        expect(judge({ bookSide, yesPrice })).toBe('unreadable');
        expect(judge({ bookSide, yesPrice, bestBid: null, bestAsk: null })).toBe('unreadable');
      }
    }
  });
  it('a side that is neither bid nor ask is unreadable, whatever the book', () => {
    for (const bookSide of NOT_SIDES) {
      expect(judge({ bookSide, yesPrice: 5000 })).toBe('unreadable');
      expect(judge({ bookSide, yesPrice: 5000, bestBid: null, bestAsk: null })).toBe('unreadable');
    }
  });
  it('a grid that is not a list, or holds no usable range, is off-grid', () => {
    for (const [, priceRanges] of [...NOT_GRIDS, ['an empty list', []] as [string, unknown]]) {
      expect(judge({ bookSide: 'bid', yesPrice: 5100, priceRanges })).toBe('off-grid');
      expect(judge({ bookSide: 'ask', yesPrice: 5000, priceRanges })).toBe('off-grid');
    }
  });
  it('a best opposite price off the grid is off-grid', () => {
    expect(judge({ bookSide: 'bid', yesPrice: 5150, bestBid: 5000, bestAsk: 5150 })).toBe('off-grid');
    expect(judge({ bookSide: 'ask', yesPrice: 5050, bestBid: 5050, bestAsk: 5100 })).toBe('off-grid');
  });
  it("does not look at the order's own side's best price: it may be off the grid", () => {
    expect(judge({ bookSide: 'bid', yesPrice: 5400, bestBid: 5050, bestAsk: 5100 })).toBe('ok');
    expect(judge({ bookSide: 'ask', yesPrice: 4700, bestBid: 5000, bestAsk: 5050 })).toBe('ok');
  });
});

describe('wouldCross', () => {
  const cross = (i: { bookSide: 'bid' | 'ask'; yesPrice: unknown; bestBid?: unknown; bestAsk?: unknown }) =>
    wouldCross({ bestBid: 4000, bestAsk: 6000, ...i });

  it('a bid at the best ask crosses, above it crosses, below it does not', () => {
    expect(cross({ bookSide: 'bid', yesPrice: 6000 })).toBe(true);
    expect(cross({ bookSide: 'bid', yesPrice: 6001 })).toBe(true);
    expect(cross({ bookSide: 'bid', yesPrice: 9999 })).toBe(true);
    expect(cross({ bookSide: 'bid', yesPrice: 5999 })).toBe(false);
    expect(cross({ bookSide: 'bid', yesPrice: 1 })).toBe(false);
  });
  it('an ask at the best bid crosses, below it crosses, above it does not', () => {
    expect(cross({ bookSide: 'ask', yesPrice: 4000 })).toBe(true);
    expect(cross({ bookSide: 'ask', yesPrice: 3999 })).toBe(true);
    expect(cross({ bookSide: 'ask', yesPrice: 1 })).toBe(true);
    expect(cross({ bookSide: 'ask', yesPrice: 4001 })).toBe(false);
    expect(cross({ bookSide: 'ask', yesPrice: 9999 })).toBe(false);
  });
  it('a bid is judged against the asks only, an ask against the bids only', () => {
    expect(cross({ bookSide: 'bid', yesPrice: 6000, bestBid: null })).toBe(true);
    expect(cross({ bookSide: 'ask', yesPrice: 4000, bestAsk: null })).toBe(true);
    expect(cross({ bookSide: 'bid', yesPrice: 4000 })).toBe(false);
    expect(cross({ bookSide: 'ask', yesPrice: 6000 })).toBe(false);
  });
  it('an empty opposing side does not cross', () => {
    expect(cross({ bookSide: 'bid', yesPrice: 9999, bestAsk: null })).toBe(false);
    expect(cross({ bookSide: 'ask', yesPrice: 1, bestBid: null })).toBe(false);
  });
  for (const [name, v] of [
    ['0', 0],
    ['10000', 10000],
    ['a fraction', 5999.5],
    ['NaN', Number.NaN],
    ['a string', '4000'],
    ['undefined', undefined],
    ['negative', -1],
  ] as [string, unknown][]) {
    it(`an opposing side of ${name} does not cross`, () => {
      expect(cross({ bookSide: 'bid', yesPrice: 9999, bestAsk: v })).toBe(false);
      expect(cross({ bookSide: 'ask', yesPrice: 1, bestBid: v })).toBe(false);
    });
    it(`an order price of ${name} does not cross`, () => {
      expect(cross({ bookSide: 'bid', yesPrice: v })).toBe(false);
      expect(cross({ bookSide: 'ask', yesPrice: v })).toBe(false);
    });
  }
  it('an order price of null does not cross', () => {
    expect(cross({ bookSide: 'bid', yesPrice: null })).toBe(false);
    expect(cross({ bookSide: 'ask', yesPrice: null })).toBe(false);
  });
});
