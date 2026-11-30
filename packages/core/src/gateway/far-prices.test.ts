import { describe, expect, it } from 'vitest';
import { FEED_SILENCE_LIMIT_MS, type GatewayBook } from './gateway';
import { FAR_ASKS, FAR_BIDS, farPrices, FIT_GAP_MS, FIT_TRIES, FIT_WAIT_LINE, UNFIT_LINE } from './far-prices';

/**
 * The old resting band's arithmetic these tests measure the far prices by (the band itself is gone, fluffyfiesta's decision 28 point 3; far-prices.ts keeps its
 * prices within 10 cents of the midpoint, the old band's edges). `behind`: at or behind the best price on its own side. `inside`: within 10 cents
 * (1000 units) of the midpoint, from the doubled midpoint so a half-unit midpoint is exact.
 */
const behind = (bookSide: 'bid' | 'ask', p: number, bid: number, ask: number): boolean => (bookSide === 'bid' ? p <= bid : p >= ask);
const inside = (p: number, bid: number, ask: number): boolean => Math.abs(2 * p - (bid + ask)) <= 2 * 1000;

const book = (over: Partial<GatewayBook> = {}): GatewayBook => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 3000, bestAsk: 3100, ...over });
const at = (bestBid: number | null, bestAsk: number | null): GatewayBook => book({ bestBid, bestAsk });

describe('the constants', () => {
  it('four bids and two asks', () => {
    expect(FAR_BIDS).toBe(4);
    expect(FAR_ASKS).toBe(2);
  });

  it('the unfit line asks for another market, and has no price or ticker', () => {
    expect(UNFIT_LINE).toContain('choose another market');
    expect(UNFIT_LINE).not.toMatch(/\d{3,}/);
  });

  it('an unfit book is read again every second, up to 60 times, with a fixed line without a price or ticker', () => {
    expect(FIT_TRIES).toBe(60);
    expect(FIT_GAP_MS).toBe(1000);
    expect(FIT_WAIT_LINE).toBe("waiting: the market's book is unfit for the moment (an empty side, a wide spread, or prices near the ends)");
    expect(FIT_WAIT_LINE).not.toMatch(/\d{3,}/);
  });
});

describe('a book that is not live', () => {
  it.each([
    ['no book', undefined],
    ['the feed not live', book({ feedLive: false })],
    ['the book not reliable', book({ reliable: false })],
    ['no silence reading', book({ silentMs: undefined })],
    ['a negative silence', book({ silentMs: -1 })],
    ['a silence that is NaN', book({ silentMs: Number.NaN })],
    ['an infinite silence', book({ silentMs: Number.POSITIVE_INFINITY })],
    ['a silence over 30 s', book({ silentMs: 30_001 })],
    ['a silence of 30 s and 1 ms over, by the limit', book({ silentMs: FEED_SILENCE_LIMIT_MS + 1 })],
  ] as Array<[string, GatewayBook | undefined]>)('%s: not-live', (_name, b) => {
    expect(farPrices(b)).toEqual({ kind: 'not-live' });
  });

  it.each([1, 'true', undefined, null, 0, ''])('a feedLive that is not exactly true (%s): not-live', (v) => {
    expect(farPrices(book({ feedLive: v as unknown as boolean }))).toEqual({ kind: 'not-live' });
  });

  it.each([1, 'true', undefined, null, 0, ''])('a reliable that is not exactly true (%s): not-live', (v) => {
    expect(farPrices(book({ reliable: v as unknown as boolean }))).toEqual({ kind: 'not-live' });
  });

  it('is judged before the sides: a book that is not live with an empty side is not-live, not unfit', () => {
    expect(farPrices(book({ feedLive: false, bestBid: null }))).toEqual({ kind: 'not-live' });
    expect(farPrices(book({ silentMs: 30_001, bestAsk: null }))).toEqual({ kind: 'not-live' });
  });

  it('a book that is not an object is not-live', () => {
    expect(farPrices(null as unknown as GatewayBook)).toEqual({ kind: 'not-live' });
    expect(farPrices('book' as unknown as GatewayBook)).toEqual({ kind: 'not-live' });
  });

  it('exactly 30 s of silence, and none, are live', () => {
    expect(FEED_SILENCE_LIMIT_MS).toBe(30_000);
    expect(farPrices(book({ silentMs: 30_000 })).kind).toBe('prices');
    expect(farPrices(book({ silentMs: 0 })).kind).toBe('prices');
  });
});

