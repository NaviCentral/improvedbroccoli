import { describe, expect, it } from 'vitest';
import type { AccountView } from '@improvedbroccoli/protocol';
import {
  ELSEWHERE_TITLE,
  ENDED_TITLE,
  NOT_READABLE,
  ORDERS_TITLE,
  POSITIONS_TITLE,
  accountModel,
  accountStakes,
  ageText,
} from './account-model';

const T1 = 'KXTEST-26NOV21-B1';
const T2 = 'KXOTHER-26DEC01-T5.5';
const at = (h: number, m: number): number => new Date(2026, 10, 21, h, m).getTime();

const view = (over: Partial<AccountView> = {}): AccountView => ({
  account: 0,
  orders: [],
  elsewhere: [],
  elsewhereCount: 0,
  positions: [],
  ended: [],
  readAtMs: at(9, 5),
  balance: null,
  funding: null,
  day: null,
  ...over,
});

describe('the account model before a view', () => {
  it('is not known, and says nothing about any list', () => {
    const m = accountModel(undefined);
    expect(m.known).toBe(false);
    expect(m.asOf).toBeNull();
    for (const s of [m.orders, m.elsewhere, m.positions, m.ended]) {
      expect(s.rows).toEqual([]);
      expect(s.note).toBeNull();
    }
  });

  it('treats a non-object as no view', () => {
    expect(accountModel(null as unknown as AccountView).known).toBe(false);
  });
});

describe('the account model: titles and the read time', () => {
  it('uses the four titles', () => {
    const m = accountModel(view());
    expect([m.orders.title, m.elsewhere.title, m.positions.title, m.ended.title]).toEqual([ORDERS_TITLE, ELSEWHERE_TITLE, POSITIONS_TITLE, ENDED_TITLE]);
    expect(ELSEWHERE_TITLE).toBe('Orders placed elsewhere (cancel them on Kalshi’s site)');
    expect(ENDED_TITLE).toBe('Ended today');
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
    const m = accountModel(view({ orders: null, positions: [{ ticker: T1, position: 300, marketExposure: 1_000_000 }] }));
    expect(m.orders.note).toBe(NOT_READABLE);
    expect(NOT_READABLE).toBe('can’t be read right now');
    expect(m.orders.rows).toEqual([]);
    expect(m.elsewhere.note).toBe('None placed elsewhere.');
    expect(m.positions.note).toBeNull();
    expect(m.positions.rows).toHaveLength(1);
    expect(m.ended.note).toBe('None ended today.');
  });

  it('marks every list unreadable when every list is null', () => {
    const m = accountModel(view({ account: null as unknown as number, orders: null, elsewhere: null, positions: null, ended: null }));
    expect([m.orders.note, m.elsewhere.note, m.positions.note, m.ended.note]).toEqual([NOT_READABLE, NOT_READABLE, NOT_READABLE, NOT_READABLE]);
    expect(m.elsewhere.more).toBeNull();
  });

  it('gives each empty list its short none line', () => {
    const m = accountModel(view());
    expect(m.orders.note).toBe('No open orders from improvedbroccoli.');
    expect(m.elsewhere.note).toBe('None placed elsewhere.');
    expect(m.positions.note).toBe('No positions.');
    expect(m.ended.note).toBe('None ended today.');
  });
});

