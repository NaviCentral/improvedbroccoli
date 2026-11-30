import type { AccountOrder, AccountOtherOrder } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { ownerLines, type OwnerOrders } from './owner-lines';

const T = 'KXFAKE-26NOV22-T50';
const own = (side: 'yes' | 'no', action: 'buy' | 'sell', price: number, count: number, ticker = T): AccountOrder => ({ orderKey: `k${price}${side}${action}`, ticker, side, action, price, count, state: 'resting' });
const other = (action: 'buy' | 'sell', price: number, count: number): AccountOtherOrder => ({ ticker: T, side: 'yes', action, price, count, state: 'resting' });

/** Each line as [title, price, tone, elsewhere], top to bottom. */
const drawn = (view: 'yes' | 'no', owner: OwnerOrders) => ownerLines(T, view, owner).map((l) => [l.title, l.price, l.tone, l.elsewhere]);

// A YES bid at 25¢ (two orders, summed), a YES sell at 60¢, a NO buy at 30¢ (a YES ask at 70%), an order placed elsewhere bidding 20¢,
// and a position of 2 YES that cost $0.80 (40¢ each).
const BOOK: OwnerOrders = {
  orders: [own('yes', 'buy', 2500, 100), own('yes', 'buy', 2500, 50), own('yes', 'sell', 6000, 200), own('no', 'buy', 3000, 100)],
  elsewhere: [other('buy', 2000, 300)],
  positions: [{ ticker: T, position: 200, marketExposure: 800_000 }],
};

describe('the owner\'s orders and position as price lines', () => {
  it("each own line carries its orders' keys (a merged line all of them); a line placed elsewhere and the position carry none", () => {
    const keyed: OwnerOrders = { ...BOOK, orders: [{ ...own('yes', 'buy', 2500, 100), orderKey: 'a' }, { ...own('yes', 'buy', 2500, 50), orderKey: 'b' }, { ...own('yes', 'sell', 6000, 200), orderKey: 'c' }] };
    expect(ownerLines(T, 'yes', keyed).map((l) => [l.title, l.orderKeys])).toEqual([
      ['Ask 2', ['c']],
      ['Position 2 YES @ 40¢', []],
      ['Bid 1.5', ['a', 'b']],
      ['Bid 3 · elsewhere', []],
    ]);
  });

  it('YES view: each order at its YES price as a bid or an ask with its count, the position at its average', () => {
    expect(drawn('yes', BOOK)).toEqual([
      ['Ask 1', 70, 'ask', false],
      ['Ask 2', 60, 'ask', false],
      ['Position 2 YES @ 40¢', 40, 'position', false],
      ['Bid 1.5', 25, 'bid', false],
      ['Bid 3 · elsewhere', 20, 'bid', true],
    ]);
    expect(ownerLines(T, 'yes', BOOK).at(-2)?.text).toBe('Bid 1.5 at 25%');
  });

  it('NO view: mirrored as the candles are, a YES bid at p a NO ask at 100% less p; the position keeps its own side\'s words', () => {
    expect(drawn('no', BOOK)).toEqual([
      ['Ask 3 · elsewhere', 80, 'ask', true],
      ['Ask 1.5', 75, 'ask', false],
      ['Position 2 YES @ 40¢', 60, 'position', false],
      ['Bid 2', 40, 'bid', false],
      ['Bid 1', 30, 'bid', false],
    ]);
  });

  it('a NO position sits at 100% less its average on the YES view and at it on the NO view', () => {
    const owner: OwnerOrders = { orders: [], elsewhere: [], positions: [{ ticker: T, position: -300, marketExposure: 1_000_000 }] };
    // $1.00 over 3 contracts: 33.33…¢ each.
    expect(ownerLines(T, 'yes', owner).map((l) => [l.title, +l.price.toFixed(4)])).toEqual([['Position 3 NO @ 33.33¢', 66.6667]]);
    expect(ownerLines(T, 'no', owner).map((l) => [l.title, +l.price.toFixed(4)])).toEqual([['Position 3 NO @ 33.33¢', 33.3333]]);
  });

  it('nothing for another market, an unreadable list, no account view, or anything with no readable price', () => {
    expect(ownerLines(null, 'yes', BOOK)).toEqual([]);
    expect(ownerLines(T, 'yes', undefined)).toEqual([]);
    expect(ownerLines(T, 'yes', { orders: null, elsewhere: null, positions: null })).toEqual([]);
    expect(ownerLines('KXOTHER-26NOV22-T1', 'yes', BOOK)).toEqual([]);
    const bad: OwnerOrders = {
      orders: [own('yes', 'buy', 0, 100), own('yes', 'buy', 10_000, 100), own('yes', 'buy', 25.5, 100), own('yes', 'buy', 2500, 0), { ...own('yes', 'buy', 2500, 100), side: 'maybe' as never }],
      elsewhere: [{ ...other('buy', 2000, 100), action: 'hold' as never }],
      positions: [{ ticker: T, position: 100, marketExposure: null }],
    };
    expect(ownerLines(T, 'yes', bad)).toEqual([]);
    // Flat, and an average off the chart (a cost of $0, or more than $1 a contract).
    for (const p of [{ position: 0, marketExposure: 0 }, { position: 100, marketExposure: 0 }, { position: 100, marketExposure: 1_000_000 }]) {
      expect(ownerLines(T, 'yes', { orders: null, elsewhere: null, positions: [{ ticker: T, ...p }] })).toEqual([]);
    }
  });

  it('keys stay the same while a line stands for the same thing, so the chart moves a line in place', () => {
    const keys = (owner: OwnerOrders) => ownerLines(T, 'yes', owner).map((l) => l.key);
    expect(keys(BOOK)).toEqual(keys({ ...BOOK, orders: [...BOOK.orders!].reverse() }));
    expect(new Set(keys(BOOK)).size).toBe(5);
  });
});
