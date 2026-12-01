/**
 * Never-flip after fills, step 9d-iii, KaDesk's decision 45 point 7: createFlipGuard (which markets are checked, the debounce and the queue, the catch-up
 * rule, the reads, the far-side total, the excess from orders in flight alone (nothing cancelled), the cancels, the bounded retries, the
 * reconnect check that goes on when the reconciler isn't ready, the lines, stop). Every dependency is a fake, and the timers are scripted.
 */
import { describe, expect, it, vi } from 'vitest';
import type { CancelResult } from './gateway';
import type { KalshiOrder, OrderClient, OrdersRead } from '../kalshi/orders';
import type { MarketPosition, Positions } from '../kalshi/types';
import type { CommittedOrder } from '../ledger/types';
import {
  createFlipGuard,
  FLIP_CATCH_UP_TRIES,
  FLIP_DEBOUNCE_MS,
  FLIP_PAGES,
  FLIP_READY_TRIES,
  FLIP_RECHECK_MS,
  FLIP_RETRIES,
  type FlipGuardOptions,
} from './flip-guard';

const L = {
  stuck: 'never-flip: a market could not be read or settled; it is checked again at the next fill',
  notReady: 'never-flip: the order reconciler is not ready; checking anyway',
  cancelled: (n: number) => `never-flip: ${n} of improvedbroccoli's orders cancelled after a fill, so no position can flip`,
  elsewhere: "never-flip: an order placed elsewhere keeps a position's closing orders past it; cancel it on Kalshi's site",
  giveUp: "never-flip: Kalshi's portfolio did not catch up with a fill; the market is checked again at the next fill",
};

const T1 = 'KXSECRET-MKT-A';
const T2 = 'KXSECRET-MKT-B';
const EV = 'KXSECRET-EV';
const LAST_FILL = 1_000_000;
const CAUGHT_UP_TS = LAST_FILL + 1_000;

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
};

/** Scripted timers: nothing runs until `advance`. */
function makeClock() {
  let t = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const setTimer = (fn: () => void, ms: number): unknown => {
    const id = nextId++;
    timers.set(id, { at: t + ms, fn });
    return id;
  };
  const clearTimer = (h: unknown): void => {
    timers.delete(h as number);
  };
  const advance = async (ms: number): Promise<void> => {
    await flush(); // what a call just made (the store read of a fill) settles before the time moves
    const target = t + ms;
    for (;;) {
      let pick: number | undefined;
      for (const [id, tm] of timers) if (tm.at <= target && (pick === undefined || tm.at < (timers.get(pick) as { at: number }).at)) pick = id;
      if (pick === undefined) break;
      const tm = timers.get(pick) as { at: number; fn: () => void };
      timers.delete(pick);
      t = Math.max(t, tm.at);
      tm.fn();
      await flush();
    }
    t = target;
    await flush();
  };
  return { setTimer, clearTimer, advance, now: () => t, pending: () => timers.size };
}

const mp = (ticker: string, position: number): MarketPosition => ({
  ticker,
  exchangeIndex: null,
  position,
  totalTraded: null,
  marketExposure: null,
  realizedPnl: null,
  feesPaid: null,
  lastUpdatedTs: null,
});
const okPage = (orders: KalshiOrder[] = [], cursor = '', skipped = 0): OrdersRead => ({ kind: 'ok', orders, cursor, skipped });