describe('improvedbroccoli’s orders', () => {
  it('shows the market, "Buy YES 45¢ × 2", the state and the key', () => {
    const m = accountModel(view({ orders: [{ orderKey: 'k1', ticker: T1, side: 'yes', action: 'buy', price: 4500, count: 200, state: 'resting' }] }));
    expect(m.orders.note).toBeNull();
    expect(m.orders.rows).toEqual([{ key: 'k1', market: T1, order: 'Buy YES 45¢ × 2', state: 'resting' }]);
  });

  it('reads units right: price in $0.0001 to cents, count in 0.01 contracts, fractions as they are', () => {
    const m = accountModel(
      view({
        orders: [
          { orderKey: 'a', ticker: T1, side: 'no', action: 'sell', price: 2550, count: 150, state: 'resting' },
          { orderKey: 'b', ticker: T1, side: 'yes', action: 'buy', price: 1, count: 1, state: 'resting' },
          { orderKey: 'c', ticker: T1, side: 'yes', action: 'buy', price: 9999, count: 1_000_000, state: 'resting' },
        ],
      }),
    );
    expect(m.orders.rows.map((r) => r.order)).toEqual(['Sell NO 25.5¢ × 1.5', 'Buy YES 0.01¢ × 0.01', 'Buy YES 99.99¢ × 10000']);
  });

  it('keeps the core’s order', () => {
    const m = accountModel(
      view({
        orders: [
          { orderKey: 'z', ticker: T2, side: 'yes', action: 'buy', price: 1000, count: 100, state: 'resting' },
          { orderKey: 'a', ticker: T1, side: 'yes', action: 'buy', price: 1000, count: 100, state: 'resting' },
        ],
      }),
    );
    expect(m.orders.rows.map((r) => r.key)).toEqual(['z', 'a']);
  });

  it('shows "open" for a state that is not a plain lower-case word, and "unknown market" for a ticker that is not one', () => {
    const m = accountModel(view({ orders: [{ orderKey: 'k', ticker: 'bad ticker!', side: 'yes', action: 'buy', price: 1000, count: 100, state: 'Re$ting' }] }));
    expect(m.orders.rows[0]).toMatchObject({ market: 'unknown market', state: 'open' });
  });

  it('skips an entry with no key or that is not a whole order, never throwing', () => {
    const bad = [
      { orderKey: '', ticker: T1, side: 'yes', action: 'buy', price: 1000, count: 100, state: 'resting' },
      { ticker: T1, side: 'yes', action: 'buy', price: 1000, count: 100, state: 'resting' },
      { orderKey: 'x', ticker: T1, side: 'maybe', action: 'buy', price: 1000, count: 100, state: 'resting' },
      { orderKey: 'x', ticker: T1, side: 'yes', action: 'hold', price: 1000, count: 100, state: 'resting' },
      { orderKey: 'x', ticker: T1, side: 'yes', action: 'buy', price: 0, count: 100, state: 'resting' },
      { orderKey: 'x', ticker: T1, side: 'yes', action: 'buy', price: 10_000, count: 100, state: 'resting' },
      { orderKey: 'x', ticker: T1, side: 'yes', action: 'buy', price: 12.5, count: 100, state: 'resting' },
      { orderKey: 'x', ticker: T1, side: 'yes', action: 'buy', price: 1000, count: -1, state: 'resting' },
      { orderKey: 'x', ticker: T1, side: 'yes', action: 'buy', price: 1000, count: 'two', state: 'resting' },
      null,
      'text',
    ] as unknown as AccountView['orders'];
    const m = accountModel(view({ orders: bad }));
    expect(m.orders.rows).toEqual([]);
    expect(m.orders.note).toBe('No open orders from improvedbroccoli.');
  });
});

describe('orders placed elsewhere', () => {
  const other = (over: Record<string, unknown> = {}) => ({ ticker: T1, side: 'yes', action: 'buy', price: 3000, count: 500, state: 'resting', ...over }) as never;

  it('lists them read-only: no key, no Cancel', () => {
    const m = accountModel(view({ elsewhere: [other(), other({ ticker: T2, side: 'no', action: 'sell' })], elsewhereCount: 2 }));
    expect(m.elsewhere.note).toBeNull();
    expect(m.elsewhere.more).toBeNull();
    expect(m.elsewhere.rows).toEqual([
      { market: T1, order: 'Buy YES 30¢ × 5', state: 'resting' },
      { market: T2, order: 'Sell NO 30¢ × 5', state: 'resting' },
    ]);
  });

  it('says "N more" when the count is over the list', () => {
    const m = accountModel(view({ elsewhere: [other()], elsewhereCount: 53 }));
    expect(m.elsewhere.more).toBe('52 more');
    expect(m.elsewhere.note).toBeNull();
  });

  it('says N more with none listed, and not "none"', () => {
    const m = accountModel(view({ elsewhere: [], elsewhereCount: 3 }));
    expect(m.elsewhere.more).toBe('3 more');
    expect(m.elsewhere.note).toBeNull();
  });

  it('says no more when the count equals the list or is unreadable', () => {
    expect(accountModel(view({ elsewhere: [other()], elsewhereCount: 1 })).elsewhere.more).toBeNull();
    expect(accountModel(view({ elsewhere: [other()], elsewhereCount: Number.NaN })).elsewhere.more).toBeNull();
    expect(accountModel(view({ elsewhere: [other()], elsewhereCount: -4 })).elsewhere.more).toBeNull();
  });

  it('skips an entry that is not a whole order', () => {
    const m = accountModel(view({ elsewhere: [other({ price: 0 }), other()], elsewhereCount: 2 }));
    expect(m.elsewhere.rows).toHaveLength(1);
    expect(m.elsewhere.more).toBe('1 more');
  });
});

