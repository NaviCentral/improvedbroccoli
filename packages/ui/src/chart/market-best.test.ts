import type { LiveBook } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { LiveMarketState } from '../live-market-state';
import { bestPrice, followedBest, marketBest } from './market-best';

const book = (bids: number[], asks: number[], over: Partial<LiveBook> = {}): LiveBook => ({
  bids: bids.map((price) => ({ price, qty: 100 })),
  asks: asks.map((price) => ({ price, qty: 100 })),
  synced: true,
  reliable: true,
  unavailable: false,
  ...over,
});
const state = (over: Partial<Pick<LiveMarketState, 'book' | 'quote' | 'received'>>): Pick<LiveMarketState, 'book' | 'quote' | 'received'> => ({
  book: null,
  // Kalshi's update time is Unix seconds; the page's clock is ms.
  quote: { last: null, yesBid: 2800, yesAsk: 3400, volume: null, openInterest: null, ts: 1_000 },
  received: true,
  ...over,
});

describe('bestPrice', () => {
  it('takes a whole YES price from 1 to 9999 and nothing else', () => {
    expect(bestPrice(1)).toBe(1);
    expect(bestPrice(9999)).toBe(9999);
    for (const v of [0, 10000, -5, 25.5, null, undefined, Number.NaN]) expect(bestPrice(v)).toBeNull();
  });
});

describe('followedBest', () => {
  it('follows a sound book, its real levels only; an empty side gives none', () => {
    expect(followedBest(book([2800, 2700], [3400]), 1, 9998)).toEqual({ yesBid: 2800, yesAsk: 3400 });
    expect(followedBest(book([0, 2800], [3400, 10000]), 1, 9998)).toEqual({ yesBid: 2800, yesAsk: 3400 });
    expect(followedBest(book([], [3400]), 1, 9998)).toEqual({ yesBid: null, yesAsk: 3400 });
  });
  it('falls back to the quote on an unsound book or none', () => {
    expect(followedBest(null, 2800, 3400)).toEqual({ yesBid: 2800, yesAsk: 3400 });
    expect(followedBest(book([2800], [3400], { synced: false }), 2700, 3500)).toEqual({ yesBid: 2700, yesAsk: 3500 });
    expect(followedBest(book([2800], [3400], { reliable: false }), 2700, 3500)).toEqual({ yesBid: 2700, yesAsk: 3500 });
  });
});

describe('marketBest', () => {
  it('is nothing while the feed is not live', () => {
    expect(marketBest(state({ book: book([2800], [3400]) }), false, 1_000_000)).toEqual({ yesBid: null, yesAsk: null });
  });
  it("is the book's while it is sound, however old the quote", () => {
    expect(marketBest(state({ book: book([2800], [3400]) }), true, 1_000_000 + 10 * 60_000)).toEqual({ yesBid: 2800, yesAsk: 3400 });
  });
  it("is the quote's only while it is fresh, and nothing before real data came", () => {
    expect(marketBest(state({}), true, 1_000_000 + 30_000)).toEqual({ yesBid: 2800, yesAsk: 3400 });
    expect(marketBest(state({}), true, 1_000_000 + 10 * 60_000)).toEqual({ yesBid: null, yesAsk: null });
    expect(marketBest(state({ received: false }), true, 1_000_000)).toEqual({ yesBid: null, yesAsk: null });
  });
});