const co = (over: Partial<CommittedOrder> = {}): CommittedOrder => ({
  orderKey: 'secret-key-a',
  source: 'improvedbroccoli',
  subaccount: 0,
  ticker: T1,
  eventTicker: EV,
  bookSide: 'ask',
  yesPrice: 6000,
  count: 100,
  immediateClose: false,
  maxCost: 0,
  maxFee: 0,
  localDate: '2026-11-19',
  committedAtMs: 1000,
  state: 'accepted',
  stateAtMs: 1000,
  countedCost: 0,
  countedFee: 0,
  largestPaid: 4000,
  largestCount: 100,
  ...over,
});
const ko = (over: Partial<KalshiOrder> = {}): KalshiOrder => ({
  orderId: 'oid-a',
  clientOrderId: 'secret-key-a',
  ticker: T1,
  bookSide: 'ask',
  status: 'resting',
  yesPrice: 6000,
  fillCount: 0,
  remainingCount: 100,
  initialCount: 100,
  ...over,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function makeHarness() {
  const clk = makeClock();
  const state = {
    posMap: { [T1]: 200 } as Record<string, number>,
    resting: [] as KalshiOrder[],
    store: [] as CommittedOrder[],
    ts: 5_000_000,
    lastFill: LAST_FILL as number,
    stopping: false,
    ready: true,
    /** The trading account `account()` answers: a number, undefined, or 'throw' for a throw. */
    account: 0 as unknown,
    onCancel: ((): CancelResult | Promise<CancelResult> => ({ kind: 'canceled' })) as (key: string) => CancelResult | Promise<CancelResult>,
  };
  const lines: string[] = [];
  const portfolio = {
    positions: vi.fn<(e: string, subaccount: number) => Promise<Positions>>(async () => ({ markets: Object.entries(state.posMap).map(([t, p]) => mp(t, p)), events: [] })),
    userDataTimestamp: vi.fn<() => Promise<number>>(async () => state.ts),
  };
  const orders = {
    getOrders: vi.fn<OrderClient['getOrders']>(async () => okPage([...state.resting])),
    // Never to be called: the guard places nothing and cancels only through `cancel`.
    create: vi.fn(),
    cancel: vi.fn(),
    amend: vi.fn(),
  };
  const ledger = { openOrders: vi.fn<() => Promise<CommittedOrder[]>>(async () => [...state.store]) };
  const cancel = vi.fn<(k: string) => Promise<CancelResult>>(async (key) => {
    const r = await state.onCancel(key);
    if (r.kind === 'canceled') {
      state.resting = state.resting.filter((k2) => k2.clientOrderId !== key);
      state.store = state.store.map((c) => (c.orderKey === key ? { ...c, state: 'canceled' as const } : c));
    }
    return r;
  });
  const opts: FlipGuardOptions = {
    portfolio,
    account: () => {
      if (state.account === 'throw') throw new Error('account down');
      return state.account as number | undefined;
    },
    orders: orders as unknown as FlipGuardOptions['orders'],
    ledger,
    cancel,
    lastFillMs: () => {
      if (state.lastFill === -1) throw new Error('fills not heard');
      return state.lastFill;
    },
    stopping: () => state.stopping,
    ordersChecked: () => state.ready,
    log: (l) => lines.push(l),
    now: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
  };
  const guard = createFlipGuard(opts);
  /** An order of improvedbroccoli's, in the store and on Kalshi's list. */
  const addOwn = (key: string, o: { at?: number; rem?: number; side?: 'bid' | 'ask'; ticker?: string; storeCount?: number } = {}) => {
    const ticker = o.ticker ?? T1;
    state.store.push(co({ orderKey: key, ticker, bookSide: o.side ?? 'ask', committedAtMs: o.at ?? 1000, count: o.storeCount ?? 100, largestCount: o.storeCount ?? 100, orderId: `oid-${key}` }));
    state.resting.push(ko({ orderId: `oid-${key}`, clientOrderId: key, ticker, bookSide: o.side ?? 'ask', remainingCount: o.rem ?? 100 }));
  };
  /** An order placed elsewhere: on Kalshi's list only. */
  const addOther = (id: string, o: { rem?: number; side?: 'bid' | 'ask'; ticker?: string; clientOrderId?: string } = {}) => {
    state.resting.push(ko({ orderId: id, clientOrderId: o.clientOrderId ?? '', ticker: o.ticker ?? T1, bookSide: o.side ?? 'ask', remainingCount: o.rem ?? 100 }));
  };
  const fill = async (ticker = T1) => {
    guard.afterFill(ticker);
    await clk.advance(FLIP_DEBOUNCE_MS);
  };
  return { clk, state, lines, portfolio, orders, ledger, cancel, guard, opts, addOwn, addOther, fill };
}

describe('the constants', () => {
  it('are the spec values', () => {
    expect(FLIP_DEBOUNCE_MS).toBe(500);
    expect(FLIP_CATCH_UP_TRIES).toBe(30);
    expect(FLIP_RECHECK_MS).toBe(5_000);
    expect(FLIP_READY_TRIES).toBe(60);
    expect(FLIP_PAGES).toBe(5);
    expect(FLIP_RETRIES).toBe(12);
  });
});

describe('afterFill: which markets', () => {
  it('reads nothing when the store holds no open order of improvedbroccoli in the market', async () => {
    const h = makeHarness();
    await h.fill();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.orders.getOrders).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('reads the market\'s event from the order, when the store holds an open order of improvedbroccoli in it', async () => {
    const h = makeHarness();
    h.state.store.push(co({ eventTicker: 'KXOTHER-EV-FROM-ORDER' }));
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    expect(h.portfolio.positions).toHaveBeenCalledWith('KXOTHER-EV-FROM-ORDER', 0);
  });

  it.each(['accepted', 'cancel-asked', 'unknown', 'committed'] as const)('counts an order in state %s', async (state) => {
    const h = makeHarness();
    h.state.store.push(co({ state }));
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['canceled', { state: 'canceled' as const }],
    ['executed', { state: 'executed' as const }],
    ['refused', { state: 'refused' as const }],
    ['an order from elsewhere', { source: 'kalshi' as const }],
    ['another account\'s order', { subaccount: 1 }],
    ['an order in another market', { ticker: T2 }],
  ])('does not count %s', async (_n, over) => {
    const h = makeHarness();
    h.state.store.push(co(over));
    await h.fill();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
  });

  it('does nothing, and throws nothing, when the store cannot be read', async () => {
    const h = makeHarness();
    h.ledger.openOrders.mockRejectedValue(new Error('store down'));
    expect(() => h.guard.afterFill(T1)).not.toThrow();
    await h.clk.advance(FLIP_DEBOUNCE_MS);
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('takes the fill up again in FLIP_RECHECK_MS when the store could not be read, and then checks the market', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.ledger.openOrders.mockRejectedValueOnce(new Error('store down'));
    h.guard.afterFill(T1);
    await h.clk.advance(FLIP_RECHECK_MS + FLIP_DEBOUNCE_MS - 1);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    await h.clk.advance(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });
});

describe('the debounce and the queue', () => {
  it('waits FLIP_DEBOUNCE_MS before the check', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.guard.afterFill(T1);
    await h.clk.advance(FLIP_DEBOUNCE_MS - 1);
    expect(h.portfolio.userDataTimestamp).not.toHaveBeenCalled();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    await h.clk.advance(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('makes a burst of fills in one market one check', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    for (let i = 0; i < 5; i++) {
      h.guard.afterFill(T1);
      await h.clk.advance(50);
    }
    await h.clk.advance(30_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('checks one market at a time, in turn', async () => {
    const h = makeHarness();
    h.state.store.push(co({ orderKey: 'k-a', ticker: T1, eventTicker: 'EV-A' }), co({ orderKey: 'k-b', ticker: T2, eventTicker: 'EV-B' }));
    const gate = deferred<Positions>();
    h.portfolio.positions.mockImplementationOnce(() => gate.promise);
    h.guard.afterFill(T1);
    h.guard.afterFill(T2);
    await h.clk.advance(FLIP_DEBOUNCE_MS);
    expect(h.portfolio.positions.mock.calls.map((c) => c[0])).toEqual(['EV-A']);
    await h.clk.advance(10_000);
    expect(h.portfolio.positions.mock.calls.map((c) => c[0])).toEqual(['EV-A']);
    gate.resolve({ markets: [], events: [] });
    await flush();
    await h.clk.advance(0);
    expect(h.portfolio.positions.mock.calls.map((c) => c[0])).toEqual(['EV-A', 'EV-B']);
  });

  it('does not queue a market already queued twice', async () => {
    const h = makeHarness();
    h.state.store.push(co({ orderKey: 'k-a', ticker: T1, eventTicker: 'EV-A' }), co({ orderKey: 'k-b', ticker: T2, eventTicker: 'EV-B' }));
    const gate = deferred<Positions>();
    h.portfolio.positions.mockImplementationOnce(() => gate.promise);
    h.guard.afterFill(T1);
    h.guard.afterFill(T2);
    await h.clk.advance(FLIP_DEBOUNCE_MS); // A is running, B waits
    h.guard.afterFill(T2); // B again, while queued
    await h.clk.advance(FLIP_DEBOUNCE_MS);
    gate.resolve({ markets: [], events: [] });
    await flush();
    await h.clk.advance(30_000);
    expect(h.portfolio.positions.mock.calls.map((c) => c[0])).toEqual(['EV-A', 'EV-B']);
  });

  it('starts a market\'s rounds afresh at a fill: the next fill after some retries gets all FLIP_RETRIES again', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.portfolio.positions.mockRejectedValue(new Error('positions down'));
    await h.fill();
    await h.clk.advance(5 * FLIP_RECHECK_MS); // 6 rounds, each ended in a retry
    expect(h.portfolio.positions).toHaveBeenCalledTimes(6);
    await h.fill(); // a fresh check: the count begins again
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(6 + FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
  });

  it('clears a market\'s rounds when a round ends done: a later retry of the same market counts from 1', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    const gate = deferred<Positions>();
    h.portfolio.positions.mockImplementationOnce(() => gate.promise);
    h.portfolio.positions.mockImplementationOnce(async () => ({ markets: [mp(T1, 200)], events: [] }));
    h.portfolio.positions.mockRejectedValue(new Error('positions down'));
    await h.fill(); // the first check waits on its positions
    await h.fill(); // a second fill queues a fresh check behind it
    gate.resolve(undefined as unknown as Positions); // the first ends in a retry (its timer is set), the queued one then ends done
    await flush();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS * 2); // the first one's timer fires: its rounds begin at 1 after the done round
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2 + FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
  });
});

describe('recheckAll', () => {
  it('waits for the order reconciler, every second, and then checks', async () => {
    const h = makeHarness();
    h.state.ready = false;
    h.state.store.push(co());
    h.guard.recheckAll();
    await h.clk.advance(2_999);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.ledger.openOrders).not.toHaveBeenCalled();
    h.state.ready = true;
    await h.clk.advance(1_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('checks within a second when the reconciler is ready already', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.guard.recheckAll();
    await h.clk.advance(1_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('says once that the reconciler is not ready after FLIP_READY_TRIES, and checks the markets anyway', async () => {
    const h = makeHarness();
    h.state.ready = false;
    h.state.store.push(co());
    const ready = vi.fn(() => false);
    const g = createFlipGuard({ ...h.opts, ordersChecked: ready });
    g.recheckAll();
    await h.clk.advance((FLIP_READY_TRIES - 1) * 1_000 - 1);
    expect(h.lines).toEqual([]);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    await h.clk.advance(1);
    expect(h.lines).toEqual([L.notReady]);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(60_000);
    expect(ready).toHaveBeenCalledTimes(FLIP_READY_TRIES);
    expect(h.lines).toEqual([L.notReady]);
  });

  it('cancels nothing for an excess from orders in flight alone, whether or not the reconciler is ready', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100 });
    h.state.store.push(co({ orderKey: 'secret-key-fl', count: 50, largestCount: 50, committedAtMs: 9000, state: 'unknown' }));
    const g = createFlipGuard({ ...h.opts, ordersChecked: () => false });
    g.recheckAll();
    await h.clk.advance(FLIP_READY_TRIES * 1_000);
    expect(h.portfolio.positions).toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    g.stop();
  });

  it('does not say it when the reconciler is ready in time', async () => {
    const h = makeHarness();
    h.state.ready = false;
    h.state.store.push(co());
    h.guard.recheckAll();
    await h.clk.advance(10_000);
    h.state.ready = true;
    await h.clk.advance(60_000);
    expect(h.lines).toEqual([]);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('gives up quietly after FLIP_READY_TRIES when the store cannot be read either', async () => {
    const h = makeHarness();
    h.state.ready = false;
    h.ledger.openOrders.mockRejectedValue(new Error('store down'));
    h.guard.recheckAll();
    await h.clk.advance(FLIP_READY_TRIES * 1_000 + 60_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.lines).toEqual([L.notReady]);
  });

  it('resets a market\'s catch-up tries when it queues it', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL; // behind
    await h.fill();
    await h.clk.advance((FLIP_CATCH_UP_TRIES - 2) * 1_000); // 29 tries made: the next would give up
    expect(h.lines).toEqual([]);
    h.guard.recheckAll();
    await h.clk.advance(3_000);
    expect(h.lines).toEqual([]); // not given up: the count began again
    await h.clk.advance(FLIP_CATCH_UP_TRIES * 1_000);
    expect(h.lines).toEqual([L.giveUp]);
  });

  it('checks every market where improvedbroccoli has an open order, each once and in turn', async () => {
    const h = makeHarness();
    h.state.store.push(
      co({ orderKey: 'k-a1', ticker: T1, eventTicker: 'EV-A' }),
      co({ orderKey: 'k-a2', ticker: T1, eventTicker: 'EV-A', bookSide: 'bid' }),
      co({ orderKey: 'k-b', ticker: T2, eventTicker: 'EV-B', state: 'unknown' }),
      co({ orderKey: 'k-x1', ticker: 'KXNOT-1', eventTicker: 'EV-X1', source: 'kalshi' }),
      co({ orderKey: 'k-x2', ticker: 'KXNOT-2', eventTicker: 'EV-X2', subaccount: 2 }),
      co({ orderKey: 'k-x3', ticker: 'KXNOT-3', eventTicker: 'EV-X3', state: 'canceled' }),
    );
    const gate = deferred<Positions>();
    h.portfolio.positions.mockImplementationOnce(() => gate.promise);
    h.guard.recheckAll();
    await h.clk.advance(1_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    gate.resolve({ markets: [], events: [] });
    await flush();
    await h.clk.advance(30_000);
    expect(h.portfolio.positions.mock.calls.map((c) => c[0]).sort()).toEqual(['EV-A', 'EV-B']);
  });

  it('does not queue a market a pending fill already queued', async () => {
    const h = makeHarness();
    h.state.store.push(co({ orderKey: 'k-a', ticker: T1, eventTicker: 'EV-A' }), co({ orderKey: 'k-b', ticker: T2, eventTicker: 'EV-B' }));
    const gate = deferred<Positions>();
    h.portfolio.positions.mockImplementationOnce(() => gate.promise);
    h.guard.afterFill(T2);
    h.guard.recheckAll();
    await h.clk.advance(FLIP_DEBOUNCE_MS); // B (or A) is running
    gate.resolve({ markets: [], events: [] });
    await flush();
    await h.clk.advance(30_000);
    const events = h.portfolio.positions.mock.calls.map((c) => c[0]);
    expect(events.filter((e) => e === 'EV-B').length).toBeLessThanOrEqual(2);
    expect(events).toContain('EV-A');
    expect(events).toContain('EV-B');
  });

  it('does nothing, and throws nothing, when the store cannot be read', async () => {
    const h = makeHarness();
    h.ledger.openOrders.mockRejectedValue(new Error('store down'));
    expect(() => h.guard.recheckAll()).not.toThrow();
    await h.clk.advance(30_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
  });

  it('tries the store again each second when it cannot be read, and then checks the markets', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.ledger.openOrders.mockRejectedValueOnce(new Error('store down'));
    h.guard.recheckAll();
    await h.clk.advance(999);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    await h.clk.advance(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });
});

describe('a market\'s check: a press of the kill switch (stopping)', () => {
  it('skips the market while a press is under way (stopping), reading nothing and cancelling nothing', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.stopping = true;
    await h.fill();
    await h.clk.advance(30_000);
    expect(h.portfolio.userDataTimestamp).not.toHaveBeenCalled();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.orders.getOrders).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('skips every market of a recheckAll while stopping', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.stopping = true;
    h.guard.recheckAll();
    await h.clk.advance(30_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('checks the market again once the press is over (stopping is false)', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.stopping = true;
    await h.fill();
    h.state.stopping = false;
    await h.fill();
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['0', 0],
  ])('counts a stopping that answers %s as stopping: anything but a plain false is stopping', async (_n, answer) => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    const g = createFlipGuard({ ...h.opts, stopping: () => answer as unknown as boolean });
    g.afterFill(T1);
    await h.clk.advance(FLIP_DEBOUNCE_MS);
    await h.clk.advance(30_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    g.stop();
  });
});

describe('a market\'s check: caught up with the fills', () => {
  it('goes on when the timestamp is exactly the fill floor plus the 1 s margin', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL + 1_000;
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('is behind a millisecond short of it, and tries again every second until it is caught up', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL + 999;
    await h.fill();
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(1);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    await h.clk.advance(999);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(1);
    await h.clk.advance(1);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(2);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    h.state.ts = CAUGHT_UP_TS;
    await h.clk.advance(1_000);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(3);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(30_000);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(3);
  });

  it('tries again in a second when the timestamp read fails', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.portfolio.userDataTimestamp.mockRejectedValueOnce(new Error('read failed'));
    await h.fill();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    await h.clk.advance(999);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(1);
    await h.clk.advance(1);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(2);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('tries again in a second when the timestamp read throws at once', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.portfolio.userDataTimestamp.mockImplementationOnce(() => {
      throw new Error('read threw');
    });
    await h.fill();
    await h.clk.advance(1_000);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(2);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('counts a fill floor that throws as behind', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.lastFill = -1;
    await h.fill();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    h.state.lastFill = LAST_FILL;
    await h.clk.advance(1_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['-Infinity', -Infinity],
    ['Infinity', Infinity],
    ['NaN', NaN],
  ])('counts a fill floor of %s as behind: a floor that is not finite is never read as caught up', async (_n, floor) => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.lastFill = floor;
    await h.fill();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    h.state.lastFill = LAST_FILL;
    await h.clk.advance(1_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Infinity', Infinity],
    ['NaN', NaN],
  ])('counts a timestamp of %s as behind: a timestamp that is not finite is never read as caught up', async (_n, ts) => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = ts;
    await h.fill();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    h.state.ts = CAUGHT_UP_TS;
    await h.clk.advance(1_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('starts the tries afresh once it has caught up: behind again later, it counts from 1, not from where it left off', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL;
    await h.fill();
    await h.clk.advance(20 * 1_000); // 21 tries made, 9 short of the give-up
    h.state.ts = CAUGHT_UP_TS;
    h.portfolio.positions.mockRejectedValueOnce(new Error('positions down')); // caught up, then a counted retry (its own timer is not fresh)
    await h.clk.advance(1_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    h.state.ts = LAST_FILL; // behind again
    await h.clk.advance(FLIP_RECHECK_MS + 10_000); // 11 tries of this catch-up; counted on from 21 it would have given up at the 30th
    expect(h.lines).toEqual([]);
  });

  it('gives up after FLIP_CATCH_UP_TRIES tries, with its line once, and reads no positions', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL;
    await h.fill();
    await h.clk.advance(FLIP_CATCH_UP_TRIES * 1_000 + 10_000);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(FLIP_CATCH_UP_TRIES);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.lines).toEqual([L.giveUp]);
    await h.clk.advance(120_000);
    expect(h.portfolio.userDataTimestamp).toHaveBeenCalledTimes(FLIP_CATCH_UP_TRIES);
    expect(h.lines).toEqual([L.giveUp]);
  });

  it('checks the market again at the next fill after giving up', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL;
    await h.fill();
    await h.clk.advance(FLIP_CATCH_UP_TRIES * 1_000 + 10_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    h.state.ts = CAUGHT_UP_TS;
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
  });

  it('does not give up while the tries last', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL;
    await h.fill();
    await h.clk.advance((FLIP_CATCH_UP_TRIES - 5) * 1_000);
    expect(h.lines).toEqual([]);
  });
});

describe('a market\'s check: flat', () => {
  it('does nothing for a market not listed in the positions', async () => {
    const h = makeHarness();
    h.state.posMap = { [T2]: 500 }; // another market of the event has a position; this one is flat
    h.addOwn('secret-key-a', { rem: 900, side: 'ask' });
    h.addOwn('secret-key-b', { rem: 900, side: 'bid' });
    await h.fill();
    await h.clk.advance(30_000);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('does nothing for a market whose position is 0: a bid and an ask may both open', async () => {
    const h = makeHarness();
    h.state.posMap = { [T1]: 0 };
    h.addOwn('secret-key-a', { rem: 900, side: 'ask' });
    h.addOwn('secret-key-b', { rem: 900, side: 'bid' });
    await h.fill();
    await h.clk.advance(30_000);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });
});

describe('a market\'s check: the reads', () => {
  it('reads the event\'s positions and its resting orders as the gateway does', async () => {
    const h = makeHarness();
    h.addOwn('secret-key-a', { rem: 100 });
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledWith(EV, 0);
    expect(h.orders.getOrders).toHaveBeenCalledTimes(1);
    expect(h.orders.getOrders.mock.calls[0]?.[0]).toMatchObject({ eventTicker: EV, status: 'resting', subaccount: 0, limit: 1000 });
    expect(h.ledger.openOrders).toHaveBeenCalled();
  });

  it('reads the pages in turn by their cursors, and counts all of them', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100 });
    h.orders.getOrders.mockReset();
    h.orders.getOrders
      .mockResolvedValueOnce(okPage([h.state.resting[0] as KalshiOrder], 'c1'))
      .mockResolvedValueOnce(okPage([ko({ orderId: 'oid-other', clientOrderId: '', remainingCount: 100 })], ''));
    await h.fill();
    expect(h.orders.getOrders).toHaveBeenCalledTimes(2);
    expect(h.orders.getOrders.mock.calls[1]?.[0]).toMatchObject({ cursor: 'c1', eventTicker: EV, status: 'resting', subaccount: 0, limit: 1000 });
    // 100 + 100 past a position of 100: the second page counts.
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('checks again in FLIP_RECHECK_MS when the positions read fails, and cancels nothing meanwhile', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockRejectedValueOnce(new Error('positions down'));
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS - 1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('checks again in FLIP_RECHECK_MS when the store read fails on the check', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    // the first call is the fill's own look at the store; the second is the check's
    h.ledger.openOrders.mockResolvedValueOnce([...h.state.store]).mockRejectedValueOnce(new Error('store down'));
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('checks again in FLIP_RECHECK_MS when a page fails, and cancels nothing from an incomplete list', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.orders.getOrders.mockResolvedValueOnce(okPage([h.state.resting[0] as KalshiOrder], 'c1')).mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS - 1);
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(1);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('checks again in FLIP_RECHECK_MS when the read throws', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.orders.getOrders.mockRejectedValueOnce(new Error('network'));
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('checks again in FLIP_RECHECK_MS when a page skipped an order that did not parse', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.orders.getOrders.mockResolvedValueOnce(okPage([h.state.resting[0] as KalshiOrder], '', 1));
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('reads at most FLIP_PAGES pages, then checks again in FLIP_RECHECK_MS without cancelling from the part it read', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    let n = 0;
    h.orders.getOrders.mockImplementation(async () => okPage([h.state.resting[0] as KalshiOrder], `cursor-${n++}`));
    await h.fill();
    expect(h.orders.getOrders).toHaveBeenCalledTimes(FLIP_PAGES);
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.orders.getOrders.mock.calls.length).toBeGreaterThan(FLIP_PAGES);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('survives reads that answer nothing usable, cancelling nothing', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockResolvedValueOnce(undefined as unknown as Positions);
    h.orders.getOrders.mockResolvedValueOnce(undefined as unknown as OrdersRead);
    await h.fill();
    await h.clk.advance(1_000);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('takes no verdict from a market listed twice: checks again in FLIP_RECHECK_MS and cancels nothing meanwhile', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockResolvedValueOnce({ markets: [mp(T1, 100), mp(T1, 100)], events: [] });
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS - 1);
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(1);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it.each([
    ['its own position', [mp(T1, 100.5)]],
    ['another market\'s position', [mp(T1, 100), mp(T2, 0.5)]],
  ])('takes no verdict when %s is not a whole number: checks again in FLIP_RECHECK_MS and cancels nothing meanwhile', async (_n, markets) => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockResolvedValueOnce({ markets, events: [] });
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(FLIP_RECHECK_MS - 1);
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(1);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('cancels nothing when a stop comes during the check\'s store read', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    const gate = deferred<CommittedOrder[]>();
    h.ledger.openOrders.mockResolvedValueOnce([...h.state.store]).mockImplementationOnce(() => gate.promise); // the fill's look, then the check's
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    h.guard.stop();
    gate.resolve([...h.state.store]);
    await flush();
    await h.clk.advance(60_000);
    expect(h.cancel).not.toHaveBeenCalled();
  });
});

describe('a market\'s check: the far-side total', () => {
  it('counts Kalshi\'s resting far-side orders, improvedbroccoli\'s and not, at their remaining count, and fits at exactly the position\'s size', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOther('oid-other', { rem: 100 });
    await h.fill();
    await h.clk.advance(30_000);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('is over by a hundredth of a contract past the position', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOther('oid-other', { rem: 101 });
    await h.fill();
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('uses an order\'s remaining count, not its initial one', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOwn('secret-key-a', { rem: 200 });
    h.state.resting[0] = { ...(h.state.resting[0] as KalshiOrder), initialCount: 900, fillCount: 700 };
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('does not count the near side', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200; // YES: the far side is the asks
    h.addOwn('secret-key-a', { rem: 200, side: 'ask' });
    h.addOwn('secret-key-b', { rem: 900, side: 'bid' });
    h.addOther('oid-other-bid', { rem: 900, side: 'bid' });
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('does not count another market\'s orders in the event', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOwn('secret-key-a', { rem: 200 });
    h.addOwn('secret-key-b', { rem: 900, ticker: T2 });
    h.addOther('oid-other', { rem: 900, ticker: T2 });
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('takes the far side of a NO position to be the bids', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = -200;
    h.addOwn('secret-key-a', { rem: 200, side: 'bid' });
    h.addOwn('secret-key-b', { rem: 900, side: 'ask' }); // near side
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    h.addOwn('secret-key-c', { rem: 100, side: 'bid', at: 5000 });
    await h.fill();
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-c');
  });

  it('counts improvedbroccoli\'s orders in flight at their largest count, and they push the total over', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOther('oid-other', { rem: 150 }); // the listed orders alone (250) are past the position
    // Sent, and neither list shows it yet: count 100 at commit, 150 after an amendment.
    h.state.store.push(co({ orderKey: 'secret-key-fl', count: 100, largestCount: 150, committedAtMs: 9000, state: 'unknown' }));
    await h.fill();
    // 250 listed + 150 in flight = 400 > 200: the listed order of improvedbroccoli's is cancelled (300 still); the in-flight one is not listed.
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-a']);
    // 150 in flight still keeps it over after the cancel (250 > 200): checked again, and the line for others is not said.
    expect(h.lines).toEqual([L.cancelled(1)]);
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
  });

  it('counts an order in flight at its largest count, not its commit count', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOther('oid-other', { rem: 100 });
    h.state.store.push(co({ orderKey: 'secret-key-fl', count: 50, largestCount: 150, state: 'unknown' }));
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(FLIP_RECHECK_MS); // 100 + 150 = 250 > 200: it waits and is checked again (100 + 50 would have fitted)
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('fits with an order in flight at exactly the position\'s size', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOwn('secret-key-a', { rem: 100 });
    h.state.store.push(co({ orderKey: 'secret-key-fl', largestCount: 100 }));
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('does not count an order the list shows by Kalshi\'s order ID as in flight too', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.state.store.push(co({ orderKey: 'secret-key-a', orderId: 'oid-shown', largestCount: 150, count: 150 }));
    h.state.resting.push(ko({ orderId: 'oid-shown', clientOrderId: '', remainingCount: 150 }));
    await h.fill();
    await h.clk.advance(30_000);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('does not count an order the list shows by its client order ID as in flight too', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.state.store.push(co({ orderKey: 'secret-key-a', largestCount: 150, count: 150 }));
    h.state.resting.push(ko({ orderId: 'oid-shown-by-client-id', clientOrderId: 'secret-key-a', remainingCount: 150 }));
    await h.fill();
    await h.clk.advance(30_000);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('does not count in flight the near side, another market, an order from elsewhere, or another account\'s', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100 });
    h.state.store.push(
      co({ orderKey: 'k-near', bookSide: 'bid', largestCount: 900, count: 900 }),
      co({ orderKey: 'k-t2', ticker: T2, largestCount: 900, count: 900 }),
      co({ orderKey: 'kalshi:other', source: 'kalshi', largestCount: 900, count: 900 }),
      co({ orderKey: 'k-sub', subaccount: 3, largestCount: 900, count: 900 }),
    );
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('does not count an order the list shows by Kalshi\'s order ID as in flight too, and does not check the market again', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.state.store.push(co({ orderKey: 'secret-key-a', orderId: 'oid-shown', largestCount: 150, count: 150 }));
    h.state.resting.push(ko({ orderId: 'oid-shown', clientOrderId: '', remainingCount: 150 }));
    await h.fill();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1); // counted twice (300 against 200) it would wait on an order in flight and check again
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('matches the listed client order IDs to the store\'s keys without regard to case, so an order listed is not in flight too', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.state.store.push(co({ orderKey: 'secret-key-a', largestCount: 150, count: 150 }));
    h.state.resting.push(ko({ orderId: 'oid-shown-by-client-id', clientOrderId: 'SECRET-KEY-A', remainingCount: 150 }));
    await h.fill();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it.each([
    ['on the near side', { bookSide: 'bid' as const }],
    ['in another market', { ticker: T2 }],
    ['of another account\'s', { subaccount: 3 }],
  ])('does not count an order in flight %s, so the market is not checked again for it', async (_n, over) => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100 });
    h.state.store.push(co({ orderKey: 'k-not-counted', largestCount: 900, count: 900, ...over }));
    await h.fill();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1); // counted, 1000 against 100 with the listed 100 fitting: it would wait and check again
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });
});

describe('a market\'s check: over, improvedbroccoli\'s own orders cancelled', () => {
  it('does not cancel when the total fits', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 300;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOwn('secret-key-b', { rem: 100 });
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('cancels the newest of improvedbroccoli\'s far-side orders first, by the store\'s time, and stops once it fits', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    // Kalshi's list order and creation times point the other way from the store's committed times.
    h.addOwn('secret-key-old', { at: 1000, rem: 100 });
    h.addOwn('secret-key-new', { at: 3000, rem: 100 });
    h.addOwn('secret-key-mid', { at: 2000, rem: 100 });
    h.state.resting = h.state.resting.map((k, i) => ({ ...k, createdTimeMs: 9_000 - i * 1000 }));
    await h.fill(); // 300 against 100: two cancels leave 100
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-new', 'secret-key-mid']);
    expect(h.lines).toEqual([L.cancelled(2)]);
  });

  it('takes each cancelled order\'s remaining count off the total, not its stored count', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 200;
    h.addOwn('secret-key-old', { at: 1000, rem: 100, storeCount: 100 });
    h.addOwn('secret-key-new', { at: 3000, rem: 150, storeCount: 500 });
    await h.fill(); // total 250: cancelling the newest (150 left) leaves 100
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-new']);
    expect(h.lines).toEqual([L.cancelled(1)]);
  });

  it('cancels one at a time: the next only after the last answered', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { at: 1000, rem: 100 });
    h.addOwn('secret-key-b', { at: 2000, rem: 100 });
    h.addOwn('secret-key-c', { at: 3000, rem: 100 });
    const gate = deferred<CancelResult>();
    h.state.onCancel = (k) => (k === 'secret-key-c' ? gate.promise : { kind: 'canceled' });
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-c']);
    gate.resolve({ kind: 'canceled' });
    await flush();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-c', 'secret-key-b']);
  });

  it('never cancels an order placed elsewhere, and places nothing', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { at: 1000, rem: 100 });
    h.addOther('oid-other-1', { rem: 100 });
    h.addOther('oid-other-2', { rem: 100, clientOrderId: 'someone-elses-uuid' });
    // An order Kalshi lists with a client ID that is a key of an order added from elsewhere is not improvedbroccoli's.
    h.state.store.push(co({ orderKey: 'kalshi:oid-third', source: 'kalshi' }));
    h.addOther('oid-third', { rem: 100, clientOrderId: 'kalshi:oid-third' });
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-a']);
    expect(h.orders.create).not.toHaveBeenCalled();
    expect(h.orders.cancel).not.toHaveBeenCalled();
  });

  it('cancels all of improvedbroccoli\'s when that is not enough, and says so for the rest', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOther('oid-other', { rem: 200 });
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-a']);
    expect(h.lines).toHaveLength(2);
    expect(h.lines).toContain(L.cancelled(1));
    expect(h.lines).toContain(L.elsewhere);
  });

  it('does not cancel a near-side order of improvedbroccoli\'s', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-near', { side: 'bid', rem: 900, at: 9000 });
    h.addOwn('secret-key-far', { side: 'ask', rem: 300, at: 1000 });
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-far']);
  });

  it('writes the cancel line once, with the count, after cancelling', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    await h.fill();
    expect(h.lines).toEqual([L.cancelled(1)]);
  });

  it('writes no cancel line when no cancel went through', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.onCancel = () => ({ kind: 'not-confirmed' });
    await h.fill();
    expect(h.lines).not.toContain(L.cancelled(1));
    expect(h.lines).not.toContain(L.cancelled(0));
  });

  it('cancels with the store\'s own key as it is spelt, upper case included', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('Secret-Key-MIXED', { rem: 300 });
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['Secret-Key-MIXED']);
  });

  it('stops the round at a cancel not confirmed: no further order is tried until the check again', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { at: 1000, rem: 100 });
    h.addOwn('secret-key-b', { at: 2000, rem: 100 });
    h.addOwn('secret-key-c', { at: 3000, rem: 100 });
    h.state.onCancel = (k) => (k === 'secret-key-c' ? { kind: 'not-confirmed' } : { kind: 'canceled' });
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-c']);
    expect(h.lines).toEqual([]);
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-c', 'secret-key-c']);
  });
});

describe('a cancel not confirmed', () => {
  it.each([
    ['not-confirmed', () => ({ kind: 'not-confirmed' }) as CancelResult],
    ['not-sent', () => ({ kind: 'not-sent', reason: 'not-accepted' }) as CancelResult],
    [
      'a throw',
      () => {
        throw new Error('cancel threw');
      },
    ],
  ])('is checked again in FLIP_RECHECK_MS after %s', async (_n, answer) => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    let first = true;
    h.state.onCancel = () => {
      if (first) {
        first = false;
        return answer();
      }
      return { kind: 'canceled' };
    };
    await h.fill();
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(FLIP_RECHECK_MS - 1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
    expect(h.cancel).toHaveBeenCalledTimes(2);
    expect(h.lines).toContain(L.cancelled(1));
    // Settled: no more checks.
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
  });

  it('is not left cancelled in the total: the next check counts the order again', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.onCancel = () => ({ kind: 'not-confirmed' });
    await h.fill();
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-a', 'secret-key-a']);
  });
});

describe('still over with nothing of improvedbroccoli\'s left to cancel', () => {
  const setup = () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-near', { side: 'bid', rem: 100 }); // improvedbroccoli has an order in the market, on the near side
    h.addOther('oid-other', { rem: 200 });
    return h;
  };

  it('writes the line, and cancels nothing', async () => {
    const h = setup();
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([L.elsewhere]);
  });

  it('writes it once per market until the market fits again', async () => {
    const h = setup();
    await h.fill();
    await h.fill();
    await h.fill();
    expect(h.lines).toEqual([L.elsewhere]);
    // Fits again.
    h.state.resting = h.state.resting.filter((k) => k.orderId !== 'oid-other');
    await h.fill();
    expect(h.lines).toEqual([L.elsewhere]);
    // Over again: the line again.
    h.addOther('oid-other-2', { rem: 200 });
    await h.fill();
    expect(h.lines).toEqual([L.elsewhere, L.elsewhere]);
  });

  it('writes it for each market', async () => {
    const h = setup();
    h.state.posMap[T2] = 100;
    h.addOwn('secret-key-near-2', { side: 'bid', rem: 100, ticker: T2 });
    h.addOther('oid-other-t2', { rem: 200, ticker: T2 });
    await h.fill(T1);
    await h.fill(T2);
    await h.fill(T1);
    await h.fill(T2);
    expect(h.lines).toEqual([L.elsewhere, L.elsewhere]);
  });

  it('is said when a cancel of improvedbroccoli\'s order was not enough', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOther('oid-other', { rem: 200 });
    await h.fill();
    await h.fill();
    expect(h.lines.filter((l) => l === L.elsewhere)).toHaveLength(1);
  });
});

describe('an excess made only by improvedbroccoli\'s orders in flight', () => {
  /** Position 100; one listed far-side order of improvedbroccoli's (100), and one in flight (50): only the in-flight order makes it 150. */
  const setup = () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100, at: 1000 });
    h.state.store.push(co({ orderKey: 'secret-key-fl', count: 50, largestCount: 50, committedAtMs: 9000, state: 'unknown' }));
    return h;
  };

  it('cancels no resting order, says nothing, and checks the market again in FLIP_RECHECK_MS', async () => {
    const h = setup();
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
    await h.clk.advance(FLIP_RECHECK_MS - 1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('cancels the newest once the order in flight lists, and the listed orders are over', async () => {
    const h = setup();
    await h.fill();
    expect(h.cancel).not.toHaveBeenCalled();
    h.state.resting.push(ko({ orderId: 'oid-fl', clientOrderId: 'secret-key-fl', remainingCount: 50 })); // it lists
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-fl']); // 150 listed, newest first: 100 left, which fits
    expect(h.lines).toEqual([L.cancelled(1)]);
  });

  it('is settled by the order\'s own end: it is not counted again, and nothing is cancelled', async () => {
    const h = setup();
    await h.fill();
    h.state.store = h.state.store.filter((c) => c.orderKey !== 'secret-key-fl'); // the store's open orders no longer hold it
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
    expect(h.cancel).not.toHaveBeenCalled();
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
    expect(h.lines).toEqual([]);
  });

  it('cancels the resting orders as before when the listed orders alone are over, and waits for what is in flight', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOther('oid-other', { rem: 100 }); // listed: 200 against 100
    h.state.store.push(co({ orderKey: 'secret-key-fl', count: 50, largestCount: 50, state: 'unknown' }));
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-a']);
    expect(h.lines).toEqual([L.cancelled(1)]); // 150 left past 100, with an order in flight: not "placed elsewhere" yet
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2);
  });

  it('does not say "placed elsewhere" while an order of improvedbroccoli\'s is in flight, and says it once that order is gone', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOther('oid-other', { rem: 200 });
    h.state.store.push(co({ orderKey: 'secret-key-fl', count: 50, largestCount: 50, state: 'unknown' }));
    await h.fill();
    expect(h.lines).toEqual([]);
    expect(h.cancel).not.toHaveBeenCalled();
    h.state.store = []; // the order in flight is settled: the store's open orders no longer hold it
    await h.clk.advance(FLIP_RECHECK_MS);
    expect(h.lines).toEqual([L.elsewhere]);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('is bounded: after FLIP_RETRIES rounds it says its line once and drops the market', async () => {
    const h = setup();
    await h.fill();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS * 3);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
    expect(h.cancel).not.toHaveBeenCalled();
  });
});

describe('bounded retries', () => {
  it('stops a market whose positions never read after FLIP_RETRIES rounds: one line, nothing cancelled', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockRejectedValue(new Error('positions down'));
    await h.fill();
    await h.clk.advance((FLIP_RETRIES - 1) * FLIP_RECHECK_MS - 1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(FLIP_RETRIES - 1);
    expect(h.lines).toEqual([]);
    await h.clk.advance(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS * 3);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('checks the market again, from a fresh count, at the next fill after it was dropped', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockRejectedValue(new Error('positions down'));
    await h.fill();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(FLIP_RETRIES);
    await h.fill();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(2 * FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck, L.stuck]);
  });

  it('checks the market again, from a fresh count, at the next reconnect after it was dropped', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockRejectedValueOnce(new Error('down'));
    h.portfolio.positions.mockRejectedValue(new Error('down'));
    await h.fill();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS);
    expect(h.lines).toEqual([L.stuck]);
    h.portfolio.positions.mockReset();
    h.portfolio.positions.mockResolvedValue({ markets: [mp(T1, 100)], events: [] });
    h.guard.recheckAll();
    await h.clk.advance(2_000);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
  });

  it('stops a market whose cancel is never confirmed after FLIP_RETRIES rounds', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.onCancel = () => ({ kind: 'not-confirmed' });
    await h.fill();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS * 3);
    expect(h.cancel).toHaveBeenCalledTimes(FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
  });

  it('stops a market whose resting orders never read whole after FLIP_RETRIES rounds', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.orders.getOrders.mockResolvedValue({ kind: 'failed', code: 'unreadable' });
    await h.fill();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS * 3);
    expect(h.orders.getOrders).toHaveBeenCalledTimes(FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
  });

  it('counts a check that throws as a retry, and stops after FLIP_RETRIES', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    // The fill's own look at the store is fine; the checks' reads find a broken entry, which throws in the check.
    h.ledger.openOrders.mockResolvedValueOnce([...h.state.store]);
    h.ledger.openOrders.mockResolvedValue([null as unknown as CommittedOrder]);
    await h.fill();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS * 3);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(FLIP_RETRIES);
    expect(h.lines).toEqual([L.stuck]);
  });

  it('does not count the catch-up\'s own tries, which have their own bound', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.ts = LAST_FILL; // behind for 20 tries
    await h.fill();
    await h.clk.advance(20 * 1_000);
    h.state.ts = CAUGHT_UP_TS;
    await h.clk.advance(2_000);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
    expect(h.lines).toEqual([L.cancelled(1)]);
  });

  it('is not stopped by a market that settles in time', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
    await h.fill();
    await h.clk.advance(3 * FLIP_RECHECK_MS);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
    expect(h.lines).toEqual([L.cancelled(1)]);
  });

  it('stops counting at stop', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockRejectedValue(new Error('down'));
    await h.fill();
    await h.clk.advance(2 * FLIP_RECHECK_MS);
    h.guard.stop();
    await h.clk.advance(FLIP_RETRIES * FLIP_RECHECK_MS * 3);
    expect(h.portfolio.positions.mock.calls.length).toBeLessThan(FLIP_RETRIES);
    expect(h.lines).toEqual([]);
  });
});

