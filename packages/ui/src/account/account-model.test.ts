import { describe, expect, it } from 'vitest';
import type { AccountPerpOrder, AccountView } from '@improvedbroccoli/protocol';
import { NOT_READABLE, ORDERS_TITLE, PERP_ORDERS_NOT_READABLE, PERPS_TITLE, POSITIONS_TITLE, accountModel, accountStakes, ageText, marketsFirst } from './account-model';

const T1 = 'KXTEST-26NOV21-B1';
const T2 = 'KXOTHER-26DEC01-T5.5';
const P1 = 'KXBTCPERP';
const at = (h: number, m: number): number => new Date(2026, 10, 21, h, m).getTime();

const view = (over: Partial<AccountView> = {}): AccountView => ({
  account: 0,
  orders: [],
  ordersCount: 0,
  positions: [],
  readAtMs: at(9, 5),
  balance: null,
  perpPositions: [],
  perpOrders: [],
  perpOrdersCount: 0,
  perpEquity: null,
  ...over,
});

const order = (ticker: string, over: Record<string, unknown> = {}) =>
  ({ orderId: `id-${ticker}`, ticker, side: 'yes', action: 'buy', price: 4500, count: 200, state: 'resting', ...over }) as never;

const perp = (ticker: string, over: Record<string, unknown> = {}) =>
  ({ ticker, subaccount: 0, position: 5, entryPrice: 9_501_200, unrealizedPnl: 1_209_999, ...over }) as never;

describe('the account model before a view', () => {
  it('is not known, and says nothing about any list', () => {
    const m = accountModel(undefined);
    expect(m.known).toBe(false);
    expect(m.asOf).toBeNull();
    for (const s of [m.orders, m.positions, m.perps]) {
      expect(s.rows).toEqual([]);
      expect(s.note).toBeNull();
    }
    expect(m.orders.more).toBeNull();
  });

  it('treats a non-object as no view', () => {
    expect(accountModel(null as unknown as AccountView).known).toBe(false);
  });
});

describe('the account model: titles and the read time', () => {
  it('uses the three titles', () => {
    const m = accountModel(view());
    expect([m.orders.title, m.positions.title, m.perps.title]).toEqual([ORDERS_TITLE, POSITIONS_TITLE, PERPS_TITLE]);
    expect(ORDERS_TITLE).toBe('Resting orders');
    expect(PERPS_TITLE).toBe('Perps');
  });

  it('shows the read time as local HH:MM, zero-padded', () => {
    expect(accountModel(view({ readAtMs: at(9, 5) })).asOf).toBe('As of 09:05');
    expect(accountModel(view({ readAtMs: at(23, 40) })).asOf).toBe('As of 23:40');
  });

  it('shows no read time for a value that is not a time', () => {
    expect(accountModel(view({ readAtMs: 0 })).asOf).toBeNull();
    expect(accountModel(view({ readAtMs: Number.NaN })).asOf).toBeNull();
  });
});

describe('null lists read "can\'t be read right now", empty lists say none', () => {
  it('marks each null list alone, and leaves the others', () => {
    const m = accountModel(view({ orders: null, ordersCount: null, positions: [{ ticker: T1, position: 300, marketExposure: 1_000_000 }] }));
    expect(m.orders.note).toBe(NOT_READABLE);
    expect(NOT_READABLE).toBe('can’t be read right now');
    expect(m.orders.rows).toEqual([]);
    expect(m.orders.more).toBeNull();
    expect(m.positions.note).toBeNull();
    expect(m.positions.rows).toHaveLength(1);
  });

  it('marks every list unreadable when every list is null', () => {
    const m = accountModel(view({ account: null as unknown as number, orders: null, ordersCount: null, positions: null, perpPositions: null }));
    expect([m.orders.note, m.positions.note, m.perps.note]).toEqual([NOT_READABLE, NOT_READABLE, NOT_READABLE]);
  });

  it('gives each empty list its short none line', () => {
    const m = accountModel(view());
    expect(m.orders.note).toBe('No resting orders.');
    expect(m.positions.note).toBe('No positions.');
    expect(m.perps.note).toBe('No perps positions.');
  });
});

