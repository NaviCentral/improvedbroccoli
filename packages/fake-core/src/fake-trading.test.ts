import { describe, expect, it } from 'vitest';
import type { AccountView, CoreToUi, FeedState, LiveQuote, MarketInfo, TicketIntent, TicketState, UiToCore } from '@improvedbroccoli/protocol';
import type { FakeMarketState } from './fake-checks';
import { FAKE_ACCOUNT_POLL_MS, FAKE_DAY, FAKE_FUNDING_KEPT, FAKE_FUNDING_OFF, FAKE_REFRESH_MS, FAKE_TICKET_POLL_MS, FakeTrading } from './fake-trading';

const T = 'KXFAKE-26DEC-T1';
const KEY1 = 'fa4e0000-0000-4000-8000-000000000001';
const KEY2 = 'fa4e0000-0000-4000-8000-000000000002';
const KEY3 = 'fa4e0000-0000-4000-8000-000000000003';

function quoteOf(yesBid: number | null, yesAsk: number | null, last: number | null = null): LiveQuote {
  return { last, yesBid, yesAsk, volume: null, openInterest: null, ts: null };
}

/** One market as the fake core would hold it: the book is the quote's best bid and ask. */
function marketOf(quote: LiveQuote, status = 'active'): FakeMarketState {
  const info: MarketInfo = {
    ticker: T,
    eventTicker: 'KXFAKE-26DEC',
    title: 'A fake market',
    yesSubTitle: '',
    eventTitle: null,
    seriesTitle: null,
    category: null,
    status,
    openTs: 1,
    closeTs: 4_000_000_000,
    expirationTs: 4_000_000_000,
    settlementTs: null,
    result: null,
    lastPrice: quote.last,
    yesBid: quote.yesBid,
    yesAsk: quote.yesAsk,
    volume: null,
    volume24h: null,
    openInterest: null,
    tickStep: 100,
    syncedAt: 1,
    stale: false,
  };
  const bids = quote.yesBid === null ? [] : [{ price: quote.yesBid, qty: 10_000 }];
  const asks = quote.yesAsk === null ? [] : [{ price: quote.yesAsk, qty: 10_000 }];
  return { info, quote, book: { bids, asks, synced: true, reliable: true, unavailable: false }, liveStatus: null };
}

interface SetupOptions {
  market?: FakeMarketState | null;
  feed?: FeedState;
  refreshMs?: number;
}

function setup(o: SetupOptions = {}) {
  const market = o.market === undefined ? marketOf(quoteOf(4700, 5100)) : o.market;
  const taken = new Set<number>();
  const feed: { state: FeedState } = { state: o.feed ?? 'live' };
  const sent: CoreToUi[] = [];
  let now = 1_000_000;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  const trading = new FakeTrading({
    push: (m) => sent.push(m),
    now: () => now,
    market: () => market,
    feed: () => feed.state,
    idInUse: (id) => taken.has(id),
    setTimer: (fn, ms) => {
      const h = nextTimer++;
      timers.set(h, { fn, ms });
      return h;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
    ...(o.refreshMs === undefined ? {} : { refreshMs: o.refreshMs }),
  });
  const send = (m: UiToCore): boolean => trading.handle(m);
  const ofType = <K extends CoreToUi['type']>(type: K): Array<Extract<CoreToUi, { type: K }>> => sent.filter((m): m is Extract<CoreToUi, { type: K }> => m.type === type);
  const lastTicket = (id: number): TicketState => {
    const all = ofType('ticket-state').filter((m) => m.id === id);
    const m = all[all.length - 1];
    if (m === undefined) throw new Error('no ticket-state');
    return m.state;
  };
  const lastAccount = (id: number): AccountView => {
    const all = ofType('account-state').filter((m) => m.id === id);
    const m = all[all.length - 1];
    if (m === undefined) throw new Error('no account-state');
    return m.state;
  };
  /** Fires the oldest timer set (of that length, when given), as a clock would: it is gone before it runs. */
  const fire = (ms?: number): void => {
    const first = [...timers.entries()].find(([, t]) => ms === undefined || t.ms === ms);
    if (first === undefined) throw new Error('no timer');
    timers.delete(first[0]);
    first[1].fn();
  };
  const timerMs = (): number[] => [...timers.values()].map((t) => t.ms).sort((a, b) => a - b);
  return { trading, sent, send, ofType, lastTicket, lastAccount, timers, timerMs, fire, taken, feed, advance: (ms: number) => (now += ms) };
}

const buy: TicketIntent = { ticker: T, side: 'yes', action: 'buy', price: 4000, count: 100 };

describe('subscriptions', () => {
  it('a ticket subscription gets a state with its id at once: the position not read yet (null), then the state with the position', () => {
    const s = setup();
    expect(s.send({ type: 'ticket-subscribe', id: 7, ticker: T })).toBe(true);
    expect(s.sent).toEqual([
      { type: 'ticket-state', id: 7, state: { position: null, orders: [], others: 0, elsewhere: [], offered: 0 } },
      { type: 'ticket-state', id: 7, state: { position: 0, orders: [], others: 0, elsewhere: [], offered: 0 } },
    ]);
  });

  it('an account subscription gets a view at once, with the trading account and readAtMs', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3)).toEqual({ account: 0, orders: [], elsewhere: [], elsewhereCount: 0, positions: [], ended: [], readAtMs: 1_000_000, balance: null, funding: FAKE_FUNDING_OFF, day: FAKE_DAY });
  });

  it('the account view carries the funding status, kept until a script sets another (null: none), and setFunding pushes it', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3).funding).toEqual(FAKE_FUNDING_OFF);
    s.trading.setFunding({ ...FAKE_FUNDING_KEPT, state: 'stopped', stopReason: 'stopping' });
    expect(s.lastAccount(3).funding).toMatchObject({ state: 'stopped', stopReason: 'stopping' });
    s.trading.setFunding(null);
    expect(s.lastAccount(3).funding).toBeNull();
  });

  it('the account view carries the day figure, fixed until a script sets another (null: unreadable), and setDay pushes it', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3).day).toEqual({ costMicro: 0, capMicro: 10_000_000 });
    s.trading.setDay({ costMicro: 3_250_000, capMicro: 10_000_000 });
    expect(s.lastAccount(3).day).toEqual({ costMicro: 3_250_000, capMicro: 10_000_000 });
    s.trading.setDay(null);
    expect(s.lastAccount(3).day).toBeNull();
  });

  it('with no account every list is null', () => {
    const s = setup();
    s.trading.account = null;
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3)).toEqual({ account: null, orders: null, elsewhere: null, elsewhereCount: null, positions: null, ended: null, readAtMs: 1_000_000, balance: null, funding: FAKE_FUNDING_OFF, day: null });
  });

  it('with no account the ticket state has no position and no orders', () => {
    const s = setup();
    s.trading.addElsewhere({ ticker: T, side: 'yes', action: 'buy', price: 3000, count: 500, state: 'resting' });
    s.trading.account = null;
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    expect(s.lastTicket(7)).toEqual({ position: null, orders: [], others: 0, elsewhere: [], offered: 0 });
  });

  it('messages that are not its own are not handled and send nothing', () => {
    const s = setup();
    expect(s.send({ type: 'settings-load', id: 1 } as UiToCore)).toBe(false);
    expect(s.sent).toEqual([]);
  });

  it('the 13th ticket subscription is refused as the data channel words it', () => {
    const s = setup();
    for (let id = 1; id <= 12; id += 1) s.send({ type: 'ticket-subscribe', id, ticker: T });
    s.send({ type: 'ticket-subscribe', id: 13, ticker: T });
    expect(s.sent[s.sent.length - 1]).toEqual({ type: 'error', id: 13, message: 'too many ticket subscriptions' });
    expect(s.trading.has(13)).toBe(false);
  });

  it('the fifth account subscription is refused as the data channel words it', () => {
    const s = setup();
    for (let id = 1; id <= 4; id += 1) s.send({ type: 'account-subscribe', id });
    s.send({ type: 'account-subscribe', id: 5 });
    expect(s.sent[s.sent.length - 1]).toEqual({ type: 'error', id: 5, message: 'too many account subscriptions' });
    expect(s.trading.has(5)).toBe(false);
  });

  it('a subscribe whose id a ticket or account subscription already uses is dropped without an answer', () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    s.sent.length = 0;
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'ticket-subscribe', id: 3, ticker: T });
    s.send({ type: 'account-subscribe', id: 7 });
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.sent).toEqual([]);
    expect(s.trading.has(7)).toBe(true);
    expect(s.trading.has(3)).toBe(true);
    expect(s.trading.has(9)).toBe(false);
  });

  it("a subscribe whose id the fake core's own subscriptions use (idInUse) is dropped without an answer", () => {
    const s = setup();
    s.taken.add(8);
    s.send({ type: 'ticket-subscribe', id: 8, ticker: T });
    s.send({ type: 'account-subscribe', id: 8 });
    expect(s.sent).toEqual([]);
    expect(s.trading.has(8)).toBe(false);
    expect(s.timers.size).toBe(0);
  });

  it('refuse answers a subscribe with an error and these words, and subscribes nothing', () => {
    const s = setup();
    s.trading.refuse = { ticket: 'no ticket today', account: 'no account today' };
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.sent).toEqual([
      { type: 'error', id: 7, message: 'no ticket today' },
      { type: 'error', id: 3, message: 'no account today' },
    ]);
    expect(s.trading.has(7)).toBe(false);
    expect(s.trading.has(3)).toBe(false);
    expect(s.timers.size).toBe(0);
    s.trading.refuse = {};
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    expect(s.ofType('ticket-state')).toHaveLength(2); // the first state and the one with the position
  });

  it('refuse for one kind leaves the other subscribing', () => {
    const s = setup();
    s.trading.refuse = { ticket: 'no ticket today' };
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3).account).toBe(0);
  });

  it('an unsubscribed ticket gets no more states', () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'ticket-unsubscribe', id: 7 });
    s.sent.length = 0;
    s.trading.setPosition(T, 100);
    expect(s.ofType('ticket-state')).toEqual([]);
  });
});

