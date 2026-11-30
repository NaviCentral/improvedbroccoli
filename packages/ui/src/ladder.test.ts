import { describe, expect, it } from 'vitest';
import type { BookLevel } from '@improvedbroccoli/protocol';
import { buildLadder } from './ladder';

const bids: BookLevel[] = [
  { price: 4100, qty: 1000 },
  { price: 4000, qty: 2000 },
  { price: 3900, qty: 500 },
];
const asks: BookLevel[] = [
  { price: 4300, qty: 500 },
  { price: 4400, qty: 700 },
  { price: 4600, qty: 300 },
];

describe('buildLadder with a normal book', () => {
  const ladder = buildLadder({ bids, asks }, 10);

  it('finds the best prices, the spread and the mid', () => {
    expect(ladder.bestBid).toBe(4100);
    expect(ladder.bestAsk).toBe(4300);
    expect(ladder.spread).toBe(200);
    expect(ladder.mid).toBe(4200);
    expect(ladder.crossed).toBe(false);
  });

  it('puts the best bid first and builds the bid rows with running totals and widths', () => {
    expect(ladder.bids).toEqual([
      { price: 4100, qty: 1000, cumulative: 1000, width: 0.5 },
      { price: 4000, qty: 2000, cumulative: 3000, width: 1 },
      { price: 3900, qty: 500, cumulative: 3500, width: 0.25 },
    ]);
  });

  it('puts the highest ask at the top and the best ask last, the total counted from the best outwards', () => {
    expect(ladder.asks).toEqual([
      { price: 4600, qty: 300, cumulative: 1500, width: 0.15 },
      { price: 4400, qty: 700, cumulative: 1200, width: 0.35 },
      { price: 4300, qty: 500, cumulative: 500, width: 0.25 },
    ]);
  });

  it('hides nothing', () => {
    expect(ladder.hiddenBids).toBe(0);
    expect(ladder.hiddenAsks).toBe(0);
  });

  it('measures every width against the largest single size over both sides', () => {
    // The largest size, 2000, is a bid, and the asks are scaled by it too.
    expect(ladder.asks.every((r) => r.width <= 1)).toBe(true);
    expect(ladder.asks[2]!.width).toBe(500 / 2000);
  });

  it('does not change its input', () => {
    const b = JSON.parse(JSON.stringify(bids)) as BookLevel[];
    const a = JSON.parse(JSON.stringify(asks)) as BookLevel[];
    buildLadder({ bids: b, asks: a }, 2);
    expect(b).toEqual(bids);
    expect(a).toEqual(asks);
  });
});

describe('buildLadder perSide', () => {
  it('shows the best levels of each side and counts the rest as hidden', () => {
    const ladder = buildLadder({ bids, asks }, 2);
    expect(ladder.bids.map((r) => r.price)).toEqual([4100, 4000]);
    expect(ladder.asks.map((r) => r.price)).toEqual([4400, 4300]);
    expect(ladder.hiddenBids).toBe(1);
    expect(ladder.hiddenAsks).toBe(1);
  });

  it('totals only the rows shown', () => {
    const ladder = buildLadder({ bids, asks }, 2);
    expect(ladder.bids.map((r) => r.cumulative)).toEqual([1000, 3000]);
    expect(ladder.asks.map((r) => r.cumulative)).toEqual([1200, 500]);
  });

  it('keeps the best prices, spread and mid from the whole book', () => {
    const ladder = buildLadder({ bids, asks }, 1);
    expect(ladder.bestBid).toBe(4100);
    expect(ladder.bestAsk).toBe(4300);
    expect(ladder.spread).toBe(200);
    expect(ladder.mid).toBe(4200);
    expect(ladder.hiddenBids).toBe(2);
    expect(ladder.hiddenAsks).toBe(2);
  });

  it('scales widths by the largest size shown, not a hidden one', () => {
    const ladder = buildLadder(
      {
        bids: [
          { price: 4100, qty: 100 },
          { price: 4000, qty: 5000 },
        ],
        asks: [{ price: 4300, qty: 200 }],
      },
      1,
    );
    expect(ladder.bids[0]!.width).toBe(0.5);
    expect(ladder.asks[0]!.width).toBe(1);
    expect(ladder.hiddenBids).toBe(1);
    expect(ladder.hiddenAsks).toBe(0);
  });

  it('hides nothing when perSide equals the number of levels, and when it exceeds it', () => {
    expect(buildLadder({ bids, asks }, 3).hiddenBids).toBe(0);
    expect(buildLadder({ bids, asks }, 3).bids).toHaveLength(3);
    expect(buildLadder({ bids, asks }, 50).hiddenAsks).toBe(0);
    expect(buildLadder({ bids, asks }, 50).asks).toHaveLength(3);
  });

  it('shows no rows for perSide 0, hides them all, and still reports the best prices', () => {
    const ladder = buildLadder({ bids, asks }, 0);
    expect(ladder.bids).toEqual([]);
    expect(ladder.asks).toEqual([]);
    expect(ladder.hiddenBids).toBe(3);
    expect(ladder.hiddenAsks).toBe(3);
    expect(ladder.bestBid).toBe(4100);
    expect(ladder.bestAsk).toBe(4300);
  });
});