describe('the resting orders', () => {
  it('shows the market, "Buy YES 45¢ × 2", the state and the order id as the key', () => {
    const m = accountModel(view({ orders: [order(T1, { orderId: 'k1' })], ordersCount: 1 }));
    expect(m.orders.note).toBeNull();
    expect(m.orders.rows).toEqual([{ key: 'k1', market: T1, order: 'Buy YES 45¢ × 2', state: 'resting' }]);
  });

  it('reads units right: price in $0.0001 to cents, count in 0.01 contracts, fractions as they are', () => {
    const m = accountModel(
      view({
        orders: [
          order(T1, { orderId: 'a', side: 'no', action: 'sell', price: 2550, count: 150 }),
          order(T1, { orderId: 'b', price: 1, count: 1 }),
          order(T1, { orderId: 'c', price: 9999, count: 1_000_000 }),
        ],
        ordersCount: 3,
      }),
    );
    expect(m.orders.rows.map((r) => r.order)).toEqual(['Sell NO 25.5¢ × 1.5', 'Buy YES 0.01¢ × 0.01', 'Buy YES 99.99¢ × 10000']);
  });

  it('keeps the core’s order', () => {
    const m = accountModel(view({ orders: [order(T2, { orderId: 'z' }), order(T1, { orderId: 'a' })], ordersCount: 2 }));
    expect(m.orders.rows.map((r) => r.key)).toEqual(['z', 'a']);
  });

  it('shows "open" for a state that is not a plain lower-case word, and "unknown market" for a ticker that is not one', () => {
    const m = accountModel(view({ orders: [order('bad ticker!', { state: 'Re$ting' })], ordersCount: 1 }));
    expect(m.orders.rows[0]).toMatchObject({ market: 'unknown market', state: 'open' });
  });

  it('skips an entry with no id or that is not a whole order, never throwing', () => {
    const bad = [
      order(T1, { orderId: '' }),
      { ticker: T1, side: 'yes', action: 'buy', price: 1000, count: 100, state: 'resting' },
      order(T1, { side: 'maybe' }),
      order(T1, { action: 'hold' }),
      order(T1, { price: 0 }),
      order(T1, { price: 10_000 }),
      order(T1, { price: 12.5 }),
      order(T1, { count: -1 }),
      order(T1, { count: 'two' }),
      null,
      'text',
    ] as unknown as AccountView['orders'];
    const m = accountModel(view({ orders: bad, ordersCount: 0 }));
    expect(m.orders.rows).toEqual([]);
    expect(m.orders.note).toBe('No resting orders.');
  });

  it('says "N more" when the count is over the list, with none listed too, and not "none"', () => {
    const m = accountModel(view({ orders: [order(T1)], ordersCount: 53 }));
    expect(m.orders.more).toBe('52 more');
    expect(m.orders.note).toBeNull();
    const none = accountModel(view({ orders: [], ordersCount: 3 }));
    expect(none.orders.more).toBe('3 more');
    expect(none.orders.note).toBeNull();
  });

  it('says no more when the count equals the list or is unreadable', () => {
    expect(accountModel(view({ orders: [order(T1)], ordersCount: 1 })).orders.more).toBeNull();
    expect(accountModel(view({ orders: [order(T1)], ordersCount: Number.NaN })).orders.more).toBeNull();
    expect(accountModel(view({ orders: [order(T1)], ordersCount: -4 })).orders.more).toBeNull();
  });

  it('counts a skipped entry as not listed', () => {
    const m = accountModel(view({ orders: [order(T1, { price: 0 }), order(T1)], ordersCount: 2 }));
    expect(m.orders.rows).toHaveLength(1);
    expect(m.orders.more).toBe('1 more');
  });

  it("lists the perps account's resting orders after the event account's, in words, with both lists' unlisted counted", () => {
    const perp = (orderId: string, over: Partial<AccountPerpOrder> = {}): AccountPerpOrder => ({ orderId, ticker: 'KXBTCPERP', action: 'buy', price: 9_400_000, count: 5, ...over });
    const m = accountModel(
      view({
        orders: [order(T1, { orderId: 'k1' })],
        ordersCount: 2,
        perpOrders: [perp('p1'), perp('p2', { action: 'sell', price: 95_012_500_000, count: 200 }), perp('bad', { price: 0 })],
        perpOrdersCount: 4,
      }),
    );
    expect(m.orders.rows.map((r) => [r.key, r.market, r.order, r.state])).toEqual([
      ['k1', T1, expect.stringMatching(/^Buy YES/), 'resting'],
      ['perp p1', 'KXBTCPERP', 'Buy 0.05 at $9.40', 'resting'],
      ['perp p2', 'KXBTCPERP', 'Sell 2 at $95,012.50', 'resting'],
    ]);
    expect(m.orders.more).toBe('3 more');
    expect(m.orders.note).toBeNull();
  });

  it('says which list can’t be read: the event account’s (the perps rows still shown), or only the perps account’s', () => {
    const p1: AccountPerpOrder = { orderId: 'p1', ticker: 'KXBTCPERP', action: 'buy', price: 9_400_000, count: 5 };
    const events = accountModel(view({ orders: null, ordersCount: null, perpOrders: [p1], perpOrdersCount: 1 }));
    expect([events.orders.note, events.orders.rows.length]).toEqual([NOT_READABLE, 1]);
    const perps = accountModel(view({ perpOrders: null, perpOrdersCount: null }));
    expect([perps.orders.note, perps.orders.rows.length]).toEqual([PERP_ORDERS_NOT_READABLE, 0]);
    expect(accountModel(view()).orders.note).toBe('No resting orders.');
  });
});