describe('a book that is unfit', () => {
  it('an empty side', () => {
    expect(farPrices(at(null, 3100))).toEqual({ kind: 'unfit' });
    expect(farPrices(at(3000, null))).toEqual({ kind: 'unfit' });
    expect(farPrices(at(null, null))).toEqual({ kind: 'unfit' });
  });

  it.each([0, 10_000, 1.5, -5, Number.NaN, Number.POSITIVE_INFINITY])('a bid that is not a price (%s)', (bid) => {
    expect(farPrices(at(bid, 5000))).toEqual({ kind: 'unfit' });
  });

  it.each([0, 10_000, 1.5, -5, Number.NaN, Number.POSITIVE_INFINITY])('an ask that is not a price (%s)', (ask) => {
    expect(farPrices(at(5000, ask))).toEqual({ kind: 'unfit' });
  });

  it('a fractional best price in the middle of the range is unfit, though the same book with whole prices fits', () => {
    expect(farPrices(at(3000, 3100)).kind).toBe('prices');
    expect(farPrices(at(3000.5, 3100))).toEqual({ kind: 'unfit' });
    expect(farPrices(at(3000, 3100.5))).toEqual({ kind: 'unfit' });
    expect(farPrices(at(3000.5, 3100.5))).toEqual({ kind: 'unfit' });
  });

  it('a side that is not a number', () => {
    expect(farPrices(book({ bestBid: '3000' as unknown as number }))).toEqual({ kind: 'unfit' });
    expect(farPrices(book({ bestAsk: undefined as unknown as number }))).toEqual({ kind: 'unfit' });
  });

  it('a crossed book (the bid above the ask)', () => {
    expect(farPrices(at(3200, 3100))).toEqual({ kind: 'unfit' });
    expect(farPrices(at(3101, 3100))).toEqual({ kind: 'unfit' });
  });

  it('a locked book (the bid equal to the ask)', () => {
    expect(farPrices(at(3100, 3100))).toEqual({ kind: 'unfit' });
  });

  it('a bid of 1 and an ask of 9999 are prices, but too far apart', () => {
    expect(farPrices(at(1, 9999))).toEqual({ kind: 'unfit' });
  });

  describe('the spread, from the bid side: the fourth bid must rest at least a cent below the best bid (low edge at most bid - 400)', () => {
    it('a bid of 3000 with an ask of 4200 fits: bids 2600 to 2900, the last exactly a cent below', () => {
      expect(farPrices(at(3000, 4200))).toEqual({ kind: 'prices', bids: [2600, 2700, 2800, 2900], asks: [4600, 4500] });
    });

    it('a bid of 3000 with an ask of 4201 is unfit (the low edge rounds up to 2700)', () => {
      expect(farPrices(at(3000, 4201))).toEqual({ kind: 'unfit' });
    });

    it('a bid of 3000 with an ask of 4300 is unfit', () => {
      expect(farPrices(at(3000, 4300))).toEqual({ kind: 'unfit' });
    });

    it('with the low edge clamped at 100: a bid of 500 fits, 499 does not (the fourth bid at 400 against the best bid at 500)', () => {
      expect(farPrices(at(500, 600))).toEqual({ kind: 'prices', bids: [100, 200, 300, 400], asks: [1500, 1400] });
      expect(farPrices(at(499, 600))).toEqual({ kind: 'unfit' });
    });
  });

  describe('the spread, from the ask side: the second ask must rest at least a cent above the best ask (high edge at least ask + 200)', () => {
    it('with the high edge clamped at 9900: an ask of 9700 fits, 9701 does not', () => {
      expect(farPrices(at(9600, 9700))).toEqual({ kind: 'prices', bids: [8700, 8800, 8900, 9000], asks: [9900, 9800] });
      expect(farPrices(at(9600, 9701))).toEqual({ kind: 'unfit' });
    });

    it('an ask of 9800 or 9999 is unfit', () => {
      expect(farPrices(at(9700, 9800))).toEqual({ kind: 'unfit' });
      expect(farPrices(at(9900, 9999))).toEqual({ kind: 'unfit' });
    });

    it('the ask side alone makes a book near the top unfit, whatever the bids', () => {
      // bid 9650, ask 9701: the bids fit (low 8700, fourth 9000 <= 9250) but the second ask cannot rest above 9701
      expect(farPrices(at(9650, 9701))).toEqual({ kind: 'unfit' });
    });
  });
});