describe('place', () => {
  it("answers placed first, then pushes the ticket state and the account state with the order, in the ledger's word accepted", () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    s.sent.length = 0;
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    expect(s.sent.map((m) => m.type)).toEqual(['ticket-place-result', 'ticket-state', 'account-state']);
    expect(s.sent[0]).toEqual({ type: 'ticket-place-result', id: 9, result: { kind: 'placed' } });
    const order = { orderKey: KEY1, side: 'yes', action: 'buy', price: 4000, count: 100, state: 'accepted' };
    expect(s.lastTicket(7).orders).toEqual([order]);
    expect(s.lastAccount(3).orders).toEqual([{ ...order, ticker: T }]);
    expect(s.trading.openOrders).toEqual([{ orderKey: KEY1, ticker: T }]);
  });

  it('counts the keys up and puts a NO buy in YES terms as an ask', () => {
    const s = setup();
    s.send({ type: 'ticket-place', id: 1, intent: buy });
    s.send({ type: 'ticket-place', id: 2, intent: { ticker: T, side: 'no', action: 'buy', price: 4800, count: 100 } });
    expect(s.trading.openOrders.map((o) => o.orderKey)).toEqual([KEY1, KEY2]);
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3).orders?.[1]).toMatchObject({ side: 'yes', action: 'sell', price: 5200, count: 100 });
  });

  it('a refused next place adds nothing and pushes nothing, and the one after it places', () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.sent.length = 0;
    s.trading.nextPlace = { kind: 'refused', reason: 'daily-cap' };
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    expect(s.sent).toEqual([{ type: 'ticket-place-result', id: 9, result: { kind: 'refused', reason: 'daily-cap' } }]);
    expect(s.trading.openOrders).toEqual([]);
    expect(s.trading.nextPlace).toBeNull();
    s.send({ type: 'ticket-place', id: 10, intent: buy });
    expect(s.trading.openOrders).toHaveLength(1);
  });

  it('a held place is unanswered until released, then answered as the place would have been (nextPlace read at the release)', () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.sent.length = 0;
    s.trading.holdNextPlace = true;
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    expect(s.sent).toEqual([]);
    expect(s.trading.holdNextPlace).toBe(false);
    s.trading.nextPlace = { kind: 'refused', reason: 'daily-cap' };
    expect(s.trading.releasePlace()).toBe(true);
    expect(s.sent).toEqual([{ type: 'ticket-place-result', id: 9, result: { kind: 'refused', reason: 'daily-cap' } }]);
    expect(s.trading.releasePlace()).toBe(false);
  });

  it('nextPlace overrides the checks', () => {
    const s = setup();
    s.trading.nextPlace = { kind: 'placed' };
    s.send({ type: 'ticket-place', id: 1, intent: { ...buy, count: 5000 } });
    expect(s.trading.openOrders).toHaveLength(1);
  });

  it("a place the checks refuse answers refused with the gateway's word and adds nothing", () => {
    const s = setup();
    s.send({ type: 'ticket-place', id: 1, intent: { ...buy, count: 101 } });
    s.send({ type: 'ticket-place', id: 2, intent: { ...buy, price: 5100 } });
    const results = s.ofType('ticket-place-result').map((m) => m.result);
    expect(results).toEqual([
      { kind: 'refused', reason: 'per-order-cap' },
      { kind: 'refused', reason: 'would-cross' },
    ]);
    expect(s.trading.openOrders).toEqual([]);
  });

  it("the message's postOnly reaches check 13: only false places a crossing order, which fills at once in full; true or absent is would-cross", () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    const cross = { ...buy, price: 5100 };
    s.send({ type: 'ticket-place', id: 1, intent: cross, postOnly: true });
    s.send({ type: 'ticket-place', id: 2, intent: cross });
    s.trading.holdNextPlace = true;
    s.send({ type: 'ticket-place', id: 3, intent: cross, postOnly: false });
    s.trading.releasePlace();
    s.send({ type: 'ticket-place', id: 4, intent: buy, postOnly: false }); // 40¢, below the ask: it rests
    const crossed = { kind: 'refused', reason: 'would-cross' };
    expect(s.ofType('ticket-place-result').map((m) => m.result)).toEqual([crossed, crossed, { kind: 'placed' }, { kind: 'placed' }]);
    expect(s.trading.openOrders).toEqual([{ orderKey: KEY2, ticker: T }]);
    expect(s.lastTicket(7)).toMatchObject({ position: 100, orders: [{ orderKey: KEY2 }] });
    expect(s.trading.spent).toBe(910_000); // the fill's cost stays in the day's
  });

  it('a place in an unknown market is refused and adds nothing', () => {
    const s = setup({ market: null });
    s.send({ type: 'ticket-place', id: 1, intent: buy });
    expect(s.ofType('ticket-place-result')[0]?.result).toEqual({ kind: 'refused', reason: 'book-not-live' });
    expect(s.trading.openOrders).toEqual([]);
  });

  it('a place that takes the day over its cap is refused daily-cap, after the orders before it were placed', () => {
    const s = setup({ market: marketOf(quoteOf(8900, 9100)) });
    const at9000 = { ...buy, price: 9000 };
    for (let i = 0; i < 11; i += 1) s.send({ type: 'ticket-place', id: i, intent: at9000 }); // 11 x $0.90 = $9.90 of the $10.00
    expect(s.trading.openOrders).toHaveLength(11);
    s.send({ type: 'ticket-place', id: 99, intent: at9000 });
    expect(s.ofType('ticket-place-result').pop()?.result).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(s.trading.openOrders).toHaveLength(11);
  });

  it('an unknown or not-placed answer adds nothing either', () => {
    const s = setup();
    s.trading.nextPlace = { kind: 'unknown' };
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    s.trading.nextPlace = { kind: 'not-placed', code: 'rejected' };
    s.send({ type: 'ticket-place', id: 10, intent: buy });
    expect(s.trading.openOrders).toEqual([]);
  });
});