describe('the figures', () => {
  it('shows cash and portfolio value rounded down, and "—" for both without a good read', () => {
    const m = accountModel(view({ balance: { cashMicro: 120_509_999, portfolioMicro: 3_999_999, readAtMs: at(9, 5) } }));
    expect(m.balance).toEqual({ cash: '$120.50', portfolio: '$3.99', perpEquity: '—', readAtMs: at(9, 5) });
    expect(accountModel(view()).balance).toEqual({ cash: '—', portfolio: '—', perpEquity: '—', readAtMs: null });
    expect(accountModel(undefined).balance.cash).toBe('—');
  });

  it('shows the perps equity rounded down, on its own: known while the balance is not, and "—" when unreadable', () => {
    expect(accountModel(view({ perpEquity: 1_250_759_999 })).balance).toEqual({ cash: '—', portfolio: '—', perpEquity: '$1,250.75', readAtMs: null });
    expect(accountModel(view({ perpEquity: null })).balance.perpEquity).toBe('—');
    expect(accountModel(undefined).balance.perpEquity).toBe('—');
  });

  it('says how old the read is', () => {
    expect(ageText(at(9, 5), at(9, 5) + 12_000)).toBe('read 12 s ago');
    expect(ageText(at(9, 5), at(9, 8))).toBe('read 3 min ago');
    expect(ageText(null, at(9, 8))).toBeNull();
  });
});

