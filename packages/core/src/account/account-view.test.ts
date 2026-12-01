/**
 * The account view (step 14): each list's rules and caps (improvedbroccoli's orders, the orders placed elsewhere with improvedbroccoli's own excluded by order ID and
 * by client order ID, the non-zero positions, today's ended orders and their labels), the PC's local midnight, a part failing alone, no account,
 * the day's cost and cap (read as the gateway reads them), a push at every completed read, the read order (Kalshi's resting list before the store's orders), the 1000 asked of the store, the coalesced
 * refresh, one read at a time with a minimum gap, a pending part not asked again, a malformed element nulling one list, many subscribers sharing
 * one loop, `stop()`, a throwing push and the fixed log lines (once per failure streak, each with its reason: timed out, refused or not a list;
 * a pending part quiet and leaving its streak as it is). Every dependency is a fake and the timers are scripted.
 * The steady clock advances 10 s at each reading unless a test freezes it (`tickStep` 0), so the gap between reads only matters where tested.
 */
import { describe, expect, it } from 'vitest';
import { ACCOUNT_ELSEWHERE_MAX, ACCOUNT_ENDED_MAX, ACCOUNT_ORDERS_MAX, ACCOUNT_POSITIONS_MAX } from '@improvedbroccoli/protocol';
import { DAILY_CAP } from '../gateway/gateway';
import type { AccountView, FundingStatus } from '@improvedbroccoli/protocol';
import type { KalshiOrder } from '../kalshi/orders';
import type { MarketPosition } from '../kalshi/types';
import type { CommittedOrder, EndedOrder } from '../ledger/types';
import {
  ACCOUNT_ENDED_READ,
  ACCOUNT_LATE_REFRESH_MS,
  ACCOUNT_MIN_GAP_MS,
  ACCOUNT_POLL_MS,
  ACCOUNT_READ_DEADLINE_MS,
  ACCOUNT_REFRESH_MS,
  createAccountView,
  type AccountViewOptions,
} from './account-view';

const NOW = new Date(2026, 10, 21, 15, 30, 0, 0).getTime();
const MIDNIGHT = new Date(2026, 10, 21, 0, 0, 0, 0).getTime();
const SECRET = 'KXSECRET-MKT-A';
const SECRET_ID = 'ord-secret-id-1';

const committed = (extra: Partial<CommittedOrder> = {}): CommittedOrder => ({
  orderKey: 'key-1',
  source: 'improvedbroccoli',
  subaccount: 0,
  ticker: SECRET,
  eventTicker: 'KXSECRET-EV',
  bookSide: 'bid',
  yesPrice: 4_500,
  count: 300,
  immediateClose: false,
  maxCost: 1,
  maxFee: 1,
  localDate: '2026-11-21',
  committedAtMs: NOW - 1000,
  state: 'accepted',
  stateAtMs: NOW - 1000,
  countedCost: 1,
  countedFee: 1,
  largestPaid: 4_500,
  largestCount: 300,
  ...extra,
});

const kalshi = (extra: Partial<KalshiOrder> = {}): KalshiOrder => ({
  orderId: 'k-1',
  clientOrderId: 'c-1',
  ticker: 'KXOTHER-1',
  bookSide: 'ask',
  status: 'resting',
  yesPrice: 6_000,
  fillCount: 100,
  remainingCount: 400,
  initialCount: 500,
  createdTimeMs: NOW - 5000,
  subaccount: 0,
  ...extra,
});

const position = (ticker: string, p: number, exposure: number | null = 1_000_000): MarketPosition => ({
  ticker,
  exchangeIndex: 0,
  position: p,
  totalTraded: null,
  marketExposure: exposure,
  realizedPnl: null,
  feesPaid: null,
  lastUpdatedTs: null,
});

const ended = (state: 'executed' | 'canceled' | 'refused', cancelAsked: boolean, extra: Partial<CommittedOrder> = {}): EndedOrder => ({
  order: committed({ state, stateAtMs: NOW - 100, ...extra }),
  cancelAsked,
});

interface Timer {
  fn: () => void;
  ms: number;
  live: boolean;
}

