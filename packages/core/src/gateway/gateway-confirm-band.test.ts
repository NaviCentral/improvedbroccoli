/**
 * A resting order that would cross the book is refused `would-cross` (check 13), on a wide book and a narrow one, and on the book as it is read at
 * 11. A resting order faces no band, and nothing asks the owner about an order (fluffyfiesta's decision 15, cuts 2 and 3; fluffyfiesta's decision 28). The file keeps its name,
 * which the mutation scripts point at.
 */
import { describe, expect, it } from 'vitest';
import { expectRefused, refusedLine, restingIntent, setup } from './gateway-confirm-test-support';

describe('a resting order that would cross is refused would-cross (Kenning\'s decision 69)', () => {
  const books = [
    ['a wide book (bid 2000, ask 8000)', 2000, 8000],
    ['a narrow book (bid 4900, ask 5100)', 4900, 5100],
  ] as const;

  describe.each(books)('%s', (_name, bid, ask) => {
    const cases = [
      ['a YES buy at 9000 (over the best ask)', restingIntent({ price: 9000 })],
      ['a YES sell at 1000 (under the best bid)', restingIntent({ action: 'sell', price: 1000 })],
      [`a NO buy whose YES price is the best bid (${bid})`, restingIntent({ side: 'no', action: 'buy', price: 10000 - bid })],
      [`a NO buy whose YES price is under the best bid (${bid - 500})`, restingIntent({ side: 'no', action: 'buy', price: 10000 - (bid - 500) })],
    ] as const;
    it.each(cases)('%s', async (_case, intent) => {
      const h = setup();
      h.s.bestBid = bid;
      h.s.bestAsk = ask;
      await expectRefused(h, intent, 'would-cross');
      expect(h.s.logs).toEqual([refusedLine('would-cross')]);
      expect(h.s.keys).toBe(0);
    });
  });

  it('the book moving by the read at 11 so that the order would cross: would-cross, nothing sent', async () => {
    const h = setup();
    h.s.bestBid = 2000;
    h.s.bestAsk = 8000;
    h.s.onBook = (n) => {
      if (n === 2) h.s.bestAsk = 6000; // the bid of 6100 now reaches the ask: it would cross
    };
    await expectRefused(h, restingIntent({ price: 6100 }), 'would-cross');
    expect(h.s.bookCalls).toBe(2);
    expect(h.s.keys).toBe(0);
    expect(h.s.logs).toEqual([refusedLine('would-cross')]);
  });
});