describe('positions', () => {
  it('shows "YES 3" and "NO 2" with the cost basis in dollars', () => {
    const m = accountModel(
      view({
        positions: [
          { ticker: T1, position: 300, marketExposure: 1_234_500 },
          { ticker: T2, position: -200, marketExposure: 800_000 },
        ],
      }),
    );
    expect(m.positions.note).toBeNull();
    expect(m.positions.rows).toEqual([
      { ticker: T1, market: T1, position: 'YES 3', cost: 'Cost $1.24', signed: 300, costText: '$1.24', costMicro: 1_234_500 },
      { ticker: T2, market: T2, position: 'NO 2', cost: 'Cost $0.80', signed: -200, costText: '$0.80', costMicro: 800_000 },
    ]);
  });

  it('shows fractional contracts as they are', () => {
    const m = accountModel(
      view({
        positions: [
          { ticker: T1, position: 150, marketExposure: null },
          { ticker: T2, position: -1, marketExposure: null },
        ],
      }),
    );
    expect(m.positions.rows.map((r) => r.position)).toEqual(['YES 1.5', 'NO 0.01']);
  });

  it('shows no cost when the exposure is unknown or not a sound amount', () => {
    const m = accountModel(
      view({
        positions: [
          { ticker: T1, position: 100, marketExposure: null },
          { ticker: T2, position: 100, marketExposure: Number.NaN },
          { ticker: 'KXA-1', position: 100, marketExposure: -5 },
        ],
      }),
    );
    expect(m.positions.rows.map((r) => r.cost)).toEqual([null, null, null]);
  });

  it('shows a zero cost as $0.00, since zero is known', () => {
    expect(accountModel(view({ positions: [{ ticker: T1, position: 100, marketExposure: 0 }] })).positions.rows[0]?.cost).toBe('Cost $0.00');
  });

  it('keeps Open for a ticker, and offers none for what is not one', () => {
    const m = accountModel(view({ positions: [{ ticker: 'not a ticker', position: 100, marketExposure: null }] }));
    expect(m.positions.rows[0]).toMatchObject({ ticker: null, market: 'unknown market' });
  });

  it('skips a flat or unreadable position', () => {
    const m = accountModel(
      view({
        positions: [
          { ticker: T1, position: 0, marketExposure: 0 },
          { ticker: T2, position: 1.5, marketExposure: 0 },
          null,
        ] as unknown as AccountView['positions'],
      }),
    );
    expect(m.positions.rows).toEqual([]);
    expect(m.positions.note).toBe('No positions.');
  });
});

describe('perps positions', () => {
  it('shows a long and a short: the contracts held, the entry per contract exactly, and the P&L signed to the cent', () => {
    const m = accountModel(
      view({
        perpPositions: [
          perp(P1, { subaccount: 0, position: 5, entryPrice: 9_501_200, unrealizedPnl: 1_209_999 }),
          perp(P1, { subaccount: 3, position: -200, entryPrice: 95_012_000_000, unrealizedPnl: -350_001 }),
        ],
      }),
    );
    expect(m.perps.note).toBeNull();
    expect(m.perps.rows).toEqual([
      { key: `${P1}/0`, ticker: P1, market: P1, held: 'Long 0.05', entry: '$9.5012', pnl: '+$1.20', subaccount: 0 },
      { key: `${P1}/3`, ticker: P1, market: P1, held: 'Short 2', entry: '$95,012.00', pnl: '−$0.36', subaccount: 3 },
    ]);
  });

  it('offers no Open for a market that is not a ticker', () => {
    const m = accountModel(view({ perpPositions: [perp('not a ticker', { position: 150 })] }));
    expect(m.perps.rows[0]).toMatchObject({ ticker: null, market: 'unknown market', held: 'Long 1.5' });
  });

  it('skips an entry that is not a whole position, never throwing', () => {
    const bad = [
      perp(P1, { position: 0 }),
      perp(P1, { position: 1.5 }),
      perp(P1, { entryPrice: -1 }),
      perp(P1, { entryPrice: null }),
      perp(P1, { unrealizedPnl: Number.NaN }),
      perp(P1, { subaccount: 4096 }),
      perp(P1, { subaccount: -1 }),
      null,
      'text',
    ] as unknown as AccountView['perpPositions'];
    const m = accountModel(view({ perpPositions: bad }));
    expect(m.perps.rows).toEqual([]);
    expect(m.perps.note).toBe('No perps positions.');
  });
});

describe('what the event holds at stake', () => {
  it('is a resting order for an order of the event, and nothing for another event’s', () => {
    expect(accountStakes(view({ orders: [order(T1, { state: 'accepted' })], ordersCount: 1 }), [T1])).toBe('a resting order');
    expect(accountStakes(view({ orders: [order(T2)], ordersCount: 1 }), [T1])).toBeNull();
  });

  it('says resting orders not listed (possibly held here) when more rest than the core listed', () => {
    expect(accountStakes(view({ orders: [], ordersCount: 3 }), [T1])).toBe('resting orders not listed');
    expect(accountStakes(view({ orders: [order(T2)], ordersCount: 60 }), [T1])).toBe('resting orders not listed');
    // A listed one in the event is a resting order, whatever the count.
    expect(accountStakes(view({ orders: [order(T1)], ordersCount: 60 }), [T1])).toBe('a resting order');
  });

  it('says nothing when it can’t be told, so a stake is never dropped on a failed read', () => {
    expect(accountStakes(undefined, [T1])).toBeUndefined();
    expect(accountStakes(view({ orders: null, ordersCount: null }), [T1])).toBeUndefined();
  });
});