/** Scripted timers: nothing fires until a test says so. */
function fakeTimers() {
  const all: Timer[] = [];
  return {
    setTimer: (fn: () => void, ms: number): unknown => {
      const t: Timer = { fn, ms, live: true };
      all.push(t);
      return t;
    },
    clearTimer: (t: unknown): void => {
      (t as Timer).live = false;
    },
    /** Fires every live timer of this length that is pending now (timers they arm wait for the next call). */
    fire: (ms: number): void => {
      for (const t of all.filter((x) => x.live && x.ms === ms)) {
        t.live = false;
        t.fn();
      }
    },
    pending: (ms: number): number => all.filter((x) => x.live && x.ms === ms).length,
    /** Live timers other than the reads' deadlines. */
    liveTimers: (): number => all.filter((x) => x.live && x.ms !== ACCOUNT_READ_DEADLINE_MS).length,
  };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

interface Setup {
  o: AccountViewOptions;
  timers: ReturnType<typeof fakeTimers>;
  logs: string[];
  state: {
    account: number | undefined;
    open: CommittedOrder[] | Error;
    endedRows: EndedOrder[] | Error;
    positions: MarketPosition[] | Error;
    resting: KalshiOrder[] | Error;
    /** The ledger's day cost (every date and account the same) and its latest date. */
    dayCost: number | Error;
    latest: string | undefined | Error;
    now: number;
    /** The steady clock: it moves by `tickStep` at each reading. */
    tickAt: number;
    tickStep: number;
  };
  calls: { dayCost: { date: string; account: number }[]; open: number; ended: { sinceMs: number; limit: number }[]; positions: number[]; resting: number[]; account: number; order: string[] };
  listeners: Set<() => void>;
  changed: () => void;
}

function setup(): Setup {
  const timers = fakeTimers();
  const logs: string[] = [];
  const state: Setup['state'] = { account: 0, open: [], endedRows: [], positions: [], resting: [], dayCost: 0, latest: undefined, now: NOW, tickAt: 0, tickStep: 10_000 };
  const calls: Setup['calls'] = { dayCost: [], open: 0, ended: [], positions: [], resting: [], account: 0, order: [] };
  const listeners = new Set<() => void>();
  const answer = <T>(v: T | Error): Promise<T> => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
  const o: AccountViewOptions = {
    ledger: {
      openOrders: () => {
        calls.open += 1;
        calls.order.push('open');
        return answer(state.open);
      },
      endedOrdersSince: (sinceMs, limit) => {
        calls.ended.push({ sinceMs, limit });
        calls.order.push('ended');
        return answer(state.endedRows);
      },
      dayCost: (date, account) => {
        calls.dayCost.push({ date, account });
        return answer(state.dayCost);
      },
      latestLocalDate: () => answer(state.latest),
    },
    account: () => {
      calls.account += 1;
      return state.account;
    },
    positions: (a) => {
      calls.positions.push(a);
      calls.order.push('positions');
      return answer(state.positions);
    },
    restingOrders: (a) => {
      calls.resting.push(a);
      calls.order.push('resting');
      return answer(state.resting);
    },
    onOrdersChanged: (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    now: () => state.now,
    tick: () => (state.tickAt += state.tickStep),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: (l) => logs.push(l),
  };
  return { o, timers, logs, state, calls, listeners, changed: () => [...listeners].forEach((l) => l()) };
}

/** Subscribes, lets the first read finish and returns the views pushed. */
async function first(s: Setup): Promise<{ views: AccountView[]; stop: () => void; svc: ReturnType<typeof createAccountView> }> {
  const svc = createAccountView(s.o);
  const views: AccountView[] = [];
  const stop = svc.subscribe((v) => views.push(v));
  await flush();
  return { views, stop, svc };
}

describe('the day', () => {
  it("shows the account's day cost for the PC's local date with the gateway's daily cap, in micro-dollars", async () => {
    const s = setup();
    s.state.account = 5;
    s.state.dayCost = 3_250_000;
    const { views } = await first(s);
    expect(views[0]!.day).toEqual({ costMicro: 3_250_000, capMicro: DAILY_CAP });
    expect(DAILY_CAP).toBe(10_000_000);
    expect(s.calls.dayCost).toEqual([{ date: '2026-11-21', account: 5 }]);
  });

  it("counts against the latest date any order counted against when that is later than the PC's, as the gateway does, and not when it is earlier", async () => {
    const s = setup();
    s.state.latest = '2026-11-22';
    await first(s);
    expect(s.calls.dayCost.map((c) => c.date)).toEqual(['2026-11-22']);
    const t = setup();
    t.state.latest = '2026-11-20';
    await first(t);
    expect(t.calls.dayCost.map((c) => c.date)).toEqual(['2026-11-21']);
  });

  it("is null, with one fixed line per streak, when the cost or the date can't be read or isn't a count; the other parts are shown", async () => {
    for (const make of [
      (s: Setup) => (s.state.dayCost = new Error('SQL secret')),
      (s: Setup) => (s.state.latest = new Error('SQL secret')),
      (s: Setup) => (s.state.dayCost = -1),
      (s: Setup) => (s.state.dayCost = 1.5),
      (s: Setup) => (s.state.dayCost = Number.NaN),
      (s: Setup) => (s.state.dayCost = '5' as unknown as number),
    ]) {
      const s = setup();
      make(s);
      s.state.open = [committed()];
      const { views } = await first(s);
      expect(views[0]!.day).toBeNull();
      expect(views[0]!.orders).toHaveLength(1);
      expect(s.logs).toEqual(['account: the day cost could not be read (refused)']);
    }
  });

  it("is null without a line when the ledger isn't ready or gives no day reads", async () => {
    const s = setup();
    s.o.ready = () => ({ ledger: false, readKey: true });
    const { views } = await first(s);
    expect(views[0]!.day).toBeNull();
    expect(s.calls.dayCost).toEqual([]);
    const t = setup();
    delete t.o.ledger.dayCost;
    const again = await first(t);
    expect(again.views[0]!.day).toBeNull();
    expect(t.logs).toEqual([]);
  });

  it('is null when the day cost hangs past its deadline, said once as timed out', async () => {
    const s = setup();
    s.o.ledger.dayCost = () => new Promise<number>(() => undefined);
    const { views } = await first(s);
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(views[0]!.day).toBeNull();
    expect(s.logs.filter((l) => l.includes('day cost'))).toEqual(['account: the day cost could not be read (timed out)']);
  });
});

describe('the balance', () => {
  it("carries the core's balance read (cash, portfolio value, time) at each read, and is null when none is given, it is null or it throws", async () => {
    const s = setup();
    s.o.balance = () => ({ cashMicro: 412_370_000, portfolioMicro: 1_083_150_000, readAtMs: 5 });
    expect((await first(s)).views[0]!.balance).toEqual({ cashMicro: 412_370_000, portfolioMicro: 1_083_150_000, readAtMs: 5 });
    for (const balance of [undefined, () => null, () => { throw new Error('x'); }, () => ({ cashMicro: 1.5, portfolioMicro: 2, readAtMs: 5 })]) {
      const n = setup();
      n.o.balance = balance;
      expect((await first(n)).views[0]!.balance).toBeNull();
    }
  });

  it('holds the balance reads from the first subscribe to the last unsubscribe, and at stop lets go', async () => {
    const s = setup();
    let holds = 0;
    s.o.watchBalance = () => {
      holds++;
      return () => {
        holds--;
      };
    };
    const a = await first(s);
    const second = a.svc.subscribe(() => undefined);
    expect(holds).toBe(1);
    second();
    expect(holds).toBe(1);
    a.stop();
    expect(holds).toBe(0);
    a.svc.subscribe(() => undefined);
    expect(holds).toBe(1);
    a.svc.stop();
    expect(holds).toBe(0);
  });
});

describe('improvedbroccoli orders', () => {
  it('lists the account\'s improvedbroccoli orders that are open, in YES terms, in the store\'s order', async () => {
    const s = setup();
    s.state.open = [
      committed({ orderKey: 'a', ticker: 'M1', bookSide: 'bid', yesPrice: 4_000, count: 100, state: 'accepted' }),
      committed({ orderKey: 'b', ticker: 'M2', bookSide: 'ask', yesPrice: 7_000, count: 250, state: 'unknown' }),
      committed({ orderKey: 'c', source: 'kalshi' }),
      committed({ orderKey: 'd', subaccount: 3 }),
      committed({ orderKey: 'e', state: 'canceled' }),
      committed({ orderKey: 'f', state: 'executed' }),
      committed({ orderKey: 'g', state: 'refused' }),
    ];
    const { views } = await first(s);
    expect(views).toHaveLength(1);
    expect(views[0]!.account).toBe(0);
    expect(views[0]!.orders).toEqual([
      { orderKey: 'a', ticker: 'M1', side: 'yes', action: 'buy', price: 4_000, count: 100, state: 'accepted' },
      { orderKey: 'b', ticker: 'M2', side: 'yes', action: 'sell', price: 7_000, count: 250, state: 'unknown' },
    ]);
    expect(views[0]!.readAtMs).toBe(NOW);
  });

  it('shows only the first ACCOUNT_ORDERS_MAX', async () => {
    const s = setup();
    s.state.open = Array.from({ length: ACCOUNT_ORDERS_MAX + 5 }, (_, i) => committed({ orderKey: `k${i}` }));
    const { views } = await first(s);
    expect(views[0]!.orders).toHaveLength(ACCOUNT_ORDERS_MAX);
    expect(views[0]!.orders![0]!.orderKey).toBe('k0');
    expect(views[0]!.orders![ACCOUNT_ORDERS_MAX - 1]!.orderKey).toBe(`k${ACCOUNT_ORDERS_MAX - 1}`);
  });

  it('reads another account when the core\'s account is another', async () => {
    const s = setup();
    s.state.account = 5;
    s.state.open = [committed({ orderKey: 'x', subaccount: 5 }), committed({ orderKey: 'y', subaccount: 0 })];
    const { views } = await first(s);
    expect(views[0]!.account).toBe(5);
    expect(views[0]!.orders!.map((x) => x.orderKey)).toEqual(['x']);
    expect(s.calls.positions).toEqual([5]);
    expect(s.calls.resting).toEqual([5]);
  });
});

describe('improvedbroccoli orders at where Kalshi lists them resting', () => {
  const store = { orderKey: 'key-M', orderId: 'ko-M', ticker: 'M1', bookSide: 'ask', yesPrice: 4_500, count: 300 } as const;
  const asStored = { orderKey: 'key-M', ticker: 'M1', side: 'yes', action: 'sell', price: 4_500, count: 300, state: 'accepted' };

  it('shows the YES price and the remaining count Kalshi lists (a move, a part fill); side, action, key and state stay the store\'s', async () => {
    const s = setup();
    s.state.open = [committed(store)];
    s.state.resting = [kalshi({ orderId: 'ko-M', clientOrderId: 'zzz', ticker: 'M1', bookSide: 'bid', status: 'resting', yesPrice: 5_200, remainingCount: 120 })];
    const { views } = await first(s);
    expect(views[0]!.orders).toEqual([{ ...asStored, price: 5_200, count: 120 }]);
  });

  it('matches by a client order ID equal to the key when the order ID finds nothing (no stored ID, or one Kalshi doesn\'t list)', async () => {
    const s = setup();
    s.state.open = [committed({ ...store, orderKey: 'key-N', orderId: undefined }), committed({ ...store, orderKey: 'key-O', orderId: 'ko-unlisted' })];
    s.state.resting = [
      kalshi({ orderId: 'n1', clientOrderId: 'key-N', ticker: 'M1', yesPrice: 4_100, remainingCount: 200 }),
      kalshi({ orderId: 'o1', clientOrderId: 'key-O', ticker: 'M1', yesPrice: 4_900, remainingCount: 50 }),
    ];
    const { views } = await first(s);
    expect(views[0]!.orders!.map((x) => [x.orderKey, x.price, x.count])).toEqual([
      ['key-N', 4_100, 200],
      ['key-O', 4_900, 50],
    ]);
  });

  it('shows the stored price and count when Kalshi doesn\'t list it resting in its market, or the resting list can\'t be read', async () => {
    const s = setup();
    s.state.open = [
      committed({ ...store, orderKey: 'key-A', orderId: 'ko-A' }),
      committed({ ...store, orderKey: 'key-B', orderId: 'ko-B' }),
      committed({ ...store, orderKey: 'key-C', orderId: 'ko-C' }),
    ];
    s.state.resting = [
      kalshi({ orderId: 'ko-A', clientOrderId: 'key-A', ticker: 'OTHER', yesPrice: 5_200, remainingCount: 120 }),
      kalshi({ orderId: 'ko-B', clientOrderId: 'key-B', ticker: 'M1', status: 'executed', yesPrice: 5_200, remainingCount: 120 }),
    ];
    const { views } = await first(s);
    expect(views[0]!.orders!.map((x) => [x.orderKey, x.price, x.count])).toEqual([
      ['key-A', 4_500, 300],
      ['key-B', 4_500, 300],
      ['key-C', 4_500, 300],
    ]);
    const t = setup();
    t.state.open = [committed(store)];
    t.state.resting = new Error('kalshi down');
    expect((await first(t)).views[0]!.orders).toEqual([asStored]);
  });

  it('an entry whose price isn\'t a whole 1 to 9999 or whose count isn\'t a positive safe integer is not used; a malformed element is passed over', async () => {
    for (const bad of [
      { yesPrice: 0 },
      { yesPrice: 10_000 },
      { yesPrice: 4_500.5 },
      { yesPrice: Number.NaN },
      { yesPrice: '5200' as unknown as number },
      { remainingCount: 0 },
      { remainingCount: -100 },
      { remainingCount: 1.5 },
      { remainingCount: 2 ** 53 },
    ]) {
      const s = setup();
      s.state.open = [committed(store)];
      s.state.resting = [kalshi({ orderId: 'ko-M', ticker: 'M1', yesPrice: 5_200, remainingCount: 120, ...bad })];
      expect((await first(s)).views[0]!.orders).toEqual([asStored]);
    }
    for (const edge of [{ yesPrice: 1, remainingCount: 1 }, { yesPrice: 9_999, remainingCount: 1 }]) {
      const s = setup();
      s.state.open = [committed(store)];
      s.state.resting = [null as unknown as KalshiOrder, kalshi({ orderId: 'ko-M', ticker: 'M1', ...edge })];
      expect((await first(s)).views[0]!.orders).toEqual([{ ...asStored, price: edge.yesPrice, count: edge.remainingCount }]);
    }
  });

  it('leaves the orders placed elsewhere as they were', async () => {
    const s = setup();
    s.state.open = [committed(store)];
    s.state.resting = [
      kalshi({ orderId: 'ko-M', clientOrderId: 'key-M', ticker: 'M1', yesPrice: 5_200, remainingCount: 120 }),
      kalshi({ orderId: 'f1', clientOrderId: 'c-f1', ticker: 'FOREIGN', bookSide: 'bid', yesPrice: 3_000, remainingCount: 700 }),
    ];
    const { views } = await first(s);
    expect(views[0]!.orders).toEqual([{ ...asStored, price: 5_200, count: 120 }]);
    expect(views[0]!.elsewhere).toEqual([{ ticker: 'FOREIGN', side: 'yes', action: 'buy', price: 3_000, count: 700, state: 'resting' }]);
    expect(views[0]!.elsewhereCount).toBe(1);
  });
});

describe('orders placed elsewhere', () => {
  it('lists Kalshi\'s resting orders newest first, in YES terms, with the remaining count and no key', async () => {
    const s = setup();
    s.state.resting = [
      kalshi({ orderId: 'o1', clientOrderId: 'c1', ticker: 'OLD', createdTimeMs: NOW - 9000, bookSide: 'bid', yesPrice: 3_000, remainingCount: 700 }),
      kalshi({ orderId: 'o2', clientOrderId: 'c2', ticker: 'NEW', createdTimeMs: NOW - 1000, bookSide: 'ask', yesPrice: 8_000, remainingCount: 120 }),
      kalshi({ orderId: 'o3', clientOrderId: 'c3', ticker: 'NODATE', createdTimeMs: undefined }),
    ];
    const { views } = await first(s);
    expect(views[0]!.elsewhereCount).toBe(3);
    expect(views[0]!.elsewhere).toEqual([
      { ticker: 'NEW', side: 'yes', action: 'sell', price: 8_000, count: 120, state: 'resting' },
      { ticker: 'OLD', side: 'yes', action: 'buy', price: 3_000, count: 700, state: 'resting' },
      { ticker: 'NODATE', side: 'yes', action: 'sell', price: 6_000, count: 400, state: 'resting' },
    ]);
    expect(Object.keys(views[0]!.elsewhere![0]!)).not.toContain('orderKey');
  });

  it('leaves out improvedbroccoli\'s own orders, by order ID and by client order ID equal to an order key', async () => {
    const s = setup();
    s.state.open = [
      committed({ orderKey: 'key-A', orderId: 'ko-A' }),
      committed({ orderKey: 'key-B' }),
      // Another account's improvedbroccoli order is still improvedbroccoli's: it is not shown as foreign either.
      committed({ orderKey: 'key-C', orderId: 'ko-C', subaccount: 4 }),
      // An order that isn't improvedbroccoli's doesn't exclude anything.
      committed({ orderKey: 'key-D', orderId: 'ko-D', source: 'kalshi' }),
    ];
    s.state.resting = [
      kalshi({ orderId: 'ko-A', clientOrderId: 'zzz', ticker: 'BYID' }),
      kalshi({ orderId: 'new-id', clientOrderId: 'key-B', ticker: 'BYKEY' }),
      kalshi({ orderId: 'ko-C', clientOrderId: 'q', ticker: 'OTHERACCT' }),
      kalshi({ orderId: 'ko-D', clientOrderId: 'key-D', ticker: 'FOREIGN' }),
      kalshi({ orderId: 'free', clientOrderId: '', ticker: 'FREE' }),
    ];
    const { views } = await first(s);
    expect(views[0]!.elsewhere!.map((x) => x.ticker).sort()).toEqual(['FOREIGN', 'FREE']);
    expect(views[0]!.elsewhereCount).toBe(2);
  });

  it('an empty client order ID or a stored order with no ID excludes nothing', async () => {
    const s = setup();
    s.state.open = [committed({ orderKey: '' , orderId: undefined })];
    s.state.resting = [kalshi({ orderId: '', clientOrderId: '', ticker: 'X' })];
    const { views } = await first(s);
    expect(views[0]!.elsewhere!.map((x) => x.ticker)).toEqual(['X']);
  });

  it('leaves out the ended orders of improvedbroccoli too, by order ID and by client order ID equal to an order key (not other sources\')', async () => {
    const s = setup();
    s.state.endedRows = [
      ended('executed', false, { orderKey: 'end-A', orderId: 'ko-EA' }),
      ended('canceled', true, { orderKey: 'end-B', subaccount: 4 }),
      ended('canceled', false, { orderKey: 'end-C', orderId: 'ko-EC', source: 'kalshi' }),
    ];
    s.state.resting = [
      kalshi({ orderId: 'ko-EA', clientOrderId: 'x1', ticker: 'ENDED-BY-ID' }),
      kalshi({ orderId: 'n2', clientOrderId: 'end-B', ticker: 'ENDED-BY-KEY' }),
      kalshi({ orderId: 'ko-EC', clientOrderId: 'end-C', ticker: 'NOT-IMPROVEDBROCCOLI' }),
    ];
    const { views } = await first(s);
    expect(views[0]!.elsewhere!.map((x) => x.ticker)).toEqual(['NOT-IMPROVEDBROCCOLI']);
    expect(views[0]!.elsewhereCount).toBe(1);
  });

  it('reads Kalshi\'s resting list first and the store\'s orders after it, so an order committed in between is not shown as elsewhere', async () => {
    const s = setup();
    let release: (() => void) | undefined;
    s.o.restingOrders = (a) => {
      s.calls.resting.push(a);
      s.calls.order.push('resting');
      return new Promise<KalshiOrder[]>((resolve) => {
        release = () => resolve([kalshi({ orderId: 'ko-NEW', clientOrderId: 'key-NEW', ticker: 'JUSTPLACED' })]);
      });
    };
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    // The store hasn't been asked while Kalshi's list is out.
    expect(s.calls.order.filter((x) => x !== 'positions')).toEqual(['resting']);
    // improvedbroccoli's order is committed (and placed) before Kalshi's answer comes back: the store's later read has it.
    s.state.open = [committed({ orderKey: 'key-NEW', orderId: 'ko-NEW' })];
    release!();
    await flush();
    expect(s.calls.order.filter((x) => x !== 'positions')).toEqual(['resting', 'open', 'ended']);
    expect(views).toHaveLength(1);
    expect(views[0]!.elsewhere).toEqual([]);
    expect(views[0]!.elsewhereCount).toBe(0);
    expect(views[0]!.orders!.map((x) => x.orderKey)).toEqual(['key-NEW']);
  });

  it('drops a resting order whose subaccount is given and isn\'t the account; one with none given stays', async () => {
    const s = setup();
    s.state.resting = [
      kalshi({ orderId: 'a', clientOrderId: 'a', ticker: 'SAME', subaccount: 0 }),
      kalshi({ orderId: 'b', clientOrderId: 'b', ticker: 'OTHER', subaccount: 3 }),
      kalshi({ orderId: 'c', clientOrderId: 'c', ticker: 'NONE', subaccount: undefined }),
    ];
    const { views } = await first(s);
    expect(views[0]!.elsewhere!.map((x) => x.ticker).sort()).toEqual(['NONE', 'SAME']);
    expect(views[0]!.elsewhereCount).toBe(2);
  });

  it('shows the newest ACCOUNT_ELSEWHERE_MAX and counts them all; orders not resting are left out', async () => {
    const s = setup();
    s.state.resting = [
      ...Array.from({ length: ACCOUNT_ELSEWHERE_MAX + 7 }, (_, i) => kalshi({ orderId: `o${i}`, clientOrderId: `c${i}`, ticker: `T${i}`, createdTimeMs: 1_000 + i })),
      kalshi({ orderId: 'gone', clientOrderId: 'gone', status: 'canceled', createdTimeMs: 999_999 }),
    ];
    const { views } = await first(s);
    expect(views[0]!.elsewhereCount).toBe(ACCOUNT_ELSEWHERE_MAX + 7);
    expect(views[0]!.elsewhere).toHaveLength(ACCOUNT_ELSEWHERE_MAX);
    expect(views[0]!.elsewhere![0]!.ticker).toBe(`T${ACCOUNT_ELSEWHERE_MAX + 6}`);
    expect(views[0]!.elsewhere![ACCOUNT_ELSEWHERE_MAX - 1]!.ticker).toBe('T7');
  });

  it('is null (with its count) when the store can\'t be read: nothing can be excluded', async () => {
    const s = setup();
    s.state.open = new Error('store down');
    s.state.resting = [kalshi()];
    const { views } = await first(s);
    expect(views[0]!.elsewhere).toBeNull();
    expect(views[0]!.elsewhereCount).toBeNull();
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.positions).toEqual([]);
    expect(views[0]!.ended).toEqual([]);
  });
});

describe('positions', () => {
  it('lists the non-zero positions by ticker, with the exposure', async () => {
    const s = setup();
    s.state.positions = [position('B', -300, null), position('Z', 0), position('A', 500, 2_000_000)];
    const { views } = await first(s);
    expect(views[0]!.positions).toEqual([
      { ticker: 'A', position: 500, marketExposure: 2_000_000 },
      { ticker: 'B', position: -300, marketExposure: null },
    ]);
  });

  it('shows at most ACCOUNT_POSITIONS_MAX, the first by ticker', async () => {
    const s = setup();
    s.state.positions = Array.from({ length: ACCOUNT_POSITIONS_MAX + 3 }, (_, i) => position(`T${String(ACCOUNT_POSITIONS_MAX + 2 - i).padStart(4, '0')}`, 100));
    const { views } = await first(s);
    expect(views[0]!.positions).toHaveLength(ACCOUNT_POSITIONS_MAX);
    expect(views[0]!.positions![0]!.ticker).toBe('T0000');
    expect(views[0]!.positions![ACCOUNT_POSITIONS_MAX - 1]!.ticker).toBe(`T${String(ACCOUNT_POSITIONS_MAX - 1).padStart(4, '0')}`);
  });
});

describe('ended orders', () => {
  it('labels filled, cancelled by improvedbroccoli and cancelled; a refused order is not listed; newest first as given', async () => {
    const s = setup();
    s.state.endedRows = [
      ended('executed', false, { ticker: 'F', bookSide: 'ask', yesPrice: 5_500, count: 200, stateAtMs: NOW - 10 }),
      ended('canceled', true, { ticker: 'CK', stateAtMs: NOW - 20 }),
      ended('canceled', false, { ticker: 'CO', stateAtMs: NOW - 30 }),
      ended('refused', false, { ticker: 'R' }),
      // A cancel-asked step doesn't turn an execution into a cancel.
      ended('executed', true, { ticker: 'F2', stateAtMs: NOW - 40 }),
    ];
    const { views } = await first(s);
    expect(views[0]!.ended).toEqual([
      { ticker: 'F', side: 'yes', action: 'sell', price: 5_500, count: 200, how: 'filled', endedAtMs: NOW - 10 },
      { ticker: 'CK', side: 'yes', action: 'buy', price: 4_500, count: 300, how: 'canceled-by-improvedbroccoli', endedAtMs: NOW - 20 },
      { ticker: 'CO', side: 'yes', action: 'buy', price: 4_500, count: 300, how: 'canceled', endedAtMs: NOW - 30 },
      { ticker: 'F2', side: 'yes', action: 'buy', price: 4_500, count: 300, how: 'filled', endedAtMs: NOW - 40 },
    ]);
  });

  it('keeps only the account\'s improvedbroccoli orders', async () => {
    const s = setup();
    s.state.endedRows = [
      ended('executed', false, { ticker: 'MINE' }),
      ended('executed', false, { ticker: 'OTHERACCT', subaccount: 2 }),
      ended('executed', false, { ticker: 'FOREIGN', source: 'kalshi' }),
    ];
    const { views } = await first(s);
    expect(views[0]!.ended!.map((x) => x.ticker)).toEqual(['MINE']);
  });

  it('asks the store since the PC\'s local midnight for its maximum (1000), then filters and shows at most ACCOUNT_ENDED_MAX', async () => {
    const s = setup();
    expect(ACCOUNT_ENDED_READ).toBe(1_000);
    s.state.endedRows = Array.from({ length: ACCOUNT_ENDED_MAX + 4 }, (_, i) => ended('executed', false, { ticker: `E${i}` }));
    const { views } = await first(s);
    expect(s.calls.ended).toEqual([{ sinceMs: MIDNIGHT, limit: 1_000 }]);
    expect(views[0]!.ended).toHaveLength(ACCOUNT_ENDED_MAX);
    expect(views[0]!.ended![0]!.ticker).toBe('E0');
    expect(views[0]!.ended![ACCOUNT_ENDED_MAX - 1]!.ticker).toBe(`E${ACCOUNT_ENDED_MAX - 1}`);
  });

  it('other accounts\' and other sources\' ended orders, however many, don\'t crowd the account\'s out of the cap', async () => {
    const s = setup();
    s.state.endedRows = [
      ...Array.from({ length: ACCOUNT_ENDED_MAX + 50 }, (_, i) => ended('executed', false, { ticker: `X${i}`, subaccount: 2 })),
      ...Array.from({ length: 30 }, (_, i) => ended('executed', false, { ticker: `K${i}`, source: 'kalshi' })),
      ended('executed', false, { ticker: 'MINE-1' }),
      ended('canceled', false, { ticker: 'MINE-2' }),
    ];
    const { views } = await first(s);
    expect(views[0]!.ended!.map((x) => x.ticker)).toEqual(['MINE-1', 'MINE-2']);
  });

  it('the midnight follows now() at each read', async () => {
    const s = setup();
    const { views } = await first(s);
    expect(views).toHaveLength(1);
    // Just after midnight: the day before is out.
    s.state.now = new Date(2026, 10, 22, 0, 0, 1, 0).getTime();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.calls.ended.at(-1)!.sinceMs).toBe(new Date(2026, 10, 22, 0, 0, 0, 0).getTime());
    // Just before midnight: the same day.
    s.state.now = new Date(2026, 10, 22, 23, 59, 59, 999).getTime();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.calls.ended.at(-1)!.sinceMs).toBe(new Date(2026, 10, 22, 0, 0, 0, 0).getTime());
  });
});

