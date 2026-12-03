import { describe, expect, it } from 'vitest';
import type { AccountOrder, AccountView, CoreToUi, UiToCore } from '@improvedbroccoli/protocol';
import { FAKE_ACCOUNT_POLL_MS, FakeAccount } from './fake-account';

const T = 'KXFAKE-26DEC-T1';
const ID1 = 'fa4e0000-0000-4000-8000-000000000001';
const ID2 = 'fa4e0000-0000-4000-8000-000000000002';

function setup() {
  const taken = new Set<number>();
  const sent: CoreToUi[] = [];
  let now = 1_000_000;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  const account = new FakeAccount({
    push: (m) => sent.push(m),
    now: () => now,
    idInUse: (id) => taken.has(id),
    setTimer: (fn, ms) => {
      const h = nextTimer++;
      timers.set(h, { fn, ms });
      return h;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
  });
  const send = (m: UiToCore): boolean => account.handle(m);
  const ofType = <K extends CoreToUi['type']>(type: K): Array<Extract<CoreToUi, { type: K }>> => sent.filter((m): m is Extract<CoreToUi, { type: K }> => m.type === type);
  const last = (id: number): AccountView => {
    const all = ofType('account-state').filter((m) => m.id === id);
    const m = all[all.length - 1];
    if (m === undefined) throw new Error('no account-state');
    return m.state;
  };
  /** Fires the oldest timer set, as a clock would: it is gone before it runs. */
  const fire = (): void => {
    const first = [...timers.entries()][0];
    if (first === undefined) throw new Error('no timer');
    timers.delete(first[0]);
    first[1].fn();
  };
  const timerMs = (): number[] => [...timers.values()].map((t) => t.ms).sort((a, b) => a - b);
  return { account, sent, send, ofType, last, timers, timerMs, fire, taken, advance: (ms: number) => (now += ms) };
}

const buy: AccountOrder = { orderId: ID1, ticker: T, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'resting' };

describe('subscriptions', () => {
  it('an account subscription gets a view at once, with the trading account and readAtMs', () => {
    const s = setup();
    expect(s.send({ type: 'account-subscribe', id: 3 })).toBe(true);
    expect(s.last(3)).toEqual({ account: 0, orders: [], ordersCount: 0, positions: [], readAtMs: 1_000_000, balance: null, perpPositions: [], perpOrders: [], perpOrdersCount: 0, perpEquity: null });
  });

  it('with no account every list is null', () => {
    const s = setup();
    s.account.account = null;
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.last(3)).toEqual({ account: null, orders: null, ordersCount: null, positions: null, readAtMs: 1_000_000, balance: null, perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null });
  });

  it('messages that are not its own are not handled and send nothing', () => {
    const s = setup();
    expect(s.send({ type: 'settings-load', id: 1 } as UiToCore)).toBe(false);
    expect(s.sent).toEqual([]);
  });

  it('the fifth account subscription is refused as the data channel words it', () => {
    const s = setup();
    for (let id = 1; id <= 4; id += 1) s.send({ type: 'account-subscribe', id });
    s.send({ type: 'account-subscribe', id: 5 });
    expect(s.sent[s.sent.length - 1]).toEqual({ type: 'error', id: 5, message: 'too many account subscriptions' });
    expect(s.account.has(5)).toBe(false);
  });

  it('a subscribe whose id an account subscription already uses is dropped without an answer', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.sent.length = 0;
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.sent).toEqual([]);
    expect(s.account.has(3)).toBe(true);
    expect(s.account.has(9)).toBe(false);
  });

  it("a subscribe whose id the fake core's own subscriptions use (idInUse) is dropped without an answer", () => {
    const s = setup();
    s.taken.add(8);
    s.send({ type: 'account-subscribe', id: 8 });
    expect(s.sent).toEqual([]);
    expect(s.account.has(8)).toBe(false);
    expect(s.timers.size).toBe(0);
  });

  it('refuse answers a subscribe with an error and these words, and subscribes nothing', () => {
    const s = setup();
    s.account.refuse = 'no account today';
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.sent).toEqual([{ type: 'error', id: 3, message: 'no account today' }]);
    expect(s.account.has(3)).toBe(false);
    expect(s.timers.size).toBe(0);
    s.account.refuse = null;
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.last(3).account).toBe(0);
  });

  it('the balance is null until a script sets it; setBalance pushes the view, the read time the view\'s', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.advance(10);
    s.account.setBalance({ cashMicro: 120_500_000, portfolioMicro: 125_000_000 });
    expect(s.last(3).balance).toEqual({ cashMicro: 120_500_000, portfolioMicro: 125_000_000, readAtMs: 1_000_010 });
    s.account.setBalance(null);
    expect(s.last(3).balance).toBeNull();
  });
});

