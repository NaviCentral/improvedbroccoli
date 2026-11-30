/**
 * The take's slippage limit (fluffyfiesta's decisions 15 cut 3, 26 point 3 and 28): it counts from the better for the owner of the price shown and the best opposite
 * price, on the market's own grid, in the order side's own terms; for every price shown it is a price the gateway's own check 11 lets through on the
 * same book, never more than 3 ticks through the price shown; it fails closed in its rules' order; and `takeSlippageView` maps it for the window.
 */
import { describe, expect, it } from 'vitest';
import { judgeSlippage } from '../gateway/price-band';
import { takeLimit, takeSlippageView } from './ticket-band';

/** The 1-cent grid. */
const CENTS = [{ start: 0, end: 10_000, step: 100 }];
const lim = (side: 'yes' | 'no', bookSide: 'bid' | 'ask', shown: unknown, bestBid: unknown, bestAsk: unknown, priceRanges: unknown = CENTS) =>
  takeLimit({ side, bookSide, shown, bestBid, bestAsk, priceRanges });

describe('takeLimit', () => {
  it('counts 3 ticks up from the lower of the price shown and the best ask for a bid, down from the higher of the price shown and the best bid for an ask', () => {
    // A YES buy (a bid) shown at 51 cents: the ask rose to 53 (3 ticks through 51, not 53), or fell to 48 (3 ticks through 48, not 51).
    expect(lim('yes', 'bid', 5100, 4900, 5300)).toEqual({ kind: 'limit', yesPrice: 5400, price: 5400 });
    expect(lim('yes', 'bid', 5100, 4500, 4800)).toEqual({ kind: 'limit', yesPrice: 5100, price: 5100 });
    // A YES sell (an ask) shown at 49 cents: the bid fell to 47 (through 49), or rose to 51 (through 51).
    expect(lim('yes', 'ask', 4900, 4700, 5000)).toEqual({ kind: 'limit', yesPrice: 4600, price: 4600 });
    expect(lim('yes', 'ask', 4900, 5100, 5300)).toEqual({ kind: 'limit', yesPrice: 4800, price: 4800 });
  });

  it('gives a NO order its limit as $1 less the YES limit', () => {
    // A NO buy at 51 cents is a YES ask at 49; a NO sell at 49 cents is a YES bid at 51.
    expect(lim('no', 'ask', 4900, 4900, 5100)).toEqual({ kind: 'limit', yesPrice: 4600, price: 5400 });
    expect(lim('no', 'bid', 5100, 4900, 5100)).toEqual({ kind: 'limit', yesPrice: 5400, price: 4600 });
  });

  it("counts the steps of the market's own grid, and stops at the grid's end", () => {
    // A tapered grid: 0.1 cent below 10 cents and above 90, 1 cent between.
    const tapered = [{ start: 0, end: 1000, step: 10 }, { start: 1000, end: 9000, step: 100 }, { start: 9000, end: 10_000, step: 10 }];
    expect(lim('yes', 'bid', 500, 400, 500, tapered)).toMatchObject({ kind: 'limit', yesPrice: 530 });
    expect(lim('yes', 'ask', 9500, 9500, 9600, tapered)).toMatchObject({ kind: 'limit', yesPrice: 9470 });
    // On the 1-cent grid only 99 cents is left above an ask at 98, and only 1 cent below a bid at 2.
    expect(lim('yes', 'bid', 9800, 9700, 9800)).toMatchObject({ kind: 'limit', yesPrice: 9900 });
    expect(lim('yes', 'ask', 200, 200, 300)).toMatchObject({ kind: 'limit', yesPrice: 100 });
  });

  it("is, for every price shown on the grid, a price the gateway's check 11 lets through on the same book, and never more than 3 ticks through the price shown", () => {
    const books: [number | null, number | null][] = [[4900, 5100], [100, 9900], [4000, 4100], [null, 5000], [5000, null], [9800, 9900], [100, 200]];
    for (const [bid, ask] of books) {
      for (let shown = 100; shown <= 9900; shown += 100) {
        for (const bookSide of ['bid', 'ask'] as const) {
          const l = lim('yes', bookSide, shown, bid, ask);
          const opposite = bookSide === 'bid' ? ask : bid;
          expect(l.kind).toBe(opposite === null ? 'nothing-to-fill' : 'limit');
          if (l.kind !== 'limit') continue;
          expect(judgeSlippage({ bookSide, yesPrice: l.yesPrice, bestBid: bid, bestAsk: ask, priceRanges: CENTS })).toBe('ok');
          expect(bookSide === 'bid' ? l.yesPrice <= shown + 300 : l.yesPrice >= shown - 300).toBe(true);
        }
      }
    }
  });

  it("fails closed in its rules' order: the sides, the book, the opposite side, the grid; and never throws", () => {
    // An order side or book side that is neither: no limit, before the book is looked at.
    expect(lim('maybe' as never, 'bid', 5100, 'x', null)).toEqual({ kind: 'off-grid' });
    expect(lim('yes', 'up' as never, 5100, 4900, 5100)).toEqual({ kind: 'off-grid' });
    // A side of the book that is neither a price nor empty, a crossed or a locked book: book-not-live, before an empty opposite side and the grid.
    const unreadable: [unknown, unknown][] = [['x', null], [undefined, 5100], [4900, 0], [4900, 10_000], [4900.5, 5100], [5100, 4900], [5000, 5000]];
    for (const [bid, ask] of unreadable) expect(lim('yes', 'bid', 5100, bid, ask, [])).toEqual({ kind: 'book-not-live' });
    // The opposite side empty: nothing to fill, before the grid. The order's own side empty is no matter.
    expect(lim('yes', 'bid', 5100, 4900, null, [])).toEqual({ kind: 'nothing-to-fill' });
    expect(lim('yes', 'ask', 4900, null, 5100, [])).toEqual({ kind: 'nothing-to-fill' });
    expect(lim('yes', 'bid', 5100, null, 5100)).toMatchObject({ kind: 'limit', yesPrice: 5400 });
    // No grid to count on: not a list, an empty or unusable one, one that throws when read, a base off it, or a price shown that isn't a price.
    for (const priceRanges of [undefined, null, [], [{ start: 0, end: 10_000, step: 0 }], [null], 'cents']) {
      expect(takeLimit({ side: 'yes', bookSide: 'bid', shown: 5100, bestBid: 4900, bestAsk: 5100, priceRanges })).toEqual({ kind: 'off-grid' });
    }
    expect(lim('yes', 'bid', 5100, 4900, 5050)).toEqual({ kind: 'off-grid' });
    for (const shown of [0, 10_000, 5100.5, '5100', undefined]) expect(lim('yes', 'bid', shown, 4900, 5100)).toEqual({ kind: 'off-grid' });
  });

  it("refuses a price shown off the market's grid (as the preview does), though the best opposite price it would count from is on it", () => {
    // A YES buy shown at 51.5 cents on the 1-cent grid with the ask at 51: the better of the two is on the grid, but the price shown isn't.
    expect(lim('yes', 'bid', 5150, 4900, 5100)).toEqual({ kind: 'off-grid' });
    expect(lim('yes', 'ask', 4950, 5000, 5300)).toEqual({ kind: 'off-grid' });
    expect(lim('no', 'ask', 4850, 4900, 5100)).toEqual({ kind: 'off-grid' });
    // On a tapered grid 50.5 cents is off it, 5.5 cents on it.
    const tapered = [{ start: 0, end: 1000, step: 10 }, { start: 1000, end: 9000, step: 100 }, { start: 9000, end: 10_000, step: 10 }];
    expect(lim('yes', 'bid', 5050, 4900, 5100, tapered)).toEqual({ kind: 'off-grid' });
    expect(lim('yes', 'bid', 550, 400, 500, tapered)).toMatchObject({ kind: 'limit', yesPrice: 530 });
    // The rules before the grid still come first: an empty opposite side is nothing to fill, a crossed book not live.
    expect(lim('yes', 'bid', 5150, 4900, null)).toEqual({ kind: 'nothing-to-fill' });
    expect(lim('yes', 'bid', 5150, 5100, 4900)).toEqual({ kind: 'book-not-live' });
  });
});

describe('takeSlippageView', () => {
  it("gives the window the limit in the order side's terms, nothing to fill, or unreadable for a book or a grid it can't count on", () => {
    expect(takeSlippageView({ kind: 'limit', yesPrice: 4600, price: 5400 })).toEqual({ kind: 'limit', price: 5400 });
    expect(takeSlippageView({ kind: 'nothing-to-fill' })).toEqual({ kind: 'nothing-to-fill' });
    expect(takeSlippageView({ kind: 'book-not-live' })).toEqual({ kind: 'unreadable' });
    expect(takeSlippageView({ kind: 'off-grid' })).toEqual({ kind: 'unreadable' });
  });
});