describe('a part failing alone, and no account', () => {
  it('each failing part is null and the others are shown', async () => {
    const parts = ['open', 'endedRows', 'positions', 'resting'] as const;
    for (const failing of parts) {
      const s = setup();
      s.state.open = [committed({ orderKey: 'a' })];
      s.state.endedRows = [ended('executed', false)];
      s.state.positions = [position('P', 100)];
      s.state.resting = [kalshi()];
      s.state[failing] = new Error('boom');
      const { views } = await first(s);
      const v = views[0]!;
      expect(v.orders === null).toBe(failing === 'open');
      expect(v.ended === null).toBe(failing === 'endedRows');
      expect(v.positions === null).toBe(failing === 'positions');
      // Nothing can be excluded without the store's open and ended orders, so the elsewhere list fails with them too.
      expect(v.elsewhere === null).toBe(failing === 'resting' || failing === 'open' || failing === 'endedRows');
      expect(v.elsewhereCount === null).toBe(failing === 'resting' || failing === 'open' || failing === 'endedRows');
      expect(v.account).toBe(0);
    }
  });

  it('a part that never answers is null after the deadline, and the read ends', async () => {
    const s = setup();
    s.o.positions = () => new Promise<MarketPosition[]>(() => undefined);
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    expect(views).toHaveLength(0);
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(views).toHaveLength(1);
    expect(views[0]!.positions).toBeNull();
    expect(views[0]!.orders).toEqual([]);
  });

  it('a just-cancelled improvedbroccoli order that Kalshi still lists is not shown as elsewhere when the ended orders can\'t be read', async () => {
    const s = setup();
    s.state.endedRows = new Error('store down');
    s.state.resting = [kalshi({ orderId: 'just-cancelled', clientOrderId: 'key-9' })];
    const { views } = await first(s);
    expect(views[0]!.elsewhere).toBeNull();
    expect(views[0]!.elsewhereCount).toBeNull();
    expect(views[0]!.ended).toBeNull();
    expect(views[0]!.orders).toEqual([]);
  });

  it('keeps a read under 25 s: each part has a 12 s deadline, and the two stages add up to 24 s at most', async () => {
    expect(ACCOUNT_READ_DEADLINE_MS).toBe(12_000);
    expect(ACCOUNT_READ_DEADLINE_MS * 2).toBeLessThan(25_000);
    const s = setup();
    s.o.restingOrders = () => new Promise<KalshiOrder[]>(() => undefined);
    s.o.ledger.openOrders = () => new Promise<CommittedOrder[]>(() => undefined);
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    // Stage one: the resting list (and the positions, which answered) waits on its deadline alone.
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(1);
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(views).toHaveLength(0);
    // Stage two: the store's open orders wait on one more deadline, and then the view is pushed.
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(1);
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(views).toHaveLength(1);
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.elsewhere).toBeNull();
    expect(views[0]!.positions).toEqual([]);
  });

  it('a part that throws synchronously or answers a non-array is null', async () => {
    const s = setup();
    s.o.positions = () => {
      throw new Error('sync');
    };
    s.o.restingOrders = () => Promise.resolve(undefined as unknown as KalshiOrder[]);
    const { views } = await first(s);
    expect(views[0]!.positions).toBeNull();
    expect(views[0]!.elsewhere).toBeNull();
    expect(views[0]!.orders).toEqual([]);
  });

  it('with no account every list is null, nothing is read, and the account is null', async () => {
    for (const bad of [undefined, -1, 64, 1.5, Number.NaN]) {
      const s = setup();
      s.state.account = bad as number | undefined;
      const { views } = await first(s);
      expect(views[0]).toEqual({ account: null, orders: null, elsewhere: null, elsewhereCount: null, positions: null, ended: null, readAtMs: NOW, funding: null, day: null, balance: null });
      expect(s.calls.dayCost).toEqual([]);
      expect(s.calls.open + s.calls.ended.length + s.calls.positions.length + s.calls.resting.length).toBe(0);
    }
  });

  it('an account that throws counts as none; the account is asked once per read', async () => {
    const s = setup();
    s.o.account = () => {
      throw new Error('x');
    };
    const { views } = await first(s);
    expect(views[0]!.account).toBeNull();
    const t = setup();
    await first(t);
    expect(t.calls.account).toBe(1);
  });
});