describe("the active tab's markets first (the side panel's Account section)", () => {
  const T3 = 'KXTHIRD-26DEC02-X';
  const v = view({
    orders: [order(T2, { orderId: 'a' }), order(T1, { orderId: 'b' }), order(T3, { orderId: 'c' }), order(T1, { orderId: 'd' }), order('no good', { orderId: 'e' })],
    ordersCount: 5,
    positions: [
      { ticker: T3, position: 100, marketExposure: 1 },
      { ticker: T1, position: 200, marketExposure: 2 },
      { ticker: 'no good', position: 300, marketExposure: 3 },
      { ticker: T2, position: -100, marketExposure: 4 },
    ],
  });
  const m = accountModel(v);

  it("puts the tab's markets' rows before the others, each group in the order it had, orders and positions alike", () => {
    const f = marketsFirst(m, [T2, T1]);
    expect(f.orders.rows.map((r) => r.key)).toEqual(['a', 'b', 'd', 'c', 'e']);
    expect(f.positions.rows.map((r) => r.market)).toEqual([T1, T2, T3, 'unknown market']);
    // Nothing else changes: the same rows, the notes, the count of more, the figures.
    expect(f.orders.rows).toHaveLength(m.orders.rows.length);
    expect({ ...f, orders: { ...f.orders, rows: [] }, positions: { ...f.positions, rows: [] } }).toEqual({ ...m, orders: { ...m.orders, rows: [] }, positions: { ...m.positions, rows: [] } });
  });

  it('keeps every row of the account, the tab holding one market or none of them', () => {
    const f = marketsFirst(m, [T3]);
    expect(f.orders.rows.map((r) => r.key)).toEqual(['c', 'a', 'b', 'd', 'e']);
    expect(f.positions.rows.map((r) => r.market)).toEqual([T3, T1, 'unknown market', T2]);
    expect(marketsFirst(m, ['KXNONE-1']).positions.rows.map((r) => r.market)).toEqual([T3, T1, 'unknown market', T2]);
  });

  it("leads the perps positions with the tab's perp, and keeps them when it is already first", () => {
    const P2 = 'KXETHPERP';
    const withPerps = accountModel(view({ perpPositions: [perp(P1, { subaccount: 0 }), perp(P2, { subaccount: 0 }), perp(P2, { subaccount: 2 })] }));
    expect(marketsFirst(withPerps, [P2]).perps.rows.map((r) => r.key)).toEqual([`${P2}/0`, `${P2}/2`, `${P1}/0`]);
    expect(marketsFirst(withPerps, [P1])).toBe(withPerps);
  });

  it('never leads with a row whose market is not a ticker', () => {
    expect(marketsFirst(m, ['unknown market']).positions.rows.map((r) => r.market)).toEqual([T3, T1, 'unknown market', T2]);
  });

  it("is the same model when nothing moves: no markets given, none held, or the tab's already first", () => {
    expect(marketsFirst(m, undefined)).toBe(m);
    expect(marketsFirst(m, [])).toBe(m);
    expect(marketsFirst(m, ['KXNONE-1'])).toBe(m);
    const before = accountModel(undefined);
    expect(marketsFirst(before, [T1])).toBe(before);
    const lead = accountModel(view({ orders: [order(T1)], ordersCount: 1, positions: [{ ticker: T1, position: 100, marketExposure: 1 }, { ticker: T2, position: 100, marketExposure: 1 }] }));
    expect(marketsFirst(lead, [T1])).toBe(lead);
  });
});
