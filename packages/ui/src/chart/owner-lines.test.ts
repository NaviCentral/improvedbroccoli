import type { AccountOrder } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { ownerLines, type OwnerOrders } from './owner-lines';

const T = 'KXFAKE-26NOV22-T50';
const order = (side: 'yes' | 'no', action: 'buy' | 'sell', price: number, count: number, ticker = T): AccountOrder => ({ orderId: `id${price}${side}${action}${count}`, ticker, side, action, price, count, state: 'resting' });

/** Each line as [title, price, tone], top to bottom. */
const drawn = (view: 'yes' | 'no', owner: OwnerOrders) => ownerLines(T, view, owner).map((l) => [l.title, l.price, l.tone]);

// A YES bid at 25¢ (two orders, summed), a YES sell at 60¢, a NO buy at 30¢ (a YES ask at 70%), another bid at 20¢, and a position of
// 2 YES that cost $0.80 (40¢ each).
const BOOK: OwnerOrders = {
  orders: [order('yes', 'buy', 2500, 100), order('yes', 'buy', 2500, 50), order('yes', 'sell', 6000, 200), order('no', 'buy', 3000, 100), order('yes', 'buy', 2000, 300)],
  positions: [{ ticker: T, position: 200, marketExposure: 800_000 }],
};

describe('the owner\'s orders and position as price lines', () => {
  it('YES view: each order at its YES price as a bid or an ask with its count, the position at its average', () => {
    expect(drawn('yes', BOOK)).toEqual([
      ['Ask 1', 70, 'ask'],
      ['Ask 2', 60, 'ask'],
      ['Position 2 YES @ 40¢', 40, 'position'],
      ['Bid 1.5', 25, 'bid'],
      ['Bid 3', 20, 'bid'],
    ]);
    expect(ownerLines(T, 'yes', BOOK).at(-2)?.text).toBe('Bid 1.5 at 25%');
  });

  it('NO view: mirrored as the candles are, a YES bid at p a NO ask at 100% less p; the position keeps its own side\'s words', () => {
    expect(drawn('no', BOOK)).toEqual([
      ['Ask 3', 80, 'ask'],
      ['Ask 1.5', 75, 'ask'],
      ['Position 2 YES @ 40¢', 60, 'position'],
      ['Bid 2', 40, 'bid'],
      ['Bid 1', 30, 'bid'],
    ]);
  });

  it('a NO position sits at 100% less its average on the YES view and at it on the NO view', () => {
    const owner: OwnerOrders = { orders: [], positions: [{ ticker: T, position: -300, marketExposure: 1_000_000 }] };
    // $1.00 over 3 contracts: 33.33…¢ each.
    expect(ownerLines(T, 'yes', owner).map((l) => [l.title, +l.price.toFixed(4)])).toEqual([['Position 3 NO @ 33.33¢', 66.6667]]);
    expect(ownerLines(T, 'no', owner).map((l) => [l.title, +l.price.toFixed(4)])).toEqual([['Position 3 NO @ 33.33¢', 33.3333]]);
  });

  it('nothing for another market, an unreadable list, no account view, or anything with no readable price', () => {
    expect(ownerLines(null, 'yes', BOOK)).toEqual([]);
    expect(ownerLines(T, 'yes', undefined)).toEqual([]);
    expect(ownerLines(T, 'yes', { orders: null, positions: null })).toEqual([]);
    expect(ownerLines('KXOTHER-26NOV22-T1', 'yes', BOOK)).toEqual([]);
    const bad: OwnerOrders = {
      orders: [
        order('yes', 'buy', 0, 100),
        order('yes', 'buy', 10_000, 100),
        order('yes', 'buy', 25.5, 100),
        order('yes', 'buy', 2500, 0),
        { ...order('yes', 'buy', 2500, 100), side: 'maybe' as never },
        { ...order('yes', 'buy', 2000, 100), action: 'hold' as never },
      ],
      positions: [{ ticker: T, position: 100, marketExposure: null }],
    };
    expect(ownerLines(T, 'yes', bad)).toEqual([]);
    // Flat, and an average off the chart (a cost of $0, or more than $1 a contract).
    for (const p of [{ position: 0, marketExposure: 0 }, { position: 100, marketExposure: 0 }, { position: 100, marketExposure: 1_000_000 }]) {
      expect(ownerLines(T, 'yes', { orders: null, positions: [{ ticker: T, ...p }] })).toEqual([]);
    }
  });

  it('keys stay the same while a line stands for the same thing, so the chart moves a line in place', () => {
    const keys = (owner: OwnerOrders) => ownerLines(T, 'yes', owner).map((l) => l.key);
    expect(keys(BOOK)).toEqual(keys({ ...BOOK, orders: [...BOOK.orders!].reverse() }));
    expect(new Set(keys(BOOK)).size).toBe(5);
  });
});