describe('pushing', () => {
  it('pushes the view at every completed read, changed or not, with that read\'s readAtMs', async () => {
    const s = setup();
    const { views } = await first(s);
    expect(views).toHaveLength(1);
    s.state.now = NOW + 5_000;
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(2);
    expect(views[1]!.readAtMs).toBe(NOW + 5_000);
    expect(views[1]).toEqual({ ...views[0]!, readAtMs: NOW + 5_000 });
    s.state.positions = [position('P', 100)];
    s.state.now = NOW + 15_000;
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(3);
    expect(views[2]!.positions).toHaveLength(1);
    expect(views[2]!.readAtMs).toBe(NOW + 15_000);
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(4);
  });

  it('pushes a view that went from a list to null, and back', async () => {
    const s = setup();
    const { views } = await first(s);
    s.state.resting = new Error('x');
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(2);
    expect(views[1]!.elsewhere).toBeNull();
    s.state.resting = [];
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(3);
    expect(views[2]!.elsewhere).toEqual([]);
  });

  it('a throwing push is caught, logged, and does not stop the others or the loop', async () => {
    const s = setup();
    const svc = createAccountView(s.o);
    const good: AccountView[] = [];
    svc.subscribe(() => {
      throw new Error('push failed');
    });
    svc.subscribe((v) => good.push(v));
    await flush();
    // Two subscribers, so two reads ran (the second subscriber's request made one more).
    expect(good).toHaveLength(2);
    expect(s.logs).toContain('account: the view could not be pushed');
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(good).toHaveLength(3);
  });
});