describe('buildLadder with a crossed book', () => {
  it('flags it, gives no spread, and keeps the mid', () => {
    const ladder = buildLadder({ bids: [{ price: 4400, qty: 100 }], asks: [{ price: 4300, qty: 100 }] }, 5);
    expect(ladder.crossed).toBe(true);
    expect(ladder.spread).toBeNull();
    expect(ladder.mid).toBe(4350);
    expect(ladder.bestBid).toBe(4400);
    expect(ladder.bestAsk).toBe(4300);
    expect(ladder.bids).toHaveLength(1);
    expect(ladder.asks).toHaveLength(1);
  });

  it('counts a locked book (best bid equal to best ask) as crossed', () => {
    const ladder = buildLadder({ bids: [{ price: 4300, qty: 100 }], asks: [{ price: 4300, qty: 100 }] }, 5);
    expect(ladder.crossed).toBe(true);
    expect(ladder.spread).toBeNull();
    expect(ladder.mid).toBe(4300);
  });

  it('has a spread of 1 unit just below crossing', () => {
    const ladder = buildLadder({ bids: [{ price: 4299, qty: 100 }], asks: [{ price: 4300, qty: 100 }] }, 5);
    expect(ladder.crossed).toBe(false);
    expect(ladder.spread).toBe(1);
    expect(ladder.mid).toBe(4299.5);
  });
});

describe('buildLadder with empty sides', () => {
  it('has no asks, spread or mid when the ask side is empty', () => {
    const ladder = buildLadder({ bids, asks: [] }, 10);
    expect(ladder.asks).toEqual([]);
    expect(ladder.bids).toHaveLength(3);
    expect(ladder.bestBid).toBe(4100);
    expect(ladder.bestAsk).toBeNull();
    expect(ladder.spread).toBeNull();
    expect(ladder.mid).toBeNull();
    expect(ladder.crossed).toBe(false);
    expect(ladder.hiddenAsks).toBe(0);
  });

  it('has no bids, spread or mid when the bid side is empty, and scales widths by the asks', () => {
    const ladder = buildLadder({ bids: [], asks }, 10);
    expect(ladder.bids).toEqual([]);
    expect(ladder.asks.map((r) => r.price)).toEqual([4600, 4400, 4300]);
    expect(ladder.asks[1]!.width).toBe(1);
    expect(ladder.bestBid).toBeNull();
    expect(ladder.bestAsk).toBe(4300);
    expect(ladder.spread).toBeNull();
    expect(ladder.mid).toBeNull();
    expect(ladder.crossed).toBe(false);
  });

  it('is entirely empty when both sides are', () => {
    expect(buildLadder({ bids: [], asks: [] }, 10)).toEqual({
      asks: [],
      bids: [],
      bestBid: null,
      bestAsk: null,
      spread: null,
      mid: null,
      crossed: false,
      hiddenBids: 0,
      hiddenAsks: 0,
    });
  });

  it('gives zero widths, not NaN, when every shown size is zero', () => {
    const ladder = buildLadder({ bids: [{ price: 4100, qty: 0 }], asks: [{ price: 4300, qty: 0 }] }, 5);
    expect(ladder.bids[0]!.width).toBe(0);
    expect(ladder.asks[0]!.width).toBe(0);
  });
});

describe('buildLadder ordering', () => {
  // The module does not sort: it trusts the core's order (bids highest first, asks lowest first). This pins that,
  // so a caller feeding unsorted levels is understood to get the first level as the best.
  it('takes the first level of each side as the best, and does not sort', () => {
    const ladder = buildLadder(
      {
        bids: [
          { price: 4000, qty: 1 },
          { price: 4100, qty: 1 },
        ],
        asks: [
          { price: 4400, qty: 1 },
          { price: 4300, qty: 1 },
        ],
      },
      10,
    );
    expect(ladder.bestBid).toBe(4000);
    expect(ladder.bestAsk).toBe(4400);
    expect(ladder.bids.map((r) => r.price)).toEqual([4000, 4100]);
    expect(ladder.asks.map((r) => r.price)).toEqual([4300, 4400]);
  });
});