describe('the prices of a fit book', () => {
  it('a whole-cent midpoint (bid 3000, ask 3100): the band is 2050 to 4050, so the edges are 2100 and 4000', () => {
    expect(farPrices(at(3000, 3100))).toEqual({ kind: 'prices', bids: [2100, 2200, 2300, 2400], asks: [4000, 3900] });
  });

  it('a midpoint between two ticks (bid 3000, ask 3150): 3075, the band 2075 to 4075, so the edges are 2100 and 4000', () => {
    expect(farPrices(at(3000, 3150))).toEqual({ kind: 'prices', bids: [2100, 2200, 2300, 2400], asks: [4000, 3900] });
  });

  it('a midpoint between two ticks that rounds the edges inward (bid 3000, ask 3250): the band 2125 to 4125, so 2200 and 4100', () => {
    expect(farPrices(at(3000, 3250))).toEqual({ kind: 'prices', bids: [2200, 2300, 2400, 2500], asks: [4100, 4000] });
  });

  it('sub-penny best prices (bid 3005, ask 3012): the band is 2058.5 to 4058.5, so the edges are 2100 and 4000', () => {
    expect(farPrices(at(3005, 3012))).toEqual({ kind: 'prices', bids: [2100, 2200, 2300, 2400], asks: [4000, 3900] });
  });

  it('a book near the bottom: the low edge clamps at 100 (bid 600, ask 700)', () => {
    expect(farPrices(at(600, 700))).toEqual({ kind: 'prices', bids: [100, 200, 300, 400], asks: [1600, 1500] });
  });

  it('a book near the top: the high edge clamps at 9900 (bid 9300, ask 9400)', () => {
    expect(farPrices(at(9300, 9400))).toEqual({ kind: 'prices', bids: [8400, 8500, 8600, 8700], asks: [9900, 9800] });
  });

  it('is the same however fresh the book is (silence of 0 to 30 s) and does not read the other fields', () => {
    expect(farPrices(book({ silentMs: 29_999 }))).toEqual(farPrices(book({ silentMs: 0 })));
  });
});

describe('the prices of many books', () => {
  const bids: number[] = [];
  for (let b = 100; b <= 9_800; b += 100) bids.push(b);
  for (const odd of [1, 5, 50, 499, 3005, 9_650, 9_998]) bids.push(odd);
  const spreads = [1, 7, 50, 100, 150, 250, 500, 999, 1_000, 1_001, 1_200, 1_201, 1_500, 2_000, 5_000];

  const books: Array<{ bid: number; ask: number; result: ReturnType<typeof farPrices> }> = [];
  for (const bid of bids) {
    for (const spread of spreads) {
      const ask = bid + spread;
      if (ask > 9_999) continue;
      books.push({ bid, ask, result: farPrices(at(bid, ask)) });
    }
  }

  it('covers plenty of fit books and some unfit ones, never not-live', () => {
    const fit = books.filter((b) => b.result.kind === 'prices');
    expect(fit.length).toBeGreaterThan(300);
    expect(books.some((b) => b.result.kind === 'unfit')).toBe(true);
    expect(books.every((b) => b.result.kind !== 'not-live')).toBe(true);
  });

  it('gives every price as a whole cent, inside the band, behind the best price on its side by a cent or more', () => {
    for (const { bid, ask, result } of books) {
      if (result.kind !== 'prices') continue;
      expect(result.bids).toHaveLength(FAR_BIDS);
      expect(result.asks).toHaveLength(FAR_ASKS);
      for (const p of result.bids) expect(behind('bid', p, bid, ask)).toBe(true);
      for (const p of result.asks) expect(behind('ask', p, bid, ask)).toBe(true);
      for (const p of [...result.bids, ...result.asks]) {
        expect(p % 100).toBe(0);
        // Within the old band's 10 cents of the midpoint.
        expect(inside(p, bid, ask)).toBe(true);
        expect(p).toBeGreaterThanOrEqual(100);
        expect(p).toBeLessThanOrEqual(9_900);
      }
      for (const p of result.bids) expect(p).toBeLessThanOrEqual(bid - 100);
      for (const p of result.asks) expect(p).toBeGreaterThanOrEqual(ask + 100);
      // the bids rise a cent apart and the asks fall a cent apart
      result.bids.forEach((p, i) => expect(p).toBe((result.bids[0] as number) + i * 100));
      result.asks.forEach((p, i) => expect(p).toBe((result.asks[0] as number) - i * 100));
    }
  });

  it('puts the first bid at the band edge: no whole cent below it is inside the band, unless it is clamped at 100', () => {
    for (const { bid, ask, result } of books) {
      if (result.kind !== 'prices') continue;
      const first = result.bids[0] as number;
      if (first === 100) continue;
      // A cent lower is outside the old band's 10 cents of the midpoint.
      expect(inside(first - 100, bid, ask)).toBe(false);
    }
  });

  it('puts the first ask at the band edge: no whole cent above it is inside the band, unless it is clamped at 9900', () => {
    for (const { bid, ask, result } of books) {
      if (result.kind !== 'prices') continue;
      const first = result.asks[0] as number;
      if (first === 9_900) continue;
      // A cent higher is outside the old band's 10 cents of the midpoint.
      expect(inside(first + 100, bid, ask)).toBe(false);
    }
  });

  it('is fit for every book with a spread of 10 cents or less, a bid of 500 or more and an ask of 9700 or less', () => {
    for (const { bid, ask, result } of books) {
      if (ask - bid <= 1_000 && bid >= 500 && ask <= 9_700) expect(result.kind).toBe('prices');
    }
  });

  it('is unfit for every book with a spread over 12 cents', () => {
    for (const { bid, ask, result } of books) {
      if (ask - bid > 1_200) expect(result.kind).toBe('unfit');
    }
  });
});