describe('timers and the refresh', () => {
  it('reads at subscribe, then every ACCOUNT_POLL_MS (re-armed) while subscribed', async () => {
    const s = setup();
    await first(s);
    expect(s.calls.positions).toHaveLength(1);
    expect(s.timers.pending(ACCOUNT_POLL_MS)).toBe(1);
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(2);
    expect(s.timers.pending(ACCOUNT_POLL_MS)).toBe(1);
  });

  it('an order change reads again after ACCOUNT_REFRESH_MS and once more ACCOUNT_LATE_REFRESH_MS after the latest, coalesced', async () => {
    const s = setup();
    await first(s);
    expect(s.listeners.size).toBe(1);
    s.changed();
    s.changed();
    s.changed();
    expect(s.timers.pending(ACCOUNT_REFRESH_MS)).toBe(1);
    expect(s.timers.pending(ACCOUNT_LATE_REFRESH_MS)).toBe(1);
    expect(s.calls.positions).toHaveLength(1);
    s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(2);
    s.timers.fire(ACCOUNT_LATE_REFRESH_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(3);
    // A new change after the first refresh armed it again.
    s.changed();
    expect(s.timers.pending(ACCOUNT_REFRESH_MS)).toBe(1);
  });

  it('a change during the late wait starts the late wait again (one late timer)', async () => {
    const s = setup();
    await first(s);
    s.changed();
    s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    s.changed();
    expect(s.timers.pending(ACCOUNT_LATE_REFRESH_MS)).toBe(1);
  });

  it('a throwing timer service falls back to a read now and never throws', async () => {
    const s = setup();
    let throwing = false;
    const real = s.timers.setTimer;
    s.o.setTimer = (fn, ms) => {
      if (throwing && ms !== ACCOUNT_READ_DEADLINE_MS) throw new Error('no timers');
      return real(fn, ms);
    };
    await first(s);
    throwing = true;
    expect(() => s.changed()).not.toThrow();
    await flush();
    expect(s.calls.positions).toHaveLength(2);
  });

  it('never two reads at once: a request while one runs makes it run once more after', async () => {
    const s = setup();
    let release: (() => void) | undefined;
    let started = 0;
    s.o.positions = () => {
      started += 1;
      return new Promise<MarketPosition[]>((resolve) => {
        release = () => resolve([]);
      });
    };
    const svc = createAccountView(s.o);
    svc.subscribe(() => undefined);
    await flush();
    expect(started).toBe(1);
    s.timers.fire(ACCOUNT_POLL_MS);
    s.changed();
    s.timers.fire(ACCOUNT_REFRESH_MS);
    s.timers.fire(ACCOUNT_LATE_REFRESH_MS);
    svc.subscribe(() => undefined);
    await flush();
    expect(started).toBe(1);
    release!();
    await flush();
    expect(started).toBe(2);
    release!();
    await flush();
    // The many requests made one more read, not one each.
    expect(started).toBe(2);
  });
});

describe('many subscribers', () => {
  it('share one loop: one poll timer, one listener, and every read reaches all', async () => {
    const s = setup();
    const svc = createAccountView(s.o);
    const a: AccountView[] = [];
    const b: AccountView[] = [];
    svc.subscribe((v) => a.push(v));
    svc.subscribe((v) => b.push(v));
    await flush();
    // The second subscriber's fresh read ran after the first (one at a time): two reads, each pushed to both.
    expect(s.calls.positions).toHaveLength(2);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(s.timers.pending(ACCOUNT_POLL_MS)).toBe(1);
    expect(s.listeners.size).toBe(1);
    s.state.positions = [position('P', 100)];
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(3);
    expect(a).toHaveLength(3);
    expect(b).toHaveLength(3);
  });

  it('a new subscriber gets the last view at once and a fresh read, which reaches both', async () => {
    const s = setup();
    s.state.positions = [position('P', 100)];
    const svc = createAccountView(s.o);
    const a: AccountView[] = [];
    svc.subscribe((v) => a.push(v));
    await flush();
    const b: AccountView[] = [];
    svc.subscribe((v) => b.push(v));
    expect(b).toHaveLength(1);
    expect(b[0]).toEqual(a[0]);
    await flush();
    expect(s.calls.positions).toHaveLength(2);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    s.state.positions = [];
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(a).toHaveLength(3);
    expect(b).toHaveLength(3);
    expect(b[2]!.positions).toEqual([]);
  });

  it('the poll runs while at least one is subscribed and stops when none is; a later subscriber starts it again', async () => {
    const s = setup();
    const svc = createAccountView(s.o);
    const offA = svc.subscribe(() => undefined);
    const offB = svc.subscribe(() => undefined);
    await flush();
    offA();
    expect(s.timers.pending(ACCOUNT_POLL_MS)).toBe(1);
    expect(s.listeners.size).toBe(1);
    offA(); // twice is harmless
    expect(s.timers.pending(ACCOUNT_POLL_MS)).toBe(1);
    offB();
    expect(s.timers.liveTimers()).toBe(0);
    expect(s.listeners.size).toBe(0);
    const before = s.calls.positions.length;
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(before);
    const again: AccountView[] = [];
    svc.subscribe((v) => again.push(v));
    await flush();
    expect(again).toHaveLength(1);
    expect(s.timers.pending(ACCOUNT_POLL_MS)).toBe(1);
    expect(s.listeners.size).toBe(1);
  });

  it('a subscriber that leaves gets nothing more', async () => {
    const s = setup();
    const svc = createAccountView(s.o);
    const a: AccountView[] = [];
    const b: AccountView[] = [];
    const offA = svc.subscribe((v) => a.push(v));
    svc.subscribe((v) => b.push(v));
    await flush();
    offA();
    const aBefore = a.length;
    const bBefore = b.length;
    s.state.positions = [position('P', 100)];
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(a).toHaveLength(aBefore);
    expect(b).toHaveLength(bBefore + 1);
  });

  it('a read that ends after the last subscriber left pushes nothing', async () => {
    const s = setup();
    let release: (() => void) | undefined;
    s.o.positions = () => new Promise<MarketPosition[]>((resolve) => (release = () => resolve([])));
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    const off = svc.subscribe((v) => views.push(v));
    await flush();
    off();
    release!();
    await flush();
    expect(views).toHaveLength(0);
  });
});

describe('stop', () => {
  it('ends the timers and the listener, pushes nothing more, and later subscribes push nothing', async () => {
    const s = setup();
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    s.changed();
    svc.stop();
    expect(s.timers.liveTimers()).toBe(0);
    expect(s.listeners.size).toBe(0);
    s.state.positions = [position('P', 100)];
    s.timers.fire(ACCOUNT_POLL_MS);
    s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(views).toHaveLength(1);
    const late: AccountView[] = [];
    const off = svc.subscribe((v) => late.push(v));
    await flush();
    expect(late).toHaveLength(0);
    expect(s.listeners.size).toBe(0);
    expect(s.timers.liveTimers()).toBe(0);
    expect(() => off()).not.toThrow();
    expect(() => svc.stop()).not.toThrow();
  });

  it('a read in flight at stop pushes nothing', async () => {
    const s = setup();
    let release: (() => void) | undefined;
    s.o.positions = () => new Promise<MarketPosition[]>((resolve) => (release = () => resolve([])));
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    svc.stop();
    release!();
    await flush();
    expect(views).toHaveLength(0);
    expect(s.logs).toEqual([]);
  });

  it('a part hanging at stop() is not logged as timed out, and nor is one hanging at the last unsubscribe', async () => {
    for (const how of ['stop', 'off'] as const) {
      const s = setup();
      s.o.positions = () => new Promise<MarketPosition[]>(() => undefined);
      const svc = createAccountView(s.o);
      const off = svc.subscribe(() => undefined);
      await flush();
      expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(1);
      if (how === 'stop') svc.stop();
      else off();
      await flush();
      expect(s.logs).toEqual([]);
    }
  });

  it('clears the deadline timers, and a read still in flight starts no ledger part', async () => {
    const s = setup();
    let releaseResting: (() => void) | undefined;
    s.o.restingOrders = () => new Promise<KalshiOrder[]>((resolve) => (releaseResting = () => resolve([])));
    s.o.positions = () => new Promise<MarketPosition[]>(() => undefined);
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(2); // resting and positions
    svc.stop();
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(0);
    releaseResting!();
    await flush();
    expect(s.calls.open).toBe(0);
    expect(s.calls.ended).toEqual([]);
    expect(views).toHaveLength(0);
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(0);
    expect(s.logs).toEqual([]);
  });

  it('the last unsubscribe clears the deadline timers too, and the read it leaves ends without pushing', async () => {
    const s = setup();
    s.o.restingOrders = () => new Promise<KalshiOrder[]>(() => undefined);
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    const off = svc.subscribe((v) => views.push(v));
    await flush();
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(1);
    off();
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(0);
    await flush();
    expect(s.calls.open).toBe(0);
    expect(views).toHaveLength(0);
    expect(s.logs).toEqual([]);
    // The loop isn't stuck: a new subscriber gets a read now that the old one has ended (the resting list is still pending, so it is null).
    const later: AccountView[] = [];
    svc.subscribe((v) => later.push(v));
    await flush();
    expect(later).toHaveLength(1);
    expect(later[0]!.elsewhere).toBeNull();
    expect(later[0]!.orders).toEqual([]);
  });

  it('a listener registration that throws is survived', async () => {
    const s = setup();
    s.o.onOrdersChanged = () => {
      throw new Error('no feed');
    };
    const { views, stop } = await first(s);
    expect(views).toHaveLength(1);
    expect(() => stop()).not.toThrow();
  });
});

describe('the log', () => {
  it('writes fixed phrases once per failure streak, with no ticker, ID or key', async () => {
    const s = setup();
    s.state.open = [committed({ orderKey: 'key-secret', ticker: SECRET, orderId: SECRET_ID })];
    s.state.positions = new Error(`failed for ${SECRET} ${SECRET_ID}`);
    s.state.resting = new Error(`failed for ${SECRET}`);
    await first(s);
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.logs).toEqual(['account: the elsewhere could not be read (refused)', 'account: the positions could not be read (refused)']);
    for (const l of s.logs) {
      expect(l).not.toContain(SECRET);
      expect(l).not.toContain(SECRET_ID);
      expect(l).not.toContain('key-secret');
    }
    // Recovered, then failing again: logged again.
    s.state.positions = [];
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.state.positions = new Error('again');
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.logs.filter((l) => l === 'account: the positions could not be read (refused)')).toHaveLength(2);
  });

  it('a log function that throws changes nothing', async () => {
    const s = setup();
    s.o.log = () => {
      throw new Error('disk');
    };
    s.state.positions = new Error('x');
    const { views } = await first(s);
    expect(views).toHaveLength(1);
    expect(views[0]!.positions).toBeNull();
  });
});