describe('cancel, fill and end', () => {
  function withOrder() {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    s.sent.length = 0;
    return s;
  }

  it('a cancel answers canceled, removes the order and lists it as ended canceled-by-improvedbroccoli', () => {
    const s = withOrder();
    s.advance(500);
    s.send({ type: 'ticket-cancel', id: 11, orderKey: KEY1 });
    expect(s.sent[0]).toEqual({ type: 'ticket-cancel-result', id: 11, result: { kind: 'canceled' } });
    expect(s.lastTicket(7).orders).toEqual([]);
    expect(s.lastAccount(3).orders).toEqual([]);
    expect(s.lastAccount(3).ended).toEqual([{ ticker: T, side: 'yes', action: 'buy', price: 4000, count: 100, how: 'canceled-by-improvedbroccoli', endedAtMs: 1_000_500 }]);
  });

  it('while stopping (a press of the kill switch) a place, a take and a move are refused stopping, a cancel goes, and funding shows stopped', () => {
    const s = withOrder();
    s.trading.setFunding(FAKE_FUNDING_KEPT);
    s.trading.setStopping(true);
    expect(s.lastAccount(3).funding).toMatchObject({ state: 'stopped', stopReason: 'stopping' });
    s.send({ type: 'ticket-place', id: 10, intent: { ...buy, price: 3800 } });
    s.send({ type: 'ticket-take', id: 11, intent: { ...buy, price: 5100 } });
    s.send({ type: 'ticket-amend', id: 12, orderKey: KEY1, price: 4500, count: 100 });
    s.send({ type: 'ticket-cancel', id: 13, orderKey: KEY1 });
    const stop = { kind: 'refused', reason: 'stopping' };
    expect(s.sent.flatMap((m) => ('result' in m ? [m.result] : []))).toEqual([stop, stop, stop, { kind: 'canceled' }]);
  });

  it("the sweep cancels every one of improvedbroccoli's orders, ended canceled-by-improvedbroccoli, and leaves an order placed elsewhere", () => {
    const s = withOrder();
    s.trading.addElsewhere({ ticker: T, side: 'yes', action: 'buy', price: 3000, count: 100, state: 'resting' });
    expect(s.trading.sweep()).toBe(1);
    expect(s.lastAccount(3)).toMatchObject({ orders: [], elsewhereCount: 1, ended: [{ price: 4000, how: 'canceled-by-improvedbroccoli' }] });
  });

  it('a cancel of an unknown key is not-sent with the gateway reason word and pushes nothing', () => {
    const s = withOrder();
    s.send({ type: 'ticket-cancel', id: 11, orderKey: 'fa4e0000-0000-4000-8000-0000000000ff' });
    expect(s.sent).toEqual([{ type: 'ticket-cancel-result', id: 11, result: { kind: 'not-sent', reason: 'no-such-order' } }]);
    expect(s.trading.openOrders).toHaveLength(1);
  });

  it('a cancel of an order that has ended is not-sent ended, as the gateway answers: after a fill, after endOutside and after a cancel', () => {
    const s = setup();
    for (let id = 1; id <= 3; id += 1) s.send({ type: 'ticket-place', id, intent: buy });
    s.trading.fill(KEY1);
    s.trading.endOutside(KEY2);
    s.send({ type: 'ticket-cancel', id: 20, orderKey: KEY3 });
    s.sent.length = 0;
    for (const [id, key] of [[21, KEY1], [22, KEY2], [23, KEY3]] as const) s.send({ type: 'ticket-cancel', id, orderKey: key });
    expect(s.ofType('ticket-cancel-result').map((m) => m.result)).toEqual([
      { kind: 'not-sent', reason: 'ended' },
      { kind: 'not-sent', reason: 'ended' },
      { kind: 'not-sent', reason: 'ended' },
    ]);
    expect(s.sent).toHaveLength(3); // nothing pushed
  });

  it('a scripted not-confirmed cancel leaves the order open, cancel-asked in the store, and pushes the change', () => {
    const s = withOrder();
    s.trading.nextCancel = { kind: 'not-confirmed' };
    s.send({ type: 'ticket-cancel', id: 11, orderKey: KEY1 });
    expect(s.sent[0]).toEqual({ type: 'ticket-cancel-result', id: 11, result: { kind: 'not-confirmed' } });
    expect(s.trading.openOrders).toHaveLength(1);
    expect(s.trading.nextCancel).toBeNull();
    expect(s.lastTicket(7).orders[0]?.state).toBe('cancel-asked');
    expect(s.lastAccount(3).orders?.[0]?.state).toBe('cancel-asked');
  });

  it('a scripted not-sent cancel leaves the order as it was, accepted, and pushes nothing', () => {
    const s = withOrder();
    s.trading.nextCancel = { kind: 'not-sent', reason: 'unreachable' };
    s.send({ type: 'ticket-cancel', id: 11, orderKey: KEY1 });
    expect(s.sent).toEqual([{ type: 'ticket-cancel-result', id: 11, result: { kind: 'not-sent', reason: 'unreachable' } }]);
    expect(s.trading.openOrders).toHaveLength(1);
    s.send({ type: 'account-subscribe', id: 4 });
    expect(s.lastAccount(4).orders?.[0]?.state).toBe('accepted');
  });

  it('a move answers amended and pushes the order at its new price, its key kept, and the day counts its larger cost', () => {
    const s = withOrder();
    s.send({ type: 'ticket-amend', id: 12, orderKey: KEY1, price: 4500, count: 100 }); // the YES price: the bid goes to 45 cents
    expect(s.sent[0]).toEqual({ type: 'ticket-amend-result', id: 12, result: { kind: 'amended', filled: null, left: null } });
    expect(s.lastTicket(7).orders).toEqual([{ orderKey: KEY1, side: 'yes', action: 'buy', price: 4500, count: 100, state: 'accepted' }]);
    expect(s.lastAccount(3).orders?.[0]).toMatchObject({ orderKey: KEY1, price: 4500, count: 100 });
    expect(s.trading.spent).toBe(450_000);
  });

  it('a move is refused, pushing nothing, for a key not its own, a move to the best ask, a larger count and no change', () => {
    const s = withOrder();
    for (const [orderKey, price, count, reason] of [
      ['fa4e0000-0000-4000-8000-0000000000ff', 4500, 100, 'no-such-order'],
      [KEY1, 5100, 100, 'would-cross'],
      [KEY1, 4000, 200, 'amend-grows'],
      [KEY1, 4000, 100, 'no-change'],
    ] as const) {
      s.send({ type: 'ticket-amend', id: 12, orderKey, price, count });
      expect(s.sent.pop()).toEqual({ type: 'ticket-amend-result', id: 12, result: { kind: 'refused', reason } });
    }
    expect(s.sent).toEqual([]);
  });

  it('a change pushes the orders with the position last told, then again with the new position', () => {
    const s = withOrder();
    s.trading.fill(KEY1);
    const states = s.ofType('ticket-state').map((m) => ({ position: m.state.position, orders: m.state.orders.length }));
    expect(states).toEqual([
      { position: 0, orders: 0 },
      { position: 100, orders: 0 },
    ]);
    s.sent.length = 0;
    s.trading.addElsewhere({ ticker: T, side: 'yes', action: 'buy', price: 3000, count: 500, state: 'resting' });
    expect(s.ofType('ticket-state').map((m) => m.state.position)).toEqual([100]); // the position didn't change: one push
  });

  it('a fill ends the order filled and moves the position by its count in YES terms', () => {
    const s = withOrder();
    expect(s.trading.fill(KEY1)).toBe(true);
    expect(s.trading.fill(KEY1)).toBe(false);
    expect(s.lastTicket(7)).toMatchObject({ position: 100, orders: [] });
    expect(s.lastAccount(3).positions).toEqual([{ ticker: T, position: 100, marketExposure: null }]);
    expect(s.lastAccount(3).ended?.[0]).toMatchObject({ ticker: T, how: 'filled', count: 100 });
  });

  it('a filled ask (a NO buy) moves the position down', () => {
    const s = setup();
    s.send({ type: 'ticket-place', id: 1, intent: { ticker: T, side: 'no', action: 'buy', price: 4800, count: 100 } });
    s.trading.fill(KEY1);
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    expect(s.lastTicket(7).position).toBe(-100);
  });

  it('a fill that brings the position back to zero removes it', () => {
    const s = setup();
    s.trading.setPosition(T, -100);
    s.send({ type: 'ticket-place', id: 1, intent: buy });
    s.trading.fill(KEY1);
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3).positions).toEqual([]);
  });

  it("a fill keeps the order's cost in the day's cost; a improvedbroccoli cancel and endOutside give back the unfilled cost", () => {
    const s = setup();
    for (let id = 1; id <= 3; id += 1) s.send({ type: 'ticket-place', id, intent: buy });
    expect(s.trading.spent).toBe(1_200_000);
    s.trading.fill(KEY1);
    expect(s.trading.spent).toBe(1_200_000); // filled: still spent
    s.send({ type: 'ticket-cancel', id: 4, orderKey: KEY2 });
    expect(s.trading.spent).toBe(800_000);
    s.trading.endOutside(KEY3);
    expect(s.trading.spent).toBe(400_000); // only the filled order's cost is left
    s.send({ type: 'ticket-preview', id: 5, intent: buy });
    expect(s.ofType('ticket-preview-result').pop()?.preview).toMatchObject({ kind: 'ok', dayCostBefore: 400_000, dayCostAfter: 800_000 });
  });

  it("the day's cost counts each order's fee too; a cancel and endOutside give back the unfilled cost and fee, a fill keeps them", () => {
    const s = setup();
    s.trading.fee = 7_000;
    for (let id = 1; id <= 3; id += 1) s.send({ type: 'ticket-place', id, intent: buy });
    s.trading.fee = 0; // a later fee doesn't change the orders already placed
    expect(s.trading.spent).toBe(3 * 407_000);
    s.trading.fill(KEY1);
    expect(s.trading.spent).toBe(3 * 407_000);
    s.send({ type: 'ticket-cancel', id: 4, orderKey: KEY2 });
    expect(s.trading.spent).toBe(2 * 407_000);
    s.trading.endOutside(KEY3);
    expect(s.trading.spent).toBe(407_000);
    s.send({ type: 'ticket-preview', id: 5, intent: buy });
    expect(s.ofType('ticket-preview-result').pop()?.preview).toMatchObject({ kind: 'ok', dayCostBefore: 407_000, dayCostAfter: 807_000 });
  });

  it('a filled order keeps counting toward the daily cap', () => {
    const s = setup({ market: marketOf(quoteOf(8900, 9100)) });
    const at9000 = { ...buy, price: 9000 };
    for (let i = 0; i < 11; i += 1) s.send({ type: 'ticket-place', id: i, intent: at9000 });
    for (let i = 1; i <= 11; i += 1) s.trading.fill(`fa4e0000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(s.trading.openOrders).toEqual([]);
    s.send({ type: 'ticket-place', id: 99, intent: at9000 });
    expect(s.ofType('ticket-place-result').pop()?.result).toEqual({ kind: 'refused', reason: 'daily-cap' });
  });

  it('a test may set another store word on an open order, and the ticket state and the account view show it', () => {
    const s = withOrder();
    expect(s.trading.setOrderState(KEY1, 'cancel-asked')).toBe(true);
    expect(s.trading.setOrderState('nope', 'cancel-asked')).toBe(false);
    expect(s.lastTicket(7).orders[0]?.state).toBe('cancel-asked');
    expect(s.lastAccount(3).orders?.[0]?.state).toBe('cancel-asked');
  });

  it('endOutside ends the order canceled', () => {
    const s = withOrder();
    expect(s.trading.endOutside(KEY1)).toBe(true);
    expect(s.trading.endOutside('nope')).toBe(false);
    expect(s.lastAccount(3).ended?.[0]).toMatchObject({ how: 'canceled' });
    expect(s.lastTicket(7).orders).toEqual([]);
  });

  it('ended orders are newest first', () => {
    const s = setup();
    s.send({ type: 'ticket-place', id: 1, intent: buy });
    s.send({ type: 'ticket-place', id: 2, intent: { ...buy, price: 4100 } });
    s.trading.endOutside(KEY1);
    s.advance(10);
    s.trading.fill(KEY2);
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3).ended?.map((e) => e.how)).toEqual(['filled', 'canceled']);
  });
});

describe('elsewhere, positions and unreadable parts', () => {
  const other = { ticker: T, side: 'yes', action: 'buy', price: 3000, count: 500, state: 'resting' } as const;

  it("an order placed elsewhere shows in the account view with Kalshi's word and in the ticket state with the store's, without a key", () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    s.sent.length = 0;
    s.trading.addElsewhere(other);
    expect(s.lastAccount(3)).toMatchObject({ elsewhere: [other], elsewhereCount: 1 });
    expect(s.lastTicket(7)).toMatchObject({ others: 1, elsewhere: [{ side: 'yes', action: 'buy', price: 3000, count: 500, state: 'accepted' }] });
    expect(s.lastTicket(7).elsewhere[0]).not.toHaveProperty('ticker');
    expect(s.trading.removeElsewhere(T, 3000)).toBe(true);
    expect(s.trading.removeElsewhere(T, 3000)).toBe(false);
    expect(s.lastAccount(3)).toMatchObject({ elsewhere: [], elsewhereCount: 0 });
    expect(s.lastTicket(7)).toMatchObject({ others: 0, elsewhere: [] });
  });

  it("an elsewhere order in another market doesn't push that market's ticket", () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.sent.length = 0;
    s.trading.addElsewhere({ ...other, ticker: 'KXOTHER-1' });
    expect(s.ofType('ticket-state')).toEqual([]);
    expect(s.sent).toEqual([]); // no account subscription
  });

  it('the account view lists the newest 50 elsewhere orders newest first and counts them all; the ticket state the newest 20', () => {
    const s = setup();
    for (let i = 1; i <= 60; i += 1) s.trading.addElsewhere({ ...other, price: 1000 + i });
    s.send({ type: 'account-subscribe', id: 3 });
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    const view = s.lastAccount(3);
    expect(view.elsewhereCount).toBe(60);
    expect(view.elsewhere).toHaveLength(50);
    expect(view.elsewhere?.[0]?.price).toBe(1060);
    const state = s.lastTicket(7);
    expect(state.others).toBe(60);
    expect(state.elsewhere).toHaveLength(20);
    expect(state.elsewhere[0]?.price).toBe(1041);
    expect(state.elsewhere[19]?.price).toBe(1060);
  });

  it('positions are listed by ticker and a zero position removes one', () => {
    const s = setup();
    s.trading.setPosition('KXB', -300, 123_000);
    s.trading.setPosition('KXA', 100);
    s.trading.setPosition('KXC', 100);
    s.trading.setPosition('KXC', 0);
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3).positions).toEqual([
      { ticker: 'KXA', position: 100, marketExposure: null },
      { ticker: 'KXB', position: -300, marketExposure: 123_000 },
    ]);
  });

  it('unreadable parts are null in the account view, and the ticket position is null when positions is set', () => {
    const s = setup();
    s.trading.setPosition(T, 100);
    s.trading.addElsewhere({ ...other });
    s.trading.unreadable = { orders: true, elsewhere: true, positions: true, ended: true };
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3)).toEqual({ account: 0, orders: null, elsewhere: null, elsewhereCount: null, positions: null, ended: null, readAtMs: 1_000_000, balance: null, funding: FAKE_FUNDING_OFF, day: FAKE_DAY });
    s.trading.unreadable = { positions: true };
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    expect(s.lastTicket(7).position).toBeNull();
  });

  it('with unreadable orders no ticket state is pushed: not at subscribe, on a change or on the poll', () => {
    const s = setup();
    s.trading.unreadable = { orders: true };
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.trading.setPosition(T, 100);
    s.fire(FAKE_TICKET_POLL_MS);
    expect(s.ofType('ticket-state')).toEqual([]);
    s.trading.unreadable = {};
    s.trading.setPosition(T, 200);
    expect(s.lastTicket(7).position).toBe(200);
  });

  it('each unreadable flag nulls only its own list', () => {
    const s = setup();
    s.trading.unreadable = { ended: true };
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.lastAccount(3)).toMatchObject({ orders: [], elsewhere: [], elsewhereCount: 0, positions: [], ended: null });
  });
});

describe('preview', () => {
  const preview = (s: ReturnType<typeof setup>, intent: TicketIntent) => {
    s.send({ type: 'ticket-preview', id: 5, intent });
    const m = s.ofType('ticket-preview-result').pop();
    if (m === undefined) throw new Error('no preview');
    expect(m.id).toBe(5);
    return m.preview;
  };

  it('an ok buy: maxCost is price times count, no fee, the $10 cap and the day before, no cross, no band (fluffyfiesta\'s decision 28)', () => {
    const s = setup();
    expect(preview(s, buy)).toEqual({
      kind: 'ok',
      maxCost: 400_000,
      maxFee: 0,
      dayCostBefore: 0,
      dayCostAfter: 400_000,
      dayCap: 10_000_000,
      wouldCross: false,
      overCap: false,
      payoff: { kind: 'value', payout: 1_000_000, profitIfRight: 600_000, maxLoss: 400_000 },
    });
  });

  it('the fee stand-in is the preview maxFee', () => {
    const s = setup();
    s.trading.fee = 7_000;
    expect(preview(s, buy)).toMatchObject({ kind: 'ok', maxFee: 7_000 });
  });

  it("the day's cost before is the open orders' costs", () => {
    const s = setup();
    s.send({ type: 'ticket-place', id: 1, intent: buy });
    const p = preview(s, buy);
    expect(p).toMatchObject({ kind: 'ok', dayCostBefore: 400_000, dayCostAfter: 800_000 });
  });

  it('a NO buy costs $1 less the YES price', () => {
    const s = setup();
    const p = preview(s, { ticker: T, side: 'no', action: 'buy', price: 5500, count: 100 });
    // As a YES ask at 4500: pays 5500 a contract.
    expect(p).toMatchObject({ kind: 'ok', maxCost: 550_000 });
  });

  it('a count over the per-order cap is unavailable', () => {
    const s = setup();
    expect(preview(s, { ...buy, count: 101 })).toEqual({ kind: 'unavailable', reason: 'over-per-order-cap' });
  });

  it('wouldCross follows the live book', () => {
    const s = setup();
    expect(preview(s, { ...buy, price: 5100 })).toMatchObject({ kind: 'ok', wouldCross: true });
    expect(preview(s, { ...buy, side: 'yes', action: 'sell', price: 4700 })).toMatchObject({ kind: 'ok', wouldCross: true });
    expect(preview(s, { ...buy, side: 'yes', action: 'sell', price: 5000 })).toMatchObject({ kind: 'ok', wouldCross: false });
  });

  it('an unknown market is unavailable', () => {
    const s = setup({ market: null });
    expect(preview(s, buy)).toMatchObject({ kind: 'unavailable' });
  });

  it('a market that is not active, or a feed that is not live, is unavailable', () => {
    expect(preview(setup({ market: marketOf(quoteOf(4700, 5100), 'closed') }), buy)).toEqual({ kind: 'unavailable', reason: 'market-not-active' });
    const s = setup({ feed: 'reconnecting' });
    expect(preview(s, buy)).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
    s.feed.state = 'live';
    expect(preview(s, buy)).toMatchObject({ kind: 'ok' });
  });

  it('an order that takes the day over the cap says overCap', () => {
    const s = setup({ market: marketOf(quoteOf(8900, 9100)) });
    const at9000 = { ...buy, price: 9000 };
    for (let i = 0; i < 11; i += 1) s.send({ type: 'ticket-place', id: i, intent: at9000 });
    expect(preview(s, at9000)).toMatchObject({ kind: 'ok', dayCostBefore: 9_900_000, dayCostAfter: 10_800_000, overCap: true });
  });

  it('previewOverride answers every preview', () => {
    const s = setup();
    s.trading.previewOverride = { kind: 'unavailable', reason: 'no-live-book' };
    expect(preview(s, buy)).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
    expect(preview(s, { ...buy, count: 5000 })).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
  });
});

describe('close and put back', () => {
  it('are refused as not in the fake core', () => {
    const s = setup();
    s.send({ type: 'ticket-close', id: 1, ticker: T });
    s.send({ type: 'ticket-put-back', id: 2, ticker: T });
    expect(s.sent).toEqual([
      { type: 'ticket-close-result', id: 1, result: { kind: 'refused', reason: 'not-in-fake-core' } },
      { type: 'ticket-put-back-result', id: 2, result: { kind: 'none' } },
    ]);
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
    expect(s.lastAccount(3).readAtMs).toBe(1_000_000 + FAKE_ACCOUNT_POLL_MS);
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
  });

  it('dropSubscriptions stops every push and clears the timers, sending nothing, and keeps the orders', () => {
    const s = setup();
    s.send({ type: 'ticket-place', id: 1, intent: buy });
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.timers.size).toBe(2);
    s.sent.length = 0;
    s.trading.dropSubscriptions();
    expect(s.timers.size).toBe(0);
    s.trading.setPosition(T, 100);
    s.trading.pushAccount();
    expect(s.sent).toEqual([]);
    expect(s.trading.openOrders).toEqual([{ orderKey: KEY1, ticker: T }]);
    expect(s.trading.has(7)).toBe(false);
    expect(s.trading.has(3)).toBe(false);
  });

  it('stop clears the timers', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.trading.stop();
    expect(s.timers.size).toBe(0);
  });

  it('stop is for good: a later subscribe, scenario call or poll arms nothing and pushes nothing', () => {
    for (const refreshMs of [0, FAKE_REFRESH_MS]) {
      const s = setup({ refreshMs });
      s.send({ type: 'account-subscribe', id: 3 });
      s.trading.stop();
      s.sent.length = 0;
      s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
      s.send({ type: 'account-subscribe', id: 4 });
      s.trading.setPosition(T, 100);
      s.trading.addElsewhere({ ticker: T, side: 'yes', action: 'buy', price: 3000, count: 500, state: 'resting' });
      s.trading.pushAccount();
      expect(s.sent).toEqual([]);
      expect(s.timers.size).toBe(0);
      expect(s.trading.has(7)).toBe(false);
      expect(s.trading.has(4)).toBe(false);
    }
  });

  it('pushAccount pushes to every account subscription', () => {
    const s = setup();
    s.send({ type: 'account-subscribe', id: 3 });
    s.send({ type: 'account-subscribe', id: 4 });
    s.sent.length = 0;
    s.trading.pushAccount();
    expect(s.ofType('account-state').map((m) => m.id)).toEqual([3, 4]);
  });
});

describe('the ticket poll', () => {
  it('each ticket subscription has its own timer: it pushes only its own state every FAKE_TICKET_POLL_MS, and arms again', () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'ticket-subscribe', id: 8, ticker: 'KXOTHER-1' });
    expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS, FAKE_TICKET_POLL_MS]); // one timer each
    s.sent.length = 0;
    s.fire(FAKE_TICKET_POLL_MS); // the oldest: subscription 7's
    expect(s.ofType('ticket-state').map((m) => m.id)).toEqual([7]);
    expect(s.timers.size).toBe(2);
    s.fire(FAKE_TICKET_POLL_MS); // subscription 8's
    expect(s.ofType('ticket-state').map((m) => m.id)).toEqual([7, 8]);
    s.fire(FAKE_TICKET_POLL_MS);
    s.fire(FAKE_TICKET_POLL_MS);
    expect(s.ofType('ticket-state').map((m) => m.id)).toEqual([7, 8, 7, 8]);
  });

  it("is cleared by that subscription's unsubscribe, the other's stays", () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'ticket-subscribe', id: 8, ticker: T });
    s.send({ type: 'ticket-unsubscribe', id: 7 });
    expect(s.timers.size).toBe(1);
    s.send({ type: 'ticket-unsubscribe', id: 8 });
    expect(s.timers.size).toBe(0);
  });

  it('is separate from the account poll', () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS, FAKE_ACCOUNT_POLL_MS]);
    s.send({ type: 'account-unsubscribe', id: 3 });
    expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS]);
  });
});

describe('the first ticket state', () => {
  it('carries no position, then the state with it follows at once with refreshMs 0, and no timer is set for it', () => {
    const s = setup();
    s.trading.setPosition(T, 300);
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    expect(s.ofType('ticket-state').map((m) => m.state.position)).toEqual([null, 300]);
    expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS]);
  });

  it('with refreshMs 300 the state with the position comes 300 ms after the first, through the timer', () => {
    const s = setup({ refreshMs: FAKE_REFRESH_MS });
    s.trading.setPosition(T, 300);
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    expect(s.ofType('ticket-state').map((m) => m.state.position)).toEqual([null]);
    expect(s.timerMs()).toEqual([FAKE_REFRESH_MS, FAKE_TICKET_POLL_MS]);
    s.fire(FAKE_REFRESH_MS);
    expect(s.ofType('ticket-state').map((m) => m.state.position)).toEqual([null, 300]);
    expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS]);
  });

  it('with unreadable positions it stays null and nothing follows', () => {
    for (const refreshMs of [0, FAKE_REFRESH_MS]) {
      const s = setup({ refreshMs });
      s.trading.unreadable = { positions: true };
      s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
      expect(s.ofType('ticket-state').map((m) => m.state.position)).toEqual([null]);
      expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS]);
    }
  });

  it('with no account it is one state with a null position, and nothing follows', () => {
    for (const refreshMs of [0, FAKE_REFRESH_MS]) {
      const s = setup({ refreshMs });
      s.trading.account = null;
      s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
      expect(s.ofType('ticket-state')).toHaveLength(1);
      expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS]);
    }
  });

  it('a market the fake core does not know keeps the position null and nothing follows, then or on a change', () => {
    for (const refreshMs of [0, FAKE_REFRESH_MS]) {
      const s = setup({ market: null, refreshMs });
      s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
      s.trading.setPosition(T, 100);
      if (refreshMs > 0) s.fire(FAKE_REFRESH_MS);
      expect(s.ofType('ticket-state').map((m) => m.state.position)).toEqual([null, null]); // the first state, then the change's orders push; no second one
      expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS]);
    }
  });

  it('an unsubscribe before the follow-up clears it', () => {
    const s = setup({ refreshMs: FAKE_REFRESH_MS });
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'ticket-unsubscribe', id: 7 });
    expect(s.timers.size).toBe(0);
  });
});

describe('the refresh after a change (refreshMs > 0)', () => {
  function subscribed() {
    const s = setup({ refreshMs: FAKE_REFRESH_MS });
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    s.fire(FAKE_REFRESH_MS); // the first state's follow-up
    s.sent.length = 0;
    return s;
  }

  it('a place is answered at once and the states follow refreshMs later, through the timer', () => {
    const s = subscribed();
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    expect(s.sent).toEqual([{ type: 'ticket-place-result', id: 9, result: { kind: 'placed' } }]);
    expect(s.timerMs()).toContain(FAKE_REFRESH_MS);
    s.fire(FAKE_REFRESH_MS);
    expect(s.sent.map((m) => m.type)).toEqual(['ticket-place-result', 'ticket-state', 'account-state']);
    expect(s.lastTicket(7).orders).toHaveLength(1);
    expect(s.lastAccount(3).orders).toHaveLength(1);
  });

  it('a cancel is answered at once and the lists without the order follow later', () => {
    const s = subscribed();
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    s.fire(FAKE_REFRESH_MS);
    s.sent.length = 0;
    s.send({ type: 'ticket-cancel', id: 11, orderKey: KEY1 });
    expect(s.sent).toEqual([{ type: 'ticket-cancel-result', id: 11, result: { kind: 'canceled' } }]);
    s.fire(FAKE_REFRESH_MS);
    expect(s.lastTicket(7).orders).toEqual([]);
    expect(s.lastAccount(3).orders).toEqual([]);
  });

  it('every kind of change waits, and several changes within the wait push once', () => {
    const s = subscribed();
    s.send({ type: 'ticket-place', id: 1, intent: buy });
    s.send({ type: 'ticket-place', id: 2, intent: { ...buy, price: 4100 } });
    s.trading.setPosition(T, 100);
    s.trading.addElsewhere({ ticker: T, side: 'yes', action: 'buy', price: 3000, count: 500, state: 'resting' });
    s.trading.removeElsewhere(T, 3000);
    s.trading.setOrderState(KEY1, 'cancel-asked');
    s.trading.fill(KEY2);
    s.trading.endOutside(KEY1);
    expect(s.ofType('ticket-state')).toEqual([]);
    expect(s.ofType('account-state')).toEqual([]);
    expect(s.timerMs().filter((ms) => ms === FAKE_REFRESH_MS)).toHaveLength(1);
    s.fire(FAKE_REFRESH_MS);
    expect(s.ofType('ticket-state').map((m) => m.state.position)).toEqual([0, 200]); // the orders with the last position, then the new one
    expect(s.ofType('account-state')).toHaveLength(1);
    expect(s.lastTicket(7)).toMatchObject({ position: 200, orders: [] });
    expect(s.timerMs()).not.toContain(FAKE_REFRESH_MS);
    s.trading.setPosition(T, 0); // a change after the push waits for its own timer
    expect(s.timerMs()).toContain(FAKE_REFRESH_MS);
  });

  it('a change in another market refreshes the account but not this ticket', () => {
    const s = subscribed();
    s.trading.setPosition('KXOTHER-1', 100);
    s.fire(FAKE_REFRESH_MS);
    expect(s.ofType('ticket-state')).toEqual([]);
    expect(s.ofType('account-state')).toHaveLength(1);
  });

  it('dropSubscriptions clears the pending timers and nothing is pushed', () => {
    const s = setup({ refreshMs: FAKE_REFRESH_MS });
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    s.sent.length = 0;
    s.trading.dropSubscriptions();
    expect(s.timers.size).toBe(0);
    s.trading.setPosition(T, 100); // nobody subscribed: no timer, nothing sent
    expect(s.timers.size).toBe(0);
    expect(s.sent).toEqual([]);
  });

  it('stop clears the pending timers', () => {
    const s = subscribed();
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    s.trading.stop();
    expect(s.timers.size).toBe(0);
  });

  it('a push that is due when the subscriptions are gone sends nothing', () => {
    const s = subscribed();
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    s.send({ type: 'ticket-unsubscribe', id: 7 });
    s.send({ type: 'account-unsubscribe', id: 3 });
    s.sent.length = 0;
    s.fire(FAKE_REFRESH_MS);
    expect(s.sent).toEqual([]);
  });

  it('with refreshMs 0 a change pushes at once and sets no timer', () => {
    const s = setup();
    s.send({ type: 'ticket-subscribe', id: 7, ticker: T });
    s.send({ type: 'account-subscribe', id: 3 });
    s.sent.length = 0;
    s.send({ type: 'ticket-place', id: 9, intent: buy });
    expect(s.sent.map((m) => m.type)).toEqual(['ticket-place-result', 'ticket-state', 'account-state']);
    expect(s.timerMs()).toEqual([FAKE_TICKET_POLL_MS, FAKE_ACCOUNT_POLL_MS]);
  });
});

describe('the take', () => {
  it('fills in full when the checks pass, is refused with the place\'s words when they fail, and answers a scripted result once', () => {
    const s = setup();
    // the best ask is 5100: a buy at it crosses
    const intent = { ticker: T, side: 'yes' as const, action: 'buy' as const, price: 5100, count: 100 };
    s.send({ type: 'ticket-take', id: 1, intent });
    s.trading.nextTake = { kind: 'partial', filled: 100, left: 100, limit: 5400 };
    s.send({ type: 'ticket-take', id: 2, intent });
    s.send({ type: 'ticket-take', id: 3, intent });
    s.trading.account = null;
    s.send({ type: 'ticket-take', id: 4, intent });
    expect(s.sent.map((m) => (m.type === 'ticket-take-result' ? [m.id, m.result.kind] : m.type))).toEqual([
      [1, 'filled'],
      [2, 'partial'],
      [3, 'filled'],
      [4, 'refused'],
    ]);
  });

  it('goes at its slippage limit, as the real core sends it (fluffyfiesta\'s decision 28), and says it: 3 ticks through, so a move of more than 3 ticks is not-crossing', () => {
    const s = setup();
    const take = (id: number, price: number, action: 'buy' | 'sell' = 'buy', side: 'yes' | 'no' = 'yes') => {
      s.send({ type: 'ticket-take', id, intent: { ticker: T, side, action, price, count: 100 } });
      return s.ofType('ticket-take-result').find((r) => r.id === id)?.result;
    };
    // The book is 47 to 51 cents: a buy counts up from the lower of the shown price and the ask, a sell down from the higher of it and the bid.
    expect(take(1, 5100)).toStrictEqual({ kind: 'filled', filled: 100, left: 0, limit: 5400 });
    expect(take(2, 4800)).toStrictEqual({ kind: 'filled', filled: 100, left: 0, limit: 5100 });
    expect(take(3, 4700)).toStrictEqual({ kind: 'refused', reason: 'not-crossing' });
    expect(take(4, 5100, 'sell')).toStrictEqual({ kind: 'refused', reason: 'not-crossing' });
    expect(take(5, 4700, 'sell')).toStrictEqual({ kind: 'filled', filled: 100, left: 0, limit: 4400 });
    // A NO sell at 49 cents is a YES bid at 51: 54 cents of YES, so 46 cents of NO, in the order side's own terms.
    expect(take(6, 4900, 'sell', 'no')).toStrictEqual({ kind: 'filled', filled: 100, left: 0, limit: 4600 });
  });

  it('the ticket-preview with take answers the limit and the cost at it; without it, neither a band nor a limit', () => {
    const s = setup();
    const intent = { ticker: T, side: 'yes' as const, action: 'buy' as const, price: 5100, count: 100 };
    s.send({ type: 'ticket-preview', id: 1, intent });
    s.send({ type: 'ticket-preview', id: 2, intent, take: true });
    const [resting, take] = s.ofType('ticket-preview-result').map((m) => m.preview);
    expect(resting).toMatchObject({ kind: 'ok', maxCost: 510_000 });
    expect(resting).not.toHaveProperty('band');
    expect(resting).not.toHaveProperty('slippage');
    expect(take).toMatchObject({ kind: 'ok', maxCost: 540_000, slippage: { kind: 'limit', price: 5400 } });
  });

  it('with an empty opposing side nothing can be taken: refused nothing-to-fill, its preview says nothing-to-fill', () => {
    const s = setup({ market: marketOf(quoteOf(4700, null)) });
    const intent = { ticker: T, side: 'yes' as const, action: 'buy' as const, price: 5100, count: 100 };
    s.send({ type: 'ticket-take', id: 1, intent });
    s.send({ type: 'ticket-preview', id: 2, intent, take: true });
    expect(s.ofType('ticket-take-result')[0]?.result).toEqual({ kind: 'refused', reason: 'nothing-to-fill' });
    expect(s.ofType('ticket-preview-result')[0]?.preview).toMatchObject({ kind: 'ok', slippage: { kind: 'nothing-to-fill' } });
  });
});