describe('the figures', () => {
  it('shows cash and portfolio value rounded down, and "—" for both without a good read', () => {
    const m = accountModel(view({ balance: { cashMicro: 120_509_999, portfolioMicro: 3_999_999, readAtMs: at(9, 5) } }));
    expect(m.balance).toEqual({ cash: '$120.50', portfolio: '$3.99', readAtMs: at(9, 5) });
    expect(accountModel(view()).balance).toEqual({ cash: '—', portfolio: '—', readAtMs: null });
    expect(accountModel(undefined).balance.cash).toBe('—');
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

describe('ended today', () => {
  const ended = (over: Record<string, unknown> = {}) => ({ ticker: T1, side: 'yes', action: 'buy', price: 4500, count: 200, how: 'filled', endedAtMs: at(14, 7), ...over }) as never;

  it('shows the local time, the market, the order and how it ended', () => {
    const m = accountModel(
      view({
        ended: [
          ended(),
          ended({ how: 'canceled-by-improvedbroccoli', endedAtMs: at(9, 30), ticker: T2, side: 'no', action: 'sell' }),
          ended({ how: 'canceled', endedAtMs: at(0, 1) }),
        ],
      }),
    );
    expect(m.ended.note).toBeNull();
    expect(m.ended.rows).toEqual([
      { time: '14:07', market: T1, order: 'Buy YES 45¢ × 2', how: 'Filled' },
      { time: '09:30', market: T2, order: 'Sell NO 45¢ × 2', how: 'Cancelled by improvedbroccoli' },
      { time: '00:01', market: T1, order: 'Buy YES 45¢ × 2', how: 'Cancelled' },
    ]);
  });

  it('says "time unknown" for an end time that is not a time', () => {
    expect(accountModel(view({ ended: [ended({ endedAtMs: 0 })] })).ended.rows[0]?.time).toBe('time unknown');
  });

  it('skips an entry with an unknown way of ending or that is not a whole order', () => {
    const m = accountModel(view({ ended: [ended({ how: 'refused' }), ended({ how: 'toString' }), ended({ price: 0 })] }));
    expect(m.ended.rows).toEqual([]);
    expect(m.ended.note).toBe('None ended today.');
  });
});

describe('the funding line', () => {
  const status = (over: Record<string, unknown> = {}) =>
    ({
      state: 'kept',
      stopReason: null,
      inFlight: 0,
      stuck: false,
      orderWaiting: false,
      shards: [
        { exchangeIndex: 0, availableMicro: 120_500_000, floorMicro: 10_000_000 },
        { exchangeIndex: 2, availableMicro: 15_250_000, floorMicro: 10_000_000 },
        { exchangeIndex: 3, availableMicro: null, floorMicro: 10_000_000 },
      ],
      movedTodayMicro: 25_000_000,
      dayMaxMicro: 100_000_000,
      notice: null,
      ...over,
    }) as never;
  const line = (f: unknown): string | null => accountModel(view({ funding: f as never })).funding;

  it('is null before a view and for no status (or one that is not a status)', () => {
    expect(accountModel(undefined).funding).toBeNull();
    expect(line(null)).toBeNull();
    expect(line('kept')).toBeNull();
    expect(line(status({ state: 'sideways' }))).toBeNull();
  });

  it('says funding is off, or waiting', () => {
    expect(line(status({ state: 'off' }))).toBe('Funding off: improvedbroccoli’s key can’t move cash between shards, or the account isn’t the primary one (set up the keys again to turn it on)');
    expect(line(status({ state: 'waiting' }))).toBe('Funding: waiting to start');
  });

  it('says why moves are stopped, in plain words', () => {
    const why = (stopReason: string | null) => line(status({ state: 'stopped', stopReason }));
    expect(why('stopping')).toBe('Funding stopped (a press of the kill switch)');
    // The latch is gone (decisions 41 and 43): its old word has no words of its own.
    expect(why('latched')).toBe('Funding stopped');
    expect(why('locked')).toBe('Funding stopped (trading locked)');
    expect(why('group-tripped')).toBe('Funding stopped (an order group tripped)');
    expect(why('shutdown')).toBe('Funding stopped (shutting down)');
    expect(why('no-money-key')).toBe('Funding stopped (the key can’t move cash)');
    expect(why('journal-blocked')).toBe('Funding stopped (the funding journal was damaged today)');
    expect(why('toString')).toBe('Funding stopped');
    expect(why(null)).toBe('Funding stopped');
  });

  it('says funding is waiting for the start-up check, not that a group tripped (fluffyfiesta\'s decision 28 point 6)', () => {
    expect(line(status({ state: 'stopped', stopReason: 'start-up-check' }))).toBe('Funding waiting for the start-up check');
    expect(line(status({ state: 'stopped', stopReason: 'start-up-check', inFlight: 1 }))).toBe('Funding waiting for the start-up check · 1 move in flight');
  });

  it('shows each shard’s cash (floors for the shards other than 0), "—" for an unknown amount, and what was moved today', () => {
    expect(line(status())).toBe('Funding on: shard 0 $120.50 · shard 2 $15.25 (floor $10.00) · shard 3 — (floor $10.00) · moved today $25.00 of $100.00');
    expect(line(status({ movedTodayMicro: null }))).toContain('moved today — of $100.00');
  });

  it('adds what is happening: topping up, an order waiting, moves in flight, a stuck move and a damaged journal', () => {
    const f = line(status({ state: 'under', orderWaiting: true, inFlight: 1, stuck: true, notice: 'started-empty' }))!;
    expect(f.endsWith('moved today $25.00 of $100.00 · topping up · moving cash for an order · 1 move in flight · a move has been pending over 30 minutes (look on Kalshi’s site) · the funding journal was damaged: no moves today')).toBe(true);
    expect(line(status({ inFlight: 2 }))).toContain(' · 2 moves in flight');
    expect(line(status({ inFlight: 0 }))).not.toContain('in flight');
  });

  it('keeps the in-flight, stuck and order-waiting additions when moves are stopped', () => {
    expect(line(status({ state: 'stopped', stopReason: 'stopping', orderWaiting: true, inFlight: 2, stuck: true }))).toBe(
      'Funding stopped (a press of the kill switch) · moving cash for an order · 2 moves in flight · a move has been pending over 30 minutes (look on Kalshi’s site)',
    );
  });

  it('rounds what was moved today up, never understating the day’s use', () => {
    expect(line(status({ movedTodayMicro: 25_000_001 }))).toContain('moved today $25.01 of $100.00');
    expect(line(status({ movedTodayMicro: 24_999_999 }))).toContain('moved today $25.00 of $100.00');
  });
});

describe('the account model cut to an event (This event)', () => {
  const order = (ticker: string, state = 'resting', orderKey = `k-${ticker}`) => ({ orderKey, ticker, side: 'yes' as const, action: 'buy' as const, price: 4500, count: 200, state });
  const other = (ticker: string) => ({ ticker, side: 'yes' as const, action: 'buy' as const, price: 1000, count: 100, state: 'resting' });
  const ended = (ticker: string) => ({ ticker, side: 'yes' as const, action: 'buy' as const, price: 4500, count: 100, how: 'filled' as const, endedAtMs: at(9, 0) });
  const full = view({
    orders: [order(T1), order(T2)],
    elsewhere: [other(T1), other(T2)],
    elsewhereCount: 2,
    positions: [
      { ticker: T1, position: 300, marketExposure: 1_000_000 },
      { ticker: T2, position: -100, marketExposure: 500_000 },
    ],
    ended: [ended(T1), ended(T2)],
  });

  it('keeps only the event’s orders, positions and ended orders', () => {
    const m = accountModel(full, [T1]);
    expect(m.orders.rows.map((r) => r.market)).toEqual([T1]);
    expect(m.elsewhere.rows.map((r) => r.market)).toEqual([T1]);
    expect(m.positions.rows.map((r) => r.ticker)).toEqual([T1]);
    expect(m.ended.rows.map((r) => r.market)).toEqual([T1]);
    expect(accountModel(full).orders.rows).toHaveLength(2); // no event: everything, as before
  });

  it('says none for an event with nothing, and reads an empty market list as nothing', () => {
    const m = accountModel(full, ['KXNONE-26NOV21-X']);
    expect(m.orders.note).toBe('No open orders from improvedbroccoli.');
    expect(m.positions.note).toBe('No positions.');
    expect(accountModel(full, []).ended.rows).toEqual([]);
  });

  it('still says that unlisted orders placed elsewhere might be the event’s', () => {
    expect(accountModel(view({ elsewhere: [other(T2)], elsewhereCount: 5 }), [T1]).elsewhere.more).toBe('4 more not listed');
    expect(accountModel(view({ elsewhere: [other(T2)], elsewhereCount: 1 }), [T1]).elsewhere.more).toBeNull();
  });

  it('keeps an unreadable list as not readable, and not known before a view', () => {
    expect(accountModel(view({ orders: null }), [T1]).orders.note).toBe(NOT_READABLE);
    expect(accountModel(undefined, [T1]).known).toBe(false);
  });
});

describe('what the event holds at stake', () => {
  const o = (ticker: string, state: string) => ({ orderKey: `k-${ticker}-${state}`, ticker, side: 'yes' as const, action: 'buy' as const, price: 4500, count: 200, state });
  const other = { ticker: T1, side: 'yes' as const, action: 'buy' as const, price: 1000, count: 100, state: 'resting' };

  it('is a resting order for an open order of the event, and nothing for another event’s', () => {
    expect(accountStakes(view({ orders: [o(T1, 'accepted')] }), [T1])).toEqual({ orders: 'a resting order', unknown: null });
    expect(accountStakes(view({ orders: [o(T2, 'accepted')] }), [T1])).toEqual({ orders: null, unknown: null });
    expect(accountStakes(view({ orders: [o(T1, 'cancel-asked')] }), [T1]).orders).toBe('a resting order');
  });

  it('counts an order placed elsewhere in the event as resting', () => {
    expect(accountStakes(view({ elsewhere: [other], elsewhereCount: 1 }), [T1]).orders).toBe('a resting order');
  });

  it('says orders placed elsewhere (possibly held here) when more were placed than the core listed', () => {
    expect(accountStakes(view({ elsewhere: [], elsewhereCount: 3 }), [T1]).orders).toBe('orders placed elsewhere');
    expect(accountStakes(view({ elsewhere: [{ ...other, ticker: T2 }], elsewhereCount: 60 }), [T1]).orders).toBe('orders placed elsewhere');
    // All of them listed, none in the event: nothing; a listed one in the event is a resting order.
    expect(accountStakes(view({ elsewhere: [{ ...other, ticker: T2 }], elsewhereCount: 1 }), [T1]).orders).toBeNull();
    expect(accountStakes(view({ elsewhere: [other], elsewhereCount: 60 }), [T1]).orders).toBe('a resting order');
  });

  it('is an unknown outcome for an order in the unknown state, apart from the resting stake', () => {
    expect(accountStakes(view({ orders: [o(T1, 'unknown')] }), [T1])).toEqual({ orders: null, unknown: 'an order whose outcome is unknown' });
    expect(accountStakes(view({ orders: [o(T1, 'unknown'), o(T1, 'accepted')] }), [T1])).toEqual({
      orders: 'a resting order',
      unknown: 'an order whose outcome is unknown',
    });
  });

  it('says nothing when it can’t be told, so a stake is never dropped on a failed read', () => {
    expect(accountStakes(undefined, [T1])).toEqual({ orders: undefined, unknown: undefined });
    expect(accountStakes(view({ orders: null }), [T1])).toEqual({ orders: undefined, unknown: undefined });
    expect(accountStakes(view({ orders: [], elsewhere: null }), [T1])).toEqual({ orders: undefined, unknown: null });
    expect(accountStakes(view({ orders: [o(T1, 'accepted')], elsewhere: null }), [T1]).orders).toBe('a resting order');
  });
});