describe('the minimum gap between reads', () => {
  it('a refresh asked within ACCOUNT_MIN_GAP_MS waits for the gap, and many requests make one read', async () => {
    const s = setup();
    s.state.tickStep = 0;
    await first(s);
    expect(s.calls.positions).toHaveLength(1);
    // The poll, two order changes and a late refresh, all at the same instant: one timer for the gap, no read yet.
    s.timers.fire(ACCOUNT_POLL_MS);
    s.changed();
    s.timers.fire(ACCOUNT_REFRESH_MS);
    s.changed();
    s.timers.fire(ACCOUNT_LATE_REFRESH_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(1);
    expect(s.timers.pending(ACCOUNT_MIN_GAP_MS)).toBe(1);
    // The gap passes: one read for all the requests.
    s.state.tickAt = ACCOUNT_MIN_GAP_MS;
    s.timers.fire(ACCOUNT_MIN_GAP_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(2);
    expect(s.timers.pending(ACCOUNT_MIN_GAP_MS)).toBe(0);
    // And the next read waits for its own gap.
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(2);
    expect(s.timers.pending(ACCOUNT_MIN_GAP_MS)).toBe(1);
  });

  it('a request made while a read runs also waits for the gap after it ends', async () => {
    const s = setup();
    s.state.tickStep = 0;
    let release: (() => void) | undefined;
    s.o.positions = () => {
      s.calls.positions.push(0);
      return new Promise<MarketPosition[]>((resolve) => {
        release = () => resolve([]);
      });
    };
    const svc = createAccountView(s.o);
    svc.subscribe(() => undefined);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    release!();
    await flush();
    expect(s.calls.positions).toHaveLength(1);
    expect(s.timers.pending(ACCOUNT_MIN_GAP_MS)).toBe(1);
    s.state.tickAt = ACCOUNT_MIN_GAP_MS;
    s.timers.fire(ACCOUNT_MIN_GAP_MS);
    await flush();
    expect(s.calls.positions).toHaveLength(2);
  });

  it('the gap timer ends with the last subscriber, and a steady clock that can\'t be read keeps no gap', async () => {
    const s = setup();
    s.state.tickStep = 0;
    const svc = createAccountView(s.o);
    const off = svc.subscribe(() => undefined);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    expect(s.timers.pending(ACCOUNT_MIN_GAP_MS)).toBe(1);
    off();
    expect(s.timers.pending(ACCOUNT_MIN_GAP_MS)).toBe(0);
    const t = setup();
    t.o.tick = () => {
      throw new Error('no clock');
    };
    await first(t);
    t.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(t.calls.positions).toHaveLength(2);
  });
});

describe('a part still pending is not asked again', () => {
  it('its list stays null while its earlier read is out, and the late answer is never used', async () => {
    const s = setup();
    let started = 0;
    let release: (() => void) | undefined;
    s.o.positions = () => {
      started += 1;
      if (started === 1) {
        return new Promise<MarketPosition[]>((resolve) => {
          release = () => resolve([position('OLD', 1)]);
        });
      }
      return Promise.resolve([position('NEW', 2)]);
    };
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(views).toHaveLength(1);
    expect(views[0]!.positions).toBeNull();
    // The deadline has passed but the promise hasn't settled: the next reads don't ask again.
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(started).toBe(1);
    expect(views).toHaveLength(3);
    expect(views[2]!.positions).toBeNull();
    expect(views[2]!.orders).toEqual([]);
    // It settles late: nothing is pushed from it, and the read after it asks again and shows only the new answer.
    release!();
    await flush();
    expect(views).toHaveLength(3);
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(started).toBe(2);
    expect(views[3]!.positions).toEqual([{ ticker: 'NEW', position: 2, marketExposure: 1_000_000 }]);
  });

  it('is kept per part: another part that is pending alone doesn\'t stop the rest', async () => {
    const s = setup();
    let restingStarted = 0;
    s.o.restingOrders = () => {
      restingStarted += 1;
      return new Promise<KalshiOrder[]>(() => undefined);
    };
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(restingStarted).toBe(1);
    expect(s.calls.positions).toHaveLength(2);
    expect(views).toHaveLength(2);
    expect(views[1]!.elsewhere).toBeNull();
    expect(views[1]!.positions).toEqual([]);
  });
});

describe('a failure line says why, in one of three fixed words', () => {
  it('timed out: the part\'s deadline passed', async () => {
    const s = setup();
    s.o.positions = () => new Promise<MarketPosition[]>(() => undefined);
    const svc = createAccountView(s.o);
    svc.subscribe(() => undefined);
    await flush();
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(s.logs).toEqual(['account: the positions could not be read (timed out)']);
  });

  it('refused: the part rejected, threw synchronously, or its shaping threw', async () => {
    const s = setup();
    s.state.open = new Error(`failed for ${SECRET}`);
    s.o.positions = () => {
      throw new Error('sync');
    };
    await first(s);
    expect(s.logs).toEqual([
      'account: the orders could not be read (refused)',
      'account: the elsewhere could not be read (refused)',
      'account: the positions could not be read (refused)',
    ]);
    // A malformed element: the part answered a list, but shaping it threw.
    const t = setup();
    t.state.positions = [null as unknown as MarketPosition];
    await first(t);
    expect(t.logs).toEqual(['account: the positions could not be read (refused)']);
  });

  it('not a list: the part answered something that isn\'t an array', async () => {
    const s = setup();
    s.o.positions = () => Promise.resolve({} as unknown as MarketPosition[]);
    s.o.ledger.endedOrdersSince = () => Promise.resolve(undefined as unknown as EndedOrder[]);
    await first(s);
    expect(s.logs).toEqual([
      'account: the elsewhere could not be read (not a list)',
      'account: the positions could not be read (not a list)',
      'account: the ended orders could not be read (not a list)',
    ]);
    for (const l of s.logs) expect(l).not.toContain(SECRET);
  });

  it('elsewhere says the reason of its first failed part: resting orders, then orders, then ended orders', async () => {
    const notList = <T>(): Promise<T[]> => Promise.resolve(undefined as unknown as T[]);
    // Resting orders timed out, orders and ended orders refused: timed out.
    const a = setup();
    a.o.restingOrders = () => new Promise<KalshiOrder[]>(() => undefined);
    a.state.open = new Error('x');
    a.state.endedRows = new Error('y');
    createAccountView(a.o).subscribe(() => undefined);
    await flush();
    a.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(a.logs).toContain('account: the elsewhere could not be read (timed out)');
    // Resting orders fine, orders refused, ended orders not a list: refused.
    const b = setup();
    b.state.open = new Error('x');
    b.o.ledger.endedOrdersSince = () => notList<EndedOrder>();
    await first(b);
    expect(b.logs).toContain('account: the elsewhere could not be read (refused)');
    expect(b.logs).toContain('account: the ended orders could not be read (not a list)');
    // Resting orders and orders fine, ended orders not a list: not a list.
    const c = setup();
    c.o.ledger.endedOrdersSince = () => notList<EndedOrder>();
    await first(c);
    expect(c.logs).toContain('account: the elsewhere could not be read (not a list)');
    // Everything read, its own shaping threw (a malformed resting order): refused.
    const d = setup();
    d.state.resting = [null as unknown as KalshiOrder];
    await first(d);
    expect(d.logs).toEqual(['account: the elsewhere could not be read (refused)']);
  });

  it('once per streak with its reason: a change of reason within the streak is not said again, and a recovery ends it', async () => {
    const s = setup();
    s.state.positions = new Error('x');
    await first(s);
    s.o.positions = () => Promise.resolve(undefined as unknown as MarketPosition[]); // now not a list: the same streak
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.logs).toEqual(['account: the positions could not be read (refused)']);
    s.o.positions = () => Promise.resolve([]);
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.o.positions = () => Promise.resolve(undefined as unknown as MarketPosition[]); // a new streak, a new reason
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.logs).toEqual(['account: the positions could not be read (refused)', 'account: the positions could not be read (not a list)']);
  });
});

describe('a pending part is quiet: null, no line, and the failure streak is left as it is', () => {
  it('is null and logs nothing while its earlier read is out; the earlier read\'s streak carries on after it settles', async () => {
    const s = setup();
    let started = 0;
    let settle: ((e: Error) => void) | undefined;
    s.o.positions = () => {
      started += 1;
      if (started === 1) {
        return new Promise<MarketPosition[]>((_resolve, reject) => {
          settle = reject;
        });
      }
      return Promise.reject(new Error('down'));
    };
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(s.logs).toEqual(['account: the positions could not be read (timed out)']);
    // The next reads find it pending: null, no line (not "refused", not a second "timed out").
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(started).toBe(1);
    expect(views).toHaveLength(3);
    expect(views[2]!.positions).toBeNull();
    expect(s.logs).toEqual(['account: the positions could not be read (timed out)']);
    // It settles; the next read asks again, fails, and that is the same streak: no new line (the pending reads didn't end it).
    settle!(new Error('late'));
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(started).toBe(2);
    expect(views[3]!.positions).toBeNull();
    expect(s.logs).toEqual(['account: the positions could not be read (timed out)']);
  });

  it('elsewhere is quiet when any of its three parts is pending, whichever it is', async () => {
    for (const hung of ['resting', 'open', 'endedRows'] as const) {
      const s = setup();
      const never = <T>(): Promise<T[]> => new Promise<T[]>(() => undefined);
      if (hung === 'resting') s.o.restingOrders = () => never<KalshiOrder>();
      if (hung === 'open') s.o.ledger.openOrders = () => never<CommittedOrder>();
      if (hung === 'endedRows') s.o.ledger.endedOrdersSince = () => never<EndedOrder>();
      const svc = createAccountView(s.o);
      const views: AccountView[] = [];
      svc.subscribe((v) => views.push(v));
      await flush();
      s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
      await flush();
      expect(s.logs).toContain('account: the elsewhere could not be read (timed out)');
      const before = [...s.logs];
      // Another part fails in a later read while the first still hangs: elsewhere's reason is unchanged, and no new elsewhere line.
      s.state.positions = new Error('down');
      s.timers.fire(ACCOUNT_POLL_MS);
      await flush();
      const latest = views.at(-1)!;
      expect(latest.elsewhere).toBeNull();
      expect(latest.elsewhereCount).toBeNull();
      expect(s.logs.filter((l) => l.startsWith('account: the elsewhere'))).toEqual(before.filter((l) => l.startsWith('account: the elsewhere')));
    }
  });

  it('a pending part\'s read is not asked again and the others are read as usual', async () => {
    const s = setup();
    s.o.positions = () => new Promise<MarketPosition[]>(() => undefined);
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views.at(-1)!.positions).toBeNull();
    expect(views.at(-1)!.orders).toEqual([]);
    expect(views.at(-1)!.elsewhere).toEqual([]);
    expect(s.logs).toEqual(['account: the positions could not be read (timed out)']);
  });
});