describe('the cancel key and the pages', () => {
  it('cancels with the store\'s own key for an order matched by client order ID, not Kalshi\'s spelling', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.state.resting[0] = { ...(h.state.resting[0] as KalshiOrder), clientOrderId: 'SECRET-KEY-A' };
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-a']);
  });

  it('counts an order a later page repeats once', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 150;
    h.addOwn('secret-key-a', { rem: 100 });
    h.addOther('oid-other', { rem: 50 });
    h.orders.getOrders.mockReset();
    h.orders.getOrders
      .mockResolvedValueOnce(okPage([...h.state.resting], 'c1'))
      .mockResolvedValueOnce(okPage([h.state.resting[1] as KalshiOrder], ''));
    await h.fill();
    expect(h.orders.getOrders).toHaveBeenCalledTimes(2);
    expect(h.cancel).not.toHaveBeenCalled(); // 100 + 50 = 150 fits; counted twice it would be 200
    expect(h.lines).toEqual([]);
  });
});

describe('nothing rejects unhandled', () => {
  const watch = () => {
    const seen: unknown[] = [];
    const on = (e: unknown): void => {
      seen.push(e);
    };
    process.on('unhandledRejection', on);
    return { seen, done: () => process.off('unhandledRejection', on) };
  };

  it('a store that answers a broken entry does not reject out of a fill\'s take-up, and the next fill works', async () => {
    const h = makeHarness();
    const w = watch();
    try {
      h.ledger.openOrders.mockResolvedValueOnce([null as unknown as CommittedOrder]);
      h.guard.afterFill(T1);
      await h.clk.advance(FLIP_DEBOUNCE_MS + 1_000);
      await flush();
      expect(w.seen).toEqual([]);
      h.state.store.push(co());
      await h.fill();
      expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    } finally {
      w.done();
    }
  });

  it('a store that answers a broken entry does not reject out of a reconnect check, and the next one works', async () => {
    const h = makeHarness();
    const w = watch();
    try {
      h.ledger.openOrders.mockResolvedValueOnce([null as unknown as CommittedOrder]);
      h.guard.recheckAll();
      await h.clk.advance(2_000);
      await flush();
      expect(w.seen).toEqual([]);
      expect(h.portfolio.positions).not.toHaveBeenCalled();
      h.state.store.push(co());
      h.guard.recheckAll();
      await h.clk.advance(2_000);
      expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    } finally {
      w.done();
    }
  });
});

