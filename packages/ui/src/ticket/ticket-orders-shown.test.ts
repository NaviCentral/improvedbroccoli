import type { AccountOrder, TicketOrder } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { ordersAsResting } from './ticket-orders-shown';

const TICKER = 'KXTEST-26NOV21-B1';
const K1 = '0b0d1f3e-0000-4000-8000-000000000001';
const K2 = '0b0d1f3e-0000-4000-8000-000000000002';
const K3 = '0b0d1f3e-0000-4000-8000-000000000003';

const order = (orderKey: string, over: Partial<TicketOrder> = {}): TicketOrder => ({
  orderKey,
  side: 'yes',
  action: 'buy',
  price: 2500,
  count: 200,
  state: 'resting',
  ...over,
});
const resting = (orderKey: string, price: number, count: number, over: Partial<AccountOrder> = {}): AccountOrder => ({
  ...order(orderKey, { price, count }),
  ticker: TICKER,
  ...over,
});

describe('ordersAsResting', () => {
  it('shows a moved order at the price and count the account view lists it resting at', () => {
    const mine = [order(K1, { price: 2500, count: 200 })];
    expect(ordersAsResting(mine, [resting(K1, 4100, 100)])).toStrictEqual([order(K1, { price: 4100, count: 100 })]);
  });

  it('keeps every other field of the ticket’s order: its side, action and state', () => {
    const mine = [order(K1, { action: 'sell', state: 'open' })];
    const account = [resting(K1, 6000, 100, { action: 'buy', state: 'resting' })];
    expect(ordersAsResting(mine, account)).toStrictEqual([order(K1, { action: 'sell', state: 'open', price: 6000, count: 100 })]);
  });

  it('leaves an order the account view does not list as the ticket’s state has it', () => {
    const mine = [order(K1), order(K2, { price: 3000 })];
    expect(ordersAsResting(mine, [resting(K1, 4100, 100)])).toStrictEqual([order(K1, { price: 4100, count: 100 }), order(K2, { price: 3000 })]);
    expect(ordersAsResting(mine, [resting(K3, 4100, 100)])).toStrictEqual(mine);
  });

  it('leaves every order as it is with no account view (null, undefined, empty, not a list)', () => {
    const mine = [order(K1), order(K2)];
    for (const account of [null, undefined, [], {}, 'x'] as unknown[]) {
      expect(ordersAsResting(mine, account as AccountOrder[]), String(account)).toStrictEqual(mine);
    }
  });

  it('uses an entry for another ticker: only the key matters', () => {
    expect(ordersAsResting([order(K1)], [resting(K1, 4100, 100, { ticker: 'KXOTHER-1' })])).toStrictEqual([order(K1, { price: 4100, count: 100 })]);
  });

  it('does not use an entry whose price is not a whole number from 1 to 9999', () => {
    for (const price of [0, -1, 10_000, 2500.5, Number.NaN, Infinity, '4100', null, undefined] as unknown[]) {
      const entry = { ...resting(K1, 4100, 100), price } as unknown as AccountOrder;
      expect(ordersAsResting([order(K1)], [entry]), String(price)).toStrictEqual([order(K1)]);
    }
  });

  it('does not use an entry whose count is not a positive safe integer', () => {
    for (const count of [0, -100, 150.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, '100', null, undefined] as unknown[]) {
      const entry = { ...resting(K1, 4100, 100), count } as unknown as AccountOrder;
      expect(ordersAsResting([order(K1)], [entry]), String(count)).toStrictEqual([order(K1)]);
    }
  });

  it('takes the ends: 1 and 9999, and a count of 1 (0.01 of a contract)', () => {
    expect(ordersAsResting([order(K1)], [resting(K1, 1, 1)])).toStrictEqual([order(K1, { price: 1, count: 1 })]);
    expect(ordersAsResting([order(K1)], [resting(K1, 9999, 100)])).toStrictEqual([order(K1, { price: 9999, count: 100 })]);
  });

  it('skips entries that are not orders and still uses the good ones', () => {
    const account = [null, 7, 'x', {}, { orderKey: '' }, { orderKey: K2 }, resting(K1, 4100, 100)] as unknown as AccountOrder[];
    expect(ordersAsResting([order(K1), order(K2)], account)).toStrictEqual([order(K1, { price: 4100, count: 100 }), order(K2)]);
  });

  it('does not use a key the account view lists more than once, whatever the entries say', () => {
    const twice = [resting(K1, 4100, 100), resting(K1, 4200, 100)];
    expect(ordersAsResting([order(K1)], twice)).toStrictEqual([order(K1)]);
    const sameTwice = [resting(K1, 4100, 100), resting(K1, 4100, 100)];
    expect(ordersAsResting([order(K1)], sameTwice)).toStrictEqual([order(K1)]);
    // An unusable second entry still makes the key ambiguous.
    const oddSecond = [resting(K1, 4100, 100), { ...resting(K1, 4100, 100), price: 0 }];
    expect(ordersAsResting([order(K1)], oddSecond)).toStrictEqual([order(K1)]);
  });

  it('keeps the order of the ticket’s orders and their keys, and changes neither input', () => {
    const mine = [order(K3), order(K1), order(K2)];
    const account = [resting(K2, 3000, 100), resting(K1, 4100, 100), resting(K3, 5000, 300)];
    const mineCopy = structuredClone(mine);
    const accountCopy = structuredClone(account);
    const shown = ordersAsResting(mine, account);
    expect(shown.map((o) => o.orderKey)).toStrictEqual([K3, K1, K2]);
    expect(shown.map((o) => [o.price, o.count])).toStrictEqual([
      [5000, 300],
      [4100, 100],
      [3000, 100],
    ]);
    expect(shown).not.toBe(mine);
    expect(mine).toStrictEqual(mineCopy);
    expect(account).toStrictEqual(accountCopy);
  });

  it('gives no orders for no orders', () => {
    expect(ordersAsResting([], [resting(K1, 4100, 100)])).toStrictEqual([]);
  });
});