describe('a malformed element', () => {
  it('nulls only its own list, and the others are shown', async () => {
    const lists = ['positions', 'endedRows', 'resting'] as const;
    for (const bad of lists) {
      const s = setup();
      s.state.positions = [position('P', 100)];
      s.state.endedRows = [ended('executed', false)];
      s.state.resting = [kalshi()];
      (s.state[bad] as unknown[]).push(null);
      const { views } = await first(s);
      const v = views[0]!;
      expect(v.positions === null).toBe(bad === 'positions');
      expect(v.ended === null).toBe(bad === 'endedRows');
      // A malformed ended row can't be used to exclude improvedbroccoli's own orders: the elsewhere list fails closed with it.
      expect(v.elsewhere === null).toBe(bad !== 'positions');
      expect(v.elsewhereCount === null).toBe(bad !== 'positions');
      expect(v.orders).toEqual([]);
      expect(v.account).toBe(0);
    }
  });

  it('a stored order that is malformed nulls the orders (and the list that needs the store to exclude), not the positions or ended', async () => {
    const s = setup();
    s.state.open = [null as unknown as CommittedOrder];
    s.state.positions = [position('P', 100)];
    const { views } = await first(s);
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.elsewhere).toBeNull();
    expect(views[0]!.positions).toHaveLength(1);
    expect(views[0]!.ended).toEqual([]);
    expect(s.logs).toContain('account: the orders could not be read (refused)');
  });
});

describe('the "view could not be read" line', () => {
  it('is written once per failure streak, not at every read, and again after a recovery', async () => {
    const s = setup();
    let broken = true;
    s.o.now = () => {
      if (broken) throw new Error(`clock failed for ${SECRET}`);
      return NOW;
    };
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(0);
    expect(s.logs).toEqual(['account: the view could not be read']);
    broken = false;
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(1);
    broken = true;
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.logs).toEqual(['account: the view could not be read', 'account: the view could not be read']);
  });
});

describe('what is ready (the ledger and the read key)', () => {
  /** A setup whose readiness the test moves; `fireReady` is what the core calls when the ledger or the keys become ready. */
  function gated(initial: { ledger: boolean; readKey: boolean }) {
    const s = setup();
    const ready = { ...initial };
    const readyListeners = new Set<() => void>();
    s.o.ready = () => ({ ...ready });
    s.o.onReady = (l) => {
      readyListeners.add(l);
      return () => {
        readyListeners.delete(l);
      };
    };
    s.state.open = [committed({ orderKey: 'a', ticker: 'M1' })];
    s.state.endedRows = [ended('executed', false, { orderKey: 'e', ticker: 'M2' })];
    s.state.positions = [position('P', 100)];
    s.state.resting = [kalshi()];
    return { s, ready, readyListeners, fireReady: () => [...readyListeners].forEach((l) => l()) };
  }

  it('nothing ready: the lists are null, nothing is asked, nothing is logged, and the view is still pushed', async () => {
    const g = gated({ ledger: false, readKey: false });
    const { views } = await first(g.s);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ account: 0, orders: null, elsewhere: null, elsewhereCount: null, positions: null, ended: null });
    expect(g.s.logs).toEqual([]);
    expect(g.s.calls.order).toEqual([]);
    // Still not ready at the next poll: still no line.
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs).toEqual([]);
  });

  it('an onReady after readiness reads again by the refresh path and fills the lists', async () => {
    const g = gated({ ledger: false, readKey: false });
    const { views } = await first(g.s);
    g.ready.ledger = true;
    g.ready.readKey = true;
    g.fireReady();
    expect(g.s.calls.positions).toHaveLength(0); // not at once: the refresh timer first
    expect(g.s.timers.pending(ACCOUNT_REFRESH_MS)).toBe(1);
    g.s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(views).toHaveLength(2);
    expect(views[1]!.orders).toHaveLength(1);
    expect(views[1]!.positions).toHaveLength(1);
    expect(views[1]!.ended).toHaveLength(1);
    expect(views[1]!.elsewhere).toHaveLength(1);
    expect(g.s.logs).toEqual([]);
  });

  it('an onReady keeps the minimum gap and one read at a time (it is a request like a feed change)', async () => {
    const g = gated({ ledger: false, readKey: false });
    g.s.state.tickStep = 0; // the steady clock stands still: the first read just started "now"
    await first(g.s);
    g.ready.ledger = true;
    g.ready.readKey = true;
    g.fireReady();
    g.s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(g.s.calls.positions).toHaveLength(0);
    expect(g.s.timers.pending(ACCOUNT_MIN_GAP_MS)).toBe(1);
    g.s.state.tickStep = 10_000;
    g.s.timers.fire(ACCOUNT_MIN_GAP_MS);
    await flush();
    expect(g.s.calls.positions).toHaveLength(1);
  });

  it('a failure once ready is logged once per streak, as before', async () => {
    const g = gated({ ledger: false, readKey: false });
    await first(g.s);
    g.ready.ledger = true;
    g.ready.readKey = true;
    g.s.state.open = new Error('down');
    g.s.state.positions = new Error('down');
    g.fireReady();
    g.s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.calls.positions).toHaveLength(2); // the refresh read and the poll's: the second one ran
    expect(g.s.calls.open).toBe(2);
    expect(g.s.logs.filter((l) => l === 'account: the orders could not be read (refused)')).toHaveLength(1);
    expect(g.s.logs.filter((l) => l === 'account: the positions could not be read (refused)')).toHaveLength(1);
    expect(g.s.logs.filter((l) => l === 'account: the elsewhere could not be read (refused)')).toHaveLength(1);
    expect(g.s.logs.filter((l) => l.startsWith('account: the ended orders could not be read'))).toHaveLength(0);
  });

  it('only the ledger ready: orders and ended are read, positions are null and quiet, and elsewhere (it needs both) too', async () => {
    const g = gated({ ledger: true, readKey: false });
    const { views } = await first(g.s);
    expect(views[0]!.orders).toHaveLength(1);
    expect(views[0]!.ended).toHaveLength(1);
    expect(views[0]!.positions).toBeNull();
    expect(views[0]!.elsewhere).toBeNull();
    expect(views[0]!.elsewhereCount).toBeNull();
    expect(g.s.logs).toEqual([]);
    expect(g.s.calls.positions).toEqual([]);
    expect(g.s.calls.resting).toEqual([]);
  });

  it("only the read key ready: positions are read, the store's lists and elsewhere are null and quiet", async () => {
    const g = gated({ ledger: false, readKey: true });
    const { views } = await first(g.s);
    expect(views[0]!.positions).toHaveLength(1);
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.ended).toBeNull();
    expect(views[0]!.elsewhere).toBeNull();
    expect(g.s.logs).toEqual([]);
    expect(g.s.calls.open).toBe(0);
    expect(g.s.calls.ended).toEqual([]);
  });

  it('elsewhere failing for its own reason while only one prerequisite is ready stays quiet; once both are ready it is logged', async () => {
    const g = gated({ ledger: true, readKey: false });
    g.s.state.resting = new Error('down');
    await first(g.s);
    expect(g.s.logs).toEqual([]);
    g.ready.readKey = true;
    g.fireReady();
    g.s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(g.s.logs).toEqual(['account: the elsewhere could not be read (refused)']);
  });

  it("start-up: Kalshi's resting list times out while the ledger isn't ready (skipped, no line); once ready, its still-pending read is quiet, not a failure", async () => {
    const g = gated({ ledger: false, readKey: true });
    let started = 0;
    let settle: ((e: Error) => void) | undefined;
    g.s.o.restingOrders = () => {
      started += 1;
      if (started === 1) {
        return new Promise<KalshiOrder[]>((_resolve, reject) => {
          settle = reject;
        });
      }
      return Promise.reject(new Error('down'));
    };
    const svc = createAccountView(g.s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    g.s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(views).toHaveLength(1);
    expect(views[0]!.positions).toHaveLength(1);
    expect(views[0]!.elsewhere).toBeNull();
    expect(g.s.logs).toEqual([]);
    // The ledger becomes ready while the resting read is still pending: no "elsewhere could not be read" line, and elsewhere stays null.
    g.ready.ledger = true;
    g.fireReady();
    g.s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(started).toBe(1);
    expect(views).toHaveLength(2);
    expect(views.at(-1)!.orders).toHaveLength(1);
    expect(views.at(-1)!.elsewhere).toBeNull();
    expect(g.s.logs.filter((l) => l.startsWith('account: the elsewhere'))).toEqual([]);
    expect(g.s.logs).toEqual([]);
    // It settles; the next read asks again and fails: that is a new streak, one line.
    settle!(new Error('late'));
    await flush();
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(started).toBe(3);
    expect(g.s.logs).toEqual(['account: the elsewhere could not be read (refused)']);
  });

  it('a pending positions read is quiet after the read key went away and came back: the streak ended, and no new one starts', async () => {
    const g = gated({ ledger: true, readKey: true });
    let started = 0;
    g.s.o.positions = () => {
      started += 1;
      return new Promise<MarketPosition[]>(() => undefined);
    };
    const svc = createAccountView(g.s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    g.s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(g.s.logs).toEqual(['account: the positions could not be read (timed out)']);
    g.ready.readKey = false; // skipped for one read: the streak ends
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    g.ready.readKey = true; // ready again, the read still pending: quiet
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(started).toBe(1);
    expect(views.at(-1)!.positions).toBeNull();
    expect(g.s.logs).toEqual(['account: the positions could not be read (timed out)']);
  });

  it("the readiness is judged when each part's read is made", async () => {
    const g = gated({ ledger: true, readKey: true });
    let asked = 0;
    g.s.o.ready = () => {
      asked += 1;
      return { ledger: true, readKey: true };
    };
    await first(g.s);
    expect(asked).toBe(5); // positions, resting orders, orders, ended orders, the day's cost
  });

  it('stop() releases the onReady listener (and so does the last unsubscribe)', async () => {
    const g = gated({ ledger: true, readKey: true });
    const { svc } = await first(g.s);
    expect(g.readyListeners.size).toBe(1);
    svc.stop();
    expect(g.readyListeners.size).toBe(0);

    const h = gated({ ledger: true, readKey: true });
    const { stop } = await first(h.s);
    expect(h.readyListeners.size).toBe(1);
    stop();
    expect(h.readyListeners.size).toBe(0);
  });

  it('an onReady after stop() asks for nothing', async () => {
    const g = gated({ ledger: false, readKey: false });
    const { svc } = await first(g.s);
    const listener = [...g.readyListeners][0]!;
    svc.stop();
    g.ready.ledger = true;
    g.ready.readKey = true;
    listener();
    expect(g.s.timers.pending(ACCOUNT_REFRESH_MS)).toBe(0);
    await flush();
    expect(g.s.calls.positions).toHaveLength(0);
  });

  it('a ready() that throws counts as not ready: null lists, one fixed line once per streak, no failure streak for the parts', async () => {
    const g = gated({ ledger: true, readKey: true });
    g.s.o.ready = () => {
      throw new Error(`ready failed for ${SECRET}`);
    };
    const { views } = await first(g.s);
    expect(views[0]).toMatchObject({ orders: null, elsewhere: null, positions: null, ended: null });
    expect(g.s.logs).toEqual(['account: what is ready could not be read']);
    expect(g.s.calls.order).toEqual([]);
    // Several more reads: still the one line.
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs).toEqual(['account: what is ready could not be read']);
    // A good answer ends the streak; the first failure once ready is logged as today.
    g.s.o.ready = () => ({ ledger: true, readKey: true });
    g.s.state.open = new Error('down');
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs).toContain('account: the orders could not be read (refused)');
    expect(g.s.logs.filter((l) => l === 'account: what is ready could not be read')).toHaveLength(1);
    // Unreadable again: a second line (a new streak).
    g.s.o.ready = () => {
      throw new Error('again');
    };
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs.filter((l) => l === 'account: what is ready could not be read')).toHaveLength(2);
    for (const l of g.s.logs) expect(l).not.toContain(SECRET);
  });

  it('a malformed ready() answer is the same: not ready, one fixed line per streak', async () => {
    for (const bad of [undefined, null, 'yes', { ledger: true }, { ledger: 'true', readKey: true }, { ledger: 1, readKey: 1 }]) {
      const g = gated({ ledger: true, readKey: true });
      g.s.o.ready = (() => bad) as unknown as typeof g.s.o.ready;
      const { views } = await first(g.s);
      expect(views[0]).toMatchObject({ orders: null, elsewhere: null, positions: null, ended: null });
      g.s.timers.fire(ACCOUNT_POLL_MS);
      await flush();
      expect(g.s.logs).toEqual(['account: what is ready could not be read']);
      expect(g.s.calls.order).toEqual([]);
    }
  });

  it('a failure logged while ready, then a not-ready spell, then a failure again once ready, is logged again', async () => {
    const g = gated({ ledger: true, readKey: true });
    g.s.state.positions = new Error('down');
    await first(g.s);
    const line = 'account: the positions could not be read (refused)';
    expect(g.s.logs.filter((l) => l === line)).toHaveLength(1);
    g.s.timers.fire(ACCOUNT_POLL_MS); // still failing and ready: no second line
    await flush();
    expect(g.s.logs.filter((l) => l === line)).toHaveLength(1);
    g.ready.readKey = false; // not ready: skipped, quiet
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs.filter((l) => l === line)).toHaveLength(1);
    g.ready.readKey = true; // ready again and failing again: a new streak
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs.filter((l) => l === line)).toHaveLength(2);
  });

  it('readiness moving between the two stages of a read: a skipped read never feeds a list built from it', async () => {
    // The read key goes away after positions' read started: resting is skipped, so elsewhere is null (not a list built from nothing).
    const a = gated({ ledger: true, readKey: true });
    a.s.o.ready = () => ({ ledger: true, readKey: !a.s.calls.order.includes('positions') });
    const ra = await first(a.s);
    expect(ra.views[0]!.positions).toHaveLength(1);
    expect(ra.views[0]!.orders).toHaveLength(1);
    expect(ra.views[0]!.elsewhere).toBeNull();
    expect(ra.views[0]!.elsewhereCount).toBeNull();
    expect(a.s.calls.resting).toEqual([]);
    expect(a.s.logs).toEqual([]);

    // The ledger is not ready at Kalshi's resting read and ready at the store's: every list is read, and elsewhere is right.
    const b = gated({ ledger: true, readKey: true });
    b.s.o.ready = () => ({ ledger: b.s.calls.order.includes('resting'), readKey: true });
    const rb = await first(b.s);
    expect(rb.views[0]!.orders).toHaveLength(1);
    expect(rb.views[0]!.ended).toHaveLength(1);
    expect(rb.views[0]!.elsewhere).toHaveLength(1);
    expect(rb.views[0]!.elsewhereCount).toBe(1);
    expect(b.s.logs).toEqual([]);

    // The ledger goes away after the resting read: the store's reads are skipped, so elsewhere is null.
    const c = gated({ ledger: true, readKey: true });
    c.s.o.ready = () => ({ ledger: !c.s.calls.order.includes('resting'), readKey: true });
    const rc = await first(c.s);
    expect(rc.views[0]!.positions).toHaveLength(1);
    expect(rc.views[0]!.orders).toBeNull();
    expect(rc.views[0]!.ended).toBeNull();
    expect(rc.views[0]!.elsewhere).toBeNull();
    expect(rc.views[0]!.elsewhereCount).toBeNull();
    expect(c.s.calls.open).toBe(0);
    expect(c.s.logs).toEqual([]);
  });

  it('onReady is registered again after the last unsubscribe and a new subscribe', async () => {
    const g = gated({ ledger: true, readKey: true });
    const { svc, stop } = await first(g.s);
    expect(g.readyListeners.size).toBe(1);
    stop();
    expect(g.readyListeners.size).toBe(0);
    const views: AccountView[] = [];
    const stop2 = svc.subscribe((v) => views.push(v));
    await flush();
    expect(g.readyListeners.size).toBe(1);
    expect(views.length).toBeGreaterThan(0);
    stop2();
    expect(g.readyListeners.size).toBe(0);
  });

  it('an onReady that throws when registered changes nothing', async () => {
    const s = setup();
    s.o.onReady = () => {
      throw new Error('no');
    };
    const { views, svc } = await first(s);
    expect(views).toHaveLength(1);
    expect(() => svc.stop()).not.toThrow();
  });

  it('without ready and onReady nothing changes: every part is read and a failure is logged as before', async () => {
    const s = setup();
    s.state.open = new Error('down');
    const { views } = await first(s);
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.positions).toEqual([]);
    expect(s.logs).toEqual(['account: the orders could not be read (refused)', 'account: the elsewhere could not be read (refused)']);
  });
});

