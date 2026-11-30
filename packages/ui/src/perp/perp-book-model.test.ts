import { describe, expect, it } from 'vitest';
import { perpBook } from './perp-book-model';
import { perpPriceSpec } from './perp-price';

const BTC = perpPriceSpec({ contractSize: 100, underlyingMultiplier: 1_000_000, tickSize: 100 })!;

describe('the perp book', () => {
  it('puts each side best first with sizes, running totals and depth, and the spread in both terms', () => {
    // Served best last, as production did (kalshi-facts.md).
    const book = perpBook({ bids: [[5_950_000, 100], [5_960_000, 250]], asks: [[5_990_000, 50], [5_970_000, 150]] }, BTC);
    expect(book).toEqual({
      bids: [
        { price: 5_960_000, underlying: '59,600.00', perContract: '$5.9600', size: '2.5', total: '2.5', depth: 250 / 350 },
        { price: 5_950_000, underlying: '59,500.00', perContract: '$5.9500', size: '1', total: '3.5', depth: 1 },
      ],
      asks: [
        { price: 5_970_000, underlying: '59,700.00', perContract: '$5.9700', size: '1.5', total: '1.5', depth: 150 / 350 },
        { price: 5_990_000, underlying: '59,900.00', perContract: '$5.9900', size: '0.5', total: '2', depth: 200 / 350 },
      ],
      spread: '100.00 ($0.0100)',
      message: null,
    });
  });

  it('leaves out bad levels, has no spread with a side empty, and waits for the spec for the underlying', () => {
    const book = perpBook({ bids: [[0, 5], [5_000_000, 0], [1.5, 2], [5_000_000, 100]], asks: [] }, null);
    expect(book.bids).toEqual([{ price: 5_000_000, underlying: '—', perContract: '$5.0000', size: '1', total: '1', depth: 1 }]);
    expect(book.asks).toEqual([]);
    expect(book.spread).toBe('—');
    expect(book.message).toBeNull();
    expect(perpBook({ bids: [[0, 5]], asks: [] }, BTC).message).toBe('no orders on the book');
    expect(perpBook(null, BTC)).toEqual({ bids: [], asks: [], spread: '—', message: 'no orders on the book' });
  });

  it('says loading before the first read, and no such perp once the market read said so', () => {
    expect(perpBook(undefined, BTC)).toEqual({ bids: [], asks: [], spread: '—', message: 'loading' });
    expect(perpBook({ bids: [[5_000_000, 100]], asks: [] }, BTC, true)).toEqual({ bids: [], asks: [], spread: '—', message: 'no such perp' });
  });
});
