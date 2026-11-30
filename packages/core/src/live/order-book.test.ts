/**
 * Pins the order of `OrderBook.levels(n)`: the page's ladder reads the levels as they come (docs/order-entry.md, "The book the ticket reads"),
 * so bids must be best first (highest price down) and asks best first (lowest price up), whatever order the snapshot or the deltas came in,
 * and cutting to `n` must keep the best `n`. The asks are the NO-side levels as they arrive, already in YES terms (`use_yes_price: true`):
 * no conversion happens in the book, so a NO level at the YES price 0.70 is a YES ask at 0.70.
 */
import { describe, expect, it } from 'vitest';
import { OrderBook } from './order-book';

const L = (price: number, qty: number) => ({ price, qty });

describe('OrderBook.levels', () => {
  const book = (): OrderBook => {
    const b = new OrderBook();
    // deliberately unsorted, with a zero-quantity level that must not appear
    b.snapshot([L(4000, 10), L(4500, 20), L(3000, 30), L(4200, 40), L(2000, 0)], [L(7000, 1), L(5500, 2), L(6000, 3), L(5800, 4), L(9000, 0)], 7);
    return b;
  };

  it('gives the bids best first (descending) and the asks best first (ascending), whatever order the snapshot came in', () => {
    const { bids, asks } = book().levels(10);
    expect(bids).toEqual([L(4500, 20), L(4200, 40), L(4000, 10), L(3000, 30)]);
    expect(asks).toEqual([L(5500, 2), L(5800, 4), L(6000, 3), L(7000, 1)]);
  });

  it('keeps the best n of each side when it cuts, and a number past the depth gives all of it', () => {
    const b = book();
    expect(b.levels(2)).toEqual({ bids: [L(4500, 20), L(4200, 40)], asks: [L(5500, 2), L(5800, 4)] });
    expect(b.levels(1)).toEqual({ bids: [L(4500, 20)], asks: [L(5500, 2)] });
    expect(b.levels(0)).toEqual({ bids: [], asks: [] });
    expect(b.levels(100).bids).toHaveLength(4);
    expect(b.levels(100).asks).toHaveLength(4);
  });

  it('keeps the order after deltas: a new best level comes first, a removed one goes, the cut still keeps the best', () => {
    const b = book();
    expect(b.delta('yes', 4800, 5, 8)).toBe(true); // a new best bid
    expect(b.delta('no', 5000, 6, 9)).toBe(true); // a new best ask
    expect(b.delta('yes', 4500, -20, 10)).toBe(true); // the old best bid goes
    expect(b.levels(2)).toEqual({ bids: [L(4800, 5), L(4200, 40)], asks: [L(5000, 6), L(5500, 2)] });
    expect(b.bestBid()).toEqual(L(4800, 5));
    expect(b.bestAsk()).toEqual(L(5000, 6));
  });

  it('the asks are the NO-side levels as they arrive (already YES prices), and the best ones agree with bestBid and bestAsk', () => {
    const b = book();
    const { bids, asks } = b.levels(1);
    expect(asks[0]).toEqual(b.bestAsk());
    expect(bids[0]).toEqual(b.bestBid());
    expect(asks[0]!.price).toBe(5500); // the lowest NO-side price given, not converted (not 10000 - 7000)
    expect(b.crossed()).toBe(false);
  });

  it('an empty book gives empty sides', () => {
    expect(new OrderBook().levels(5)).toEqual({ bids: [], asks: [] });
  });
});