describe('the lines', () => {
  it('hold fixed phrases and counts only, never a ticker, a key or an ID', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 100, at: 1000 });
    h.addOwn('secret-key-b', { rem: 100, at: 2000 });
    h.addOther('oid-secret-other', { rem: 300 });
    await h.fill(); // cancels both of improvedbroccoli's, still over: both lines
    h.state.ts = LAST_FILL;
    h.addOwn('secret-key-c', { rem: 100, side: 'bid' });
    await h.fill();
    await h.clk.advance(FLIP_CATCH_UP_TRIES * 1_000 + 5_000); // the give-up line
    expect(h.lines).toEqual(expect.arrayContaining([L.cancelled(2), L.elsewhere, L.giveUp]));
    for (const l of h.lines) {
      expect(l).toMatch(/^never-flip: /);
      expect(l).not.toMatch(/secret|KXSECRET|oid-/i);
    }
  });
});

describe('the trading account (step 12b)', () => {
  const NO_ACCOUNT = 'never-flip: there is no trading account; nothing is checked until there is one';

  it.each([
    ['undefined', undefined],
    ['a throw', 'throw'],
    ['64', 64],
    ['-1', -1],
    ['1.5', 1.5],
    ['a string', '5'],
    ['NaN', Number.NaN],
  ])('checks nothing and says so once when the account is %s', async (_n, account) => {
    const h = makeHarness();
    h.state.account = account;
    h.state.store.push(co({ subaccount: 0 }), co({ orderKey: 'k-5', subaccount: 5 }), co({ orderKey: 'k-63', subaccount: 63 }));
    await h.fill();
    h.guard.recheckAll();
    await h.clk.advance(60_000);
    await h.fill();
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.portfolio.userDataTimestamp).not.toHaveBeenCalled();
    expect(h.orders.getOrders).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([NO_ACCOUNT]);
  });

  it('asks the account at the check itself: one that goes missing after the fill was taken up checks nothing', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.guard.afterFill(T1);
    await h.clk.advance(FLIP_DEBOUNCE_MS - 1); // taken up with account 0
    h.state.account = undefined;
    await h.clk.advance(1);
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.orders.getOrders).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([NO_ACCOUNT]);
  });

  it('says its line again only after an account was read in between', async () => {
    const h = makeHarness();
    h.state.account = undefined;
    h.state.store.push(co());
    await h.fill();
    await h.fill();
    expect(h.lines).toEqual([NO_ACCOUNT]);
    h.state.account = 0;
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    h.state.account = 'throw';
    await h.fill();
    expect(h.lines).toEqual([NO_ACCOUNT, NO_ACCOUNT]);
  });

  it('uses account 5 in every read and in the store filters, and never touches an order of account 0', async () => {
    const h = makeHarness();
    h.state.account = 5;
    h.state.posMap[T1] = 100;
    h.state.store.push(
      co({ orderKey: 'k-zero', subaccount: 0, orderId: 'oid-zero', count: 300, largestCount: 300 }),
      co({ orderKey: 'k-five', subaccount: 5, orderId: 'oid-five', count: 100, largestCount: 100 }),
      co({ orderKey: 'k-zero-flight', subaccount: 0, count: 900, largestCount: 900 }), // in flight in another account: not counted
    );
    h.state.resting.push(
      ko({ orderId: 'oid-zero', clientOrderId: 'k-zero', remainingCount: 300 }),
      ko({ orderId: 'oid-five', clientOrderId: 'k-five', remainingCount: 100 }),
    );
    await h.fill();
    expect(h.portfolio.positions).toHaveBeenCalledWith(EV, 5);
    expect(h.portfolio.positions.mock.calls.every((c) => c[1] === 5)).toBe(true);
    expect(h.orders.getOrders).toHaveBeenCalled();
    expect(h.orders.getOrders.mock.calls.every((c) => c[0].subaccount === 5)).toBe(true);
    // 400 listed against a position of 100: the one order of account 5 is cancelled; the order of account 0 is a stranger's here.
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['k-five']);
    expect(h.lines).toEqual([L.cancelled(1), L.elsewhere]);
  });

  it('does not check a market where only an order of account 0 is open when the account is 5', async () => {
    const h = makeHarness();
    h.state.account = 5;
    h.state.store.push(co({ orderKey: 'k-zero', subaccount: 0 }));
    await h.fill();
    h.guard.recheckAll();
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it('rechecks, after a start or reconnect, only the markets of the trading account', async () => {
    const h = makeHarness();
    h.state.account = 5;
    h.state.store.push(
      co({ orderKey: 'k-zero', subaccount: 0, ticker: T1, eventTicker: 'EV-ZERO' }),
      co({ orderKey: 'k-five', subaccount: 5, ticker: T2, eventTicker: 'EV-FIVE' }),
    );
    h.guard.recheckAll();
    await h.clk.advance(1_000);
    expect(h.portfolio.positions.mock.calls).toEqual([['EV-FIVE', 5]]);
  });
});