describe('the account\'s orders, positions and unreadable parts', () => {
  it('addOrder lists the order as Kalshi holds it and pushes the view; an id held is refused; removeOrder takes it out', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.sent.length = 0;
    s.account.addOrder(buy);
    expect(s.last(3)).toMatchObject({ orders: [buy], ordersCount: 1 });
    expect(() => s.account.addOrder({ ...buy, price: 4100 })).toThrow(ID1);
    expect(s.account.removeOrder(ID1)).toBe(true);
    expect(s.account.removeOrder(ID1)).toBe(false);
    expect(s.last(3)).toMatchObject({ orders: [], ordersCount: 0, positions: [] });
    expect(s.ofType('account-state')).toHaveLength(2); // one push per change
    s.account.addOrder(buy); // the id is free again
    expect(s.last(3).orders).toEqual([buy]);
  });

  it('a scenario change with no subscription pushes nothing', () => {
    const s = setup();
    s.account.addOrder(buy);
    s.account.setPosition(T, 100);
    expect(s.sent).toEqual([]);
  });

  it('the account view lists the newest 50 orders newest first and counts them all', () => {
    const s = setup();
    for (let i = 1; i <= 60; i += 1) s.account.addOrder({ ...buy, orderId: `${ID2}-${i}`, price: 1000 + i });
    s.send({ type: 'account-subscribe', id: 3 });
    const view = s.last(3);
    expect(view.ordersCount).toBe(60);
    expect(view.orders).toHaveLength(50);
    expect(view.orders?.[0]?.price).toBe(1060);
  });

  it('positions are listed by ticker and a zero position removes one', () => {
    const s = setup();
    s.account.setPosition('KXB', -300, 123_000);
    s.account.setPosition('KXA', 100);
    s.account.setPosition('KXC', 100);
    s.account.setPosition('KXC', 0);
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.last(3).positions).toEqual([
      { ticker: 'KXA', position: 100, marketExposure: null },
      { ticker: 'KXB', position: -300, marketExposure: 123_000 },
    ]);
  });

  it('unreadable parts are null in the account view', () => {
    const s = setup();
    s.account.setPosition(T, 100);
    s.account.addOrder(buy);
    s.account.setPerpPosition('KXTOYCOINPERP', 5, 1_000_000);
    s.account.addPerpOrder({ orderId: 'p-1', ticker: 'KXTOYCOINPERP', action: 'buy', price: 1_000_000, count: 5 });
    s.account.unreadable = { orders: true, positions: true, perpPositions: true, perpOrders: true };
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.last(3)).toEqual({ account: 0, orders: null, ordersCount: null, positions: null, readAtMs: 1_000_000, balance: null, perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null });
  });

  it('the perps positions, by ticker then subaccount, and the perps equity; a flat position is removed', () => {
    const s = setup();
    s.account.setPerpPosition('KXTOYCOINPERP', -5, 2_000_000, -10_000, 70);
    s.account.setPerpPosition('KXTOYCOINPERP', 5, 1_000_000, 20_000);
    s.account.setPerpPosition('KXAPERP', 100, 3_000_000);
    s.account.setPerpEquity(512_340_000);
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.last(3)).toMatchObject({
      perpPositions: [
        { ticker: 'KXAPERP', subaccount: 0, position: 100, entryPrice: 3_000_000, unrealizedPnl: 0 },
        { ticker: 'KXTOYCOINPERP', subaccount: 0, position: 5, entryPrice: 1_000_000, unrealizedPnl: 20_000 },
        { ticker: 'KXTOYCOINPERP', subaccount: 70, position: -5, entryPrice: 2_000_000, unrealizedPnl: -10_000 },
      ],
      perpEquity: 512_340_000,
    });
    s.account.setPerpPosition('KXAPERP', 0, 0);
    expect(s.last(3)).toMatchObject({ perpPositions: [{ ticker: 'KXTOYCOINPERP', subaccount: 0 }, { ticker: 'KXTOYCOINPERP', subaccount: 70 }] });
    s.account.addPerpOrder({ orderId: 'p-1', ticker: 'KXTOYCOINPERP', action: 'buy', price: 1_000_000, count: 5 });
    s.account.addPerpOrder({ orderId: 'p-2', ticker: 'KXTOYCOINPERP', action: 'sell', price: 2_000_000, count: 100 });
    expect(s.last(3)).toMatchObject({ perpOrders: [{ orderId: 'p-2' }, { orderId: 'p-1' }], perpOrdersCount: 2 });
    expect(s.account.removePerpOrder('p-2')).toBe(true);
    expect(s.last(3)).toMatchObject({ perpOrders: [{ orderId: 'p-1' }], perpOrdersCount: 1 });
  });

  it('each unreadable flag nulls only its own list', () => {
    const s = setup();
    s.account.unreadable = { positions: true };
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.last(3)).toMatchObject({ orders: [], ordersCount: 0, positions: null });
  });
});