describe('the funding status', () => {
  const kept: FundingStatus = {
    state: 'kept',
    stopReason: null,
    inFlight: 0,
    stuck: false,
    orderWaiting: false,
    shards: [{ exchangeIndex: 0, availableMicro: 50_000_000, floorMicro: 10_000_000 }],
    movedTodayMicro: 0,
    dayMaxMicro: 100_000_000,
    notice: null,
  };

  it('is null when funding is not given, also with no account', async () => {
    const s = setup();
    const { views } = await first(s);
    expect(views[0]!.funding).toBeNull();
    s.state.account = undefined;
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views.at(-1)!.funding).toBeNull();
  });

  it('carries the status the core gives, read at each read', async () => {
    const s = setup();
    let status: FundingStatus = kept;
    s.o.funding = () => status;
    const { views } = await first(s);
    expect(views[0]!.funding).toEqual(kept);
    status = { ...kept, state: 'under' };
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views.at(-1)!.funding!.state).toBe('under');
  });

  it('is null when the status throws, and the rest of the view is still shown', async () => {
    const s = setup();
    s.state.open = [committed({ orderKey: 'a' })];
    s.o.funding = () => {
      throw new Error('no');
    };
    const { views } = await first(s);
    expect(views[0]!.funding).toBeNull();
    expect(views[0]!.orders).toHaveLength(1);
  });

  it('a change of the status pushes a fresh view', async () => {
    const s = setup();
    let status: FundingStatus = kept;
    const listeners = new Set<() => void>();
    s.o.funding = () => status;
    s.o.onFundingChanged = (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    };
    const { views } = await first(s);
    expect(views).toHaveLength(1);
    status = { ...kept, state: 'stopped', stopReason: 'stopping' };
    [...listeners].forEach((l) => l());
    s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(views).toHaveLength(2);
    expect(views[1]!.funding!.state).toBe('stopped');
  });

  it('stop() and the last unsubscribe release the funding listener; one that throws changes nothing', async () => {
    const listeners = new Set<() => void>();
    const make = (): Setup => {
      const s = setup();
      s.o.onFundingChanged = (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      };
      return s;
    };
    const a = await first(make());
    expect(listeners.size).toBe(1);
    a.svc.stop();
    expect(listeners.size).toBe(0);
    const b = await first(make());
    expect(listeners.size).toBe(1);
    b.stop();
    expect(listeners.size).toBe(0);
    const s = setup();
    s.o.onFundingChanged = () => {
      throw new Error('no');
    };
    const c = await first(s);
    expect(c.views).toHaveLength(1);
    expect(() => c.svc.stop()).not.toThrow();
  });
});