describe('nothing throws out', () => {
  it('afterFill and recheckAll never throw, even when the log does', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    const g = createFlipGuard({
      ...h.opts,
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(() => g.afterFill(T1)).not.toThrow();
    expect(() => g.recheckAll()).not.toThrow();
    await h.clk.advance(FLIP_DEBOUNCE_MS + 5_000);
    expect(h.cancel).toHaveBeenCalledWith('secret-key-a');
    g.stop();
  });

  it('survives a throwing stopping, fill floor and reconciler', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    const boom = () => {
      throw new Error('boom');
    };
    const g = createFlipGuard({ ...h.opts, stopping: boom, ordersChecked: boom, lastFillMs: boom });
    expect(() => g.afterFill(T1)).not.toThrow();
    expect(() => g.recheckAll()).not.toThrow();
    await h.clk.advance(120_000);
    expect(h.cancel).not.toHaveBeenCalled();
    g.stop();
  });

  it('does not cancel when stopping throws (the sweep may have the orders)', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    const g = createFlipGuard({
      ...h.opts,
      stopping: () => {
        throw new Error('stopping unreadable');
      },
    });
    g.afterFill(T1);
    await h.clk.advance(60_000);
    expect(h.cancel).not.toHaveBeenCalled();
    g.stop();
  });

  it('does not take a log that throws for a failed check: the market is not checked again after its cancel', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    const g = createFlipGuard({
      ...h.opts,
      log: () => {
        throw new Error('log failed');
      },
    });
    g.afterFill(T1);
    await h.clk.advance(FLIP_DEBOUNCE_MS);
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    await h.clk.advance(3 * FLIP_RECHECK_MS);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    g.stop();
  });

  it('survives an afterFill with a ticker that is not a string', async () => {
    const h = makeHarness();
    expect(() => h.guard.afterFill(undefined as unknown as string)).not.toThrow();
    await h.clk.advance(30_000);
    expect(h.cancel).not.toHaveBeenCalled();
  });
});