describe('the account poll', () => {
  it('pushes the view again every FAKE_ACCOUNT_POLL_MS while subscribed', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.timerMs()).toEqual([FAKE_ACCOUNT_POLL_MS]);
    s.sent.length = 0;
    s.advance(FAKE_ACCOUNT_POLL_MS);
    s.fire();
    expect(s.ofType('account-state')).toHaveLength(1);
    expect(s.last(3).readAtMs).toBe(1_000_000 + FAKE_ACCOUNT_POLL_MS);
    expect(s.timers.size).toBe(1); // armed again
    s.fire();
    expect(s.ofType('account-state')).toHaveLength(2);
  });

  it('keeps one timer for several subscriptions and clears it with the last unsubscribe', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.send({ type: 'account-subscribe', id: 4 });
    expect(s.timers.size).toBe(1);
    s.send({ type: 'account-unsubscribe', id: 3 });
    expect(s.timers.size).toBe(1);
    s.send({ type: 'account-unsubscribe', id: 4 });
    expect(s.timers.size).toBe(0);
    expect(s.account.has(3)).toBe(false);
  });

  it('dropSubscriptions stops every push and clears the timer, sending nothing, and keeps the orders', () => {
    const s = setup();
    s.account.addOrder(buy);
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.timers.size).toBe(1);
    s.sent.length = 0;
    s.account.dropSubscriptions();
    expect(s.timers.size).toBe(0);
    s.account.setPosition(T, 100);
    s.account.pushAccount();
    expect(s.sent).toEqual([]);
    expect(s.account.has(3)).toBe(false);
    s.send({ type: 'account-subscribe', id: 5 });
    expect(s.last(5).orders).toEqual([buy]);
  });

  it('stop clears the timer, for good: a later subscribe, scenario call or poll arms nothing and pushes nothing', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.account.stop();
    expect(s.timers.size).toBe(0);
    s.sent.length = 0;
    s.send({ type: 'account-subscribe', id: 4 });
    s.account.setPosition(T, 100);
    s.account.addOrder(buy);
    s.account.pushAccount();
    expect(s.sent).toEqual([]);
    expect(s.timers.size).toBe(0);
    expect(s.account.has(4)).toBe(false);
  });

  it('pushAccount pushes to every account subscription', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.send({ type: 'account-subscribe', id: 4 });
    s.sent.length = 0;
    s.account.pushAccount();
    expect(s.ofType('account-state').map((m) => m.id)).toEqual([3, 4]);
  });
});