describe('stop', () => {
  it('ends a pending debounce: nothing is read', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.guard.afterFill(T1);
    h.guard.stop();
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
    expect(h.portfolio.userDataTimestamp).not.toHaveBeenCalled();
  });

  it('ends a pending retry', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    h.portfolio.positions.mockRejectedValueOnce(new Error('down'));
    await h.fill();
    h.guard.stop();
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).toHaveBeenCalledTimes(1);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('ends a catch-up in progress', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.state.ts = LAST_FILL;
    await h.fill();
    h.guard.stop();
    const seen = h.portfolio.userDataTimestamp.mock.calls.length;
    await h.clk.advance(60_000);
    expect(h.portfolio.userDataTimestamp.mock.calls.length).toBe(seen);
    expect(h.lines).toEqual([]);
  });

  it('ends a wait for the reconciler', async () => {
    const h = makeHarness();
    h.state.ready = false;
    h.state.store.push(co());
    h.guard.recheckAll();
    await h.clk.advance(2_000);
    h.guard.stop();
    h.state.ready = true;
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
  });

  it('stops queued markets from being checked', async () => {
    const h = makeHarness();
    h.state.store.push(co({ orderKey: 'k-a', ticker: T1, eventTicker: 'EV-A' }), co({ orderKey: 'k-b', ticker: T2, eventTicker: 'EV-B' }));
    const gate = deferred<Positions>();
    h.portfolio.positions.mockImplementationOnce(() => gate.promise);
    h.guard.afterFill(T1);
    h.guard.afterFill(T2);
    await h.clk.advance(FLIP_DEBOUNCE_MS);
    h.guard.stop();
    gate.resolve({ markets: [], events: [] });
    await flush();
    await h.clk.advance(60_000);
    expect(h.portfolio.positions.mock.calls.map((c) => c[0])).toEqual(['EV-A']);
  });

  it('cancels nothing when a check was in the middle of its reads', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { rem: 300 });
    const gate = deferred<Positions>();
    h.portfolio.positions.mockImplementationOnce(() => gate.promise);
    await h.fill();
    h.guard.stop();
    gate.resolve({ markets: [mp(T1, 100)], events: [] });
    await flush();
    await h.clk.advance(60_000);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('tries no further cancel when the stop comes during one', async () => {
    const h = makeHarness();
    h.state.posMap[T1] = 100;
    h.addOwn('secret-key-a', { at: 1000, rem: 100 });
    h.addOwn('secret-key-b', { at: 2000, rem: 100 });
    h.addOwn('secret-key-c', { at: 3000, rem: 100 });
    const gate = deferred<CancelResult>();
    h.state.onCancel = (k) => (k === 'secret-key-c' ? gate.promise : { kind: 'canceled' });
    await h.fill();
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-c']);
    h.guard.stop();
    gate.resolve({ kind: 'canceled' });
    await flush();
    await h.clk.advance(60_000);
    expect(h.cancel.mock.calls.map((c) => c[0])).toEqual(['secret-key-c']);
    expect(h.lines).toEqual([]);
  });

  it('ignores fills and rechecks after it', async () => {
    const h = makeHarness();
    h.state.store.push(co());
    h.guard.stop();
    expect(() => h.guard.afterFill(T1)).not.toThrow();
    expect(() => h.guard.recheckAll()).not.toThrow();
    expect(() => h.guard.stop()).not.toThrow();
    await h.clk.advance(60_000);
    expect(h.portfolio.positions).not.toHaveBeenCalled();
  });
});
