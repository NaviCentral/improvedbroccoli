/**
 * The account view (step 14): each list's rules and caps (the account's resting orders as Kalshi lists them, newest first with Kalshi's order ID,
 * the subaccount filter, the non-zero positions), a part failing alone, no account, a push at every completed read, the coalesced refresh, one
 * read at a time with a minimum gap, a pending part not asked again, a malformed element nulling one list, many subscribers sharing one loop,
 * `stop()`, a throwing push, what is ready (the read key) and the fixed log lines (once per failure streak, each with its reason: timed out,
 * refused or not a list; a pending part quiet and leaving its streak as it is). Every dependency is a fake and the timers are scripted.
 * The steady clock advances 10 s at each reading unless a test freezes it (`tickStep` 0), so the gap between reads only matters where tested.
 */
import { describe, expect, it } from 'vitest';
import { ACCOUNT_ORDERS_MAX, ACCOUNT_POSITIONS_MAX } from '@improvedbroccoli/protocol';
import type { AccountView } from '@improvedbroccoli/protocol';
import type { PerpPosition, PerpRestingOrder, PerpSubaccountBalance } from '../kalshi/margin-account';
import type { KalshiOrder } from '../kalshi/orders';
import type { MarketPosition } from '../kalshi/types';
import {
  ACCOUNT_LATE_REFRESH_MS,
  ACCOUNT_MIN_GAP_MS,
  ACCOUNT_POLL_MS,
  ACCOUNT_READ_DEADLINE_MS,
  ACCOUNT_REFRESH_MS,
  createAccountView,
  type AccountViewOptions,
} from './account-view';

const NOW = new Date(2026, 10, 21, 15, 30, 0, 0).getTime();
const SECRET = 'KXSECRET-MKT-A';
const SECRET_ID = 'ord-secret-id-1';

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
    positions: MarketPosition[] | Error;
    resting: KalshiOrder[] | Error;
    now: number;
    /** The steady clock: it moves by `tickStep` at each reading. */
    tickAt: number;
    tickStep: number;
  };
  calls: { positions: number[]; resting: number[]; account: number; order: string[] };
  listeners: Set<() => void>;
  changed: () => void;
}

function setup(): Setup {
  const timers = fakeTimers();
  const logs: string[] = [];
  const state: Setup['state'] = { account: 0, positions: [], resting: [], now: NOW, tickAt: 0, tickStep: 10_000 };
  const calls: Setup['calls'] = { positions: [], resting: [], account: 0, order: [] };
  const listeners = new Set<() => void>();
  const answer = <T>(v: T | Error): Promise<T> => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
  const o: AccountViewOptions = {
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

describe('the orders', () => {
  it("lists Kalshi's resting orders of the account newest first, in YES terms, with Kalshi's order ID and the remaining count", async () => {
    const s = setup();
    s.state.resting = [
      kalshi({ orderId: 'o1', clientOrderId: 'c1', ticker: 'OLD', createdTimeMs: NOW - 9000, bookSide: 'bid', yesPrice: 3_000, remainingCount: 700 }),
      kalshi({ orderId: 'o2', clientOrderId: 'c2', ticker: 'NEW', createdTimeMs: NOW - 1000, bookSide: 'ask', yesPrice: 8_000, remainingCount: 120 }),
      kalshi({ orderId: 'o3', clientOrderId: 'c3', ticker: 'NODATE', createdTimeMs: undefined }),
    ];
    const { views } = await first(s);
    expect(views).toHaveLength(1);
    expect(views[0]!.account).toBe(0);
    expect(views[0]!.readAtMs).toBe(NOW);
    expect(views[0]!.ordersCount).toBe(3);
    expect(views[0]!.orders).toEqual([
      { orderId: 'o2', ticker: 'NEW', side: 'yes', action: 'sell', price: 8_000, count: 120, state: 'resting' },
      { orderId: 'o1', ticker: 'OLD', side: 'yes', action: 'buy', price: 3_000, count: 700, state: 'resting' },
      { orderId: 'o3', ticker: 'NODATE', side: 'yes', action: 'sell', price: 6_000, count: 400, state: 'resting' },
    ]);
  });

  it("drops a resting order whose subaccount is given and isn't the account; one with none given stays", async () => {
    const s = setup();
    s.state.resting = [
      kalshi({ orderId: 'a', ticker: 'SAME', subaccount: 0 }),
      kalshi({ orderId: 'b', ticker: 'OTHER', subaccount: 3 }),
      kalshi({ orderId: 'c', ticker: 'NONE', subaccount: undefined }),
    ];
    const { views } = await first(s);
    expect(views[0]!.orders!.map((x) => x.ticker).sort()).toEqual(['NONE', 'SAME']);
    expect(views[0]!.ordersCount).toBe(2);
  });

  it('shows the newest ACCOUNT_ORDERS_MAX and counts them all; orders not resting are left out', async () => {
    const s = setup();
    s.state.resting = [
      ...Array.from({ length: ACCOUNT_ORDERS_MAX + 7 }, (_, i) => kalshi({ orderId: `o${i}`, ticker: `T${i}`, createdTimeMs: 1_000 + i })),
      kalshi({ orderId: 'gone', status: 'canceled', createdTimeMs: 999_999 }),
    ];
    const { views } = await first(s);
    expect(views[0]!.ordersCount).toBe(ACCOUNT_ORDERS_MAX + 7);
    expect(views[0]!.orders).toHaveLength(ACCOUNT_ORDERS_MAX);
    expect(views[0]!.orders![0]!.ticker).toBe(`T${ACCOUNT_ORDERS_MAX + 6}`);
    expect(views[0]!.orders![ACCOUNT_ORDERS_MAX - 1]!.ticker).toBe('T7');
  });

  it("reads another account when the core's account is another", async () => {
    const s = setup();
    s.state.account = 5;
    s.state.resting = [kalshi({ orderId: 'x', subaccount: 5 }), kalshi({ orderId: 'y', subaccount: 0 })];
    const { views } = await first(s);
    expect(views[0]!.account).toBe(5);
    expect(views[0]!.orders!.map((x) => x.orderId)).toEqual(['x']);
    expect(s.calls.positions).toEqual([5]);
    expect(s.calls.resting).toEqual([5]);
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

describe('a part failing alone, and no account', () => {
  it('each failing part is null (the orders with their count) and the other is shown', async () => {
    for (const failing of ['positions', 'resting'] as const) {
      const s = setup();
      s.state.positions = [position('P', 100)];
      s.state.resting = [kalshi()];
      s.state[failing] = new Error('boom');
      const { views } = await first(s);
      const v = views[0]!;
      expect(v.positions === null).toBe(failing === 'positions');
      expect(v.orders === null).toBe(failing === 'resting');
      expect(v.ordersCount === null).toBe(failing === 'resting');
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
    expect(views[0]!.ordersCount).toBe(0);
  });

  it('keeps a read under 25 s: the parts run alongside on one 12 s deadline each', async () => {
    expect(ACCOUNT_READ_DEADLINE_MS).toBe(12_000);
    const s = setup();
    s.o.restingOrders = () => new Promise<KalshiOrder[]>(() => undefined);
    s.o.positions = () => new Promise<MarketPosition[]>(() => undefined);
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(2);
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(views).toHaveLength(1);
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.ordersCount).toBeNull();
    expect(views[0]!.positions).toBeNull();
    expect(s.timers.pending(ACCOUNT_READ_DEADLINE_MS)).toBe(0);
  });

  it('a part that throws synchronously or answers a non-array is null', async () => {
    const s = setup();
    s.o.positions = () => {
      throw new Error('sync');
    };
    s.o.restingOrders = () => Promise.resolve(undefined as unknown as KalshiOrder[]);
    const { views } = await first(s);
    expect(views[0]!.positions).toBeNull();
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.ordersCount).toBeNull();
  });

  it('with no account every list is null, nothing is read, and the account is null', async () => {
    for (const bad of [undefined, -1, 64, 1.5, Number.NaN]) {
      const s = setup();
      s.state.account = bad as number | undefined;
      const { views } = await first(s);
      expect(views[0]).toEqual({ account: null, orders: null, ordersCount: null, positions: null, readAtMs: NOW, balance: null, perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null });
      expect(s.calls.positions.length + s.calls.resting.length).toBe(0);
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
  it("pushes the view at every completed read, changed or not, with that read's readAtMs", async () => {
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
    expect(views[1]!.orders).toBeNull();
    s.state.resting = [];
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(views).toHaveLength(3);
    expect(views[2]!.orders).toEqual([]);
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

  it('clears the deadline timers, and a read still in flight pushes nothing', async () => {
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
    expect(views).toHaveLength(0);
    expect(s.logs).toEqual([]);
    // The loop isn't stuck: a new subscriber gets a read now that the old one has ended (the resting list is still pending, so it is null).
    const later: AccountView[] = [];
    svc.subscribe((v) => later.push(v));
    await flush();
    expect(later).toHaveLength(1);
    expect(later[0]!.orders).toBeNull();
    expect(later[0]!.positions).toEqual([]);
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
    s.state.positions = new Error(`failed for ${SECRET} ${SECRET_ID}`);
    s.state.resting = new Error(`failed for ${SECRET}`);
    await first(s);
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.logs).toEqual(['account: the orders could not be read (refused)', 'account: the positions could not be read (refused)']);
    for (const l of s.logs) {
      expect(l).not.toContain(SECRET);
      expect(l).not.toContain(SECRET_ID);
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

  it("the gap timer ends with the last subscriber, and a steady clock that can't be read keeps no gap", async () => {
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

  it("is kept per part: another part that is pending alone doesn't stop the rest", async () => {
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
    expect(views[1]!.orders).toBeNull();
    expect(views[1]!.positions).toEqual([]);
  });
});

describe('a failure line says why, in one of three fixed words', () => {
  it("timed out: the part's deadline passed", async () => {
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
    s.state.resting = new Error(`failed for ${SECRET}`);
    s.o.positions = () => {
      throw new Error('sync');
    };
    await first(s);
    expect(s.logs).toEqual(['account: the orders could not be read (refused)', 'account: the positions could not be read (refused)']);
    // A malformed element: the part answered a list, but shaping it threw.
    const t = setup();
    t.state.positions = [null as unknown as MarketPosition];
    t.state.resting = [null as unknown as KalshiOrder];
    await first(t);
    expect(t.logs).toEqual(['account: the orders could not be read (refused)', 'account: the positions could not be read (refused)']);
  });

  it("not a list: the part answered something that isn't an array", async () => {
    const s = setup();
    s.o.positions = () => Promise.resolve({} as unknown as MarketPosition[]);
    s.o.restingOrders = () => Promise.resolve(undefined as unknown as KalshiOrder[]);
    await first(s);
    expect(s.logs).toEqual(['account: the orders could not be read (not a list)', 'account: the positions could not be read (not a list)']);
    for (const l of s.logs) expect(l).not.toContain(SECRET);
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
  it("is null and logs nothing while its earlier read is out; the earlier read's streak carries on after it settles", async () => {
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

  it("the orders are quiet while their earlier read is out: another part's failure changes nothing of theirs", async () => {
    const s = setup();
    s.o.restingOrders = () => new Promise<KalshiOrder[]>(() => undefined);
    const svc = createAccountView(s.o);
    const views: AccountView[] = [];
    svc.subscribe((v) => views.push(v));
    await flush();
    s.timers.fire(ACCOUNT_READ_DEADLINE_MS);
    await flush();
    expect(s.logs).toEqual(['account: the orders could not be read (timed out)']);
    s.state.positions = new Error('down');
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    const latest = views.at(-1)!;
    expect(latest.orders).toBeNull();
    expect(latest.ordersCount).toBeNull();
    expect(s.logs).toEqual(['account: the orders could not be read (timed out)', 'account: the positions could not be read (refused)']);
  });

  it("a pending part's read is not asked again and the other is read as usual", async () => {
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
    expect(s.calls.resting).toHaveLength(2);
    expect(s.logs).toEqual(['account: the positions could not be read (timed out)']);
  });
});

describe('a malformed element', () => {
  it('nulls only its own list, and the other is shown', async () => {
    for (const bad of ['positions', 'resting'] as const) {
      const s = setup();
      s.state.positions = [position('P', 100)];
      s.state.resting = [kalshi()];
      (s.state[bad] as unknown[]).push(null);
      const { views } = await first(s);
      const v = views[0]!;
      expect(v.positions === null).toBe(bad === 'positions');
      expect(v.orders === null).toBe(bad === 'resting');
      expect(v.ordersCount === null).toBe(bad === 'resting');
      expect(v.account).toBe(0);
      expect(s.logs).toEqual([`account: the ${bad === 'positions' ? 'positions' : 'orders'} could not be read (refused)`]);
    }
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

describe('what is ready (the read key)', () => {
  /** A setup whose readiness the test moves; `fireReady` is what the core calls when the keys change. */
  function gated(readKey: boolean) {
    const s = setup();
    const ready = { readKey };
    const readyListeners = new Set<() => void>();
    s.o.ready = () => ({ ...ready });
    s.o.onReady = (l) => {
      readyListeners.add(l);
      return () => {
        readyListeners.delete(l);
      };
    };
    s.state.positions = [position('P', 100)];
    s.state.resting = [kalshi()];
    return { s, ready, readyListeners, fireReady: () => [...readyListeners].forEach((l) => l()) };
  }

  it('not ready: the lists are null, nothing is asked, nothing is logged, and the view is still pushed', async () => {
    const g = gated(false);
    const { views } = await first(g.s);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ account: 0, orders: null, ordersCount: null, positions: null });
    expect(g.s.logs).toEqual([]);
    expect(g.s.calls.order).toEqual([]);
    // Still not ready at the next poll: still no line.
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs).toEqual([]);
  });

  it('an onReady after readiness reads again by the refresh path and fills the lists', async () => {
    const g = gated(false);
    const { views } = await first(g.s);
    g.ready.readKey = true;
    g.fireReady();
    expect(g.s.calls.positions).toHaveLength(0); // not at once: the refresh timer first
    expect(g.s.timers.pending(ACCOUNT_REFRESH_MS)).toBe(1);
    g.s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    expect(views).toHaveLength(2);
    expect(views[1]!.orders).toHaveLength(1);
    expect(views[1]!.ordersCount).toBe(1);
    expect(views[1]!.positions).toHaveLength(1);
    expect(g.s.logs).toEqual([]);
  });

  it('an onReady keeps the minimum gap and one read at a time (it is a request like a feed change)', async () => {
    const g = gated(false);
    g.s.state.tickStep = 0; // the steady clock stands still: the first read just started "now"
    await first(g.s);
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
    const g = gated(false);
    await first(g.s);
    g.ready.readKey = true;
    g.s.state.resting = new Error('down');
    g.s.state.positions = new Error('down');
    g.fireReady();
    g.s.timers.fire(ACCOUNT_REFRESH_MS);
    await flush();
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.calls.positions).toHaveLength(2); // the refresh read and the poll's: the second one ran
    expect(g.s.calls.resting).toHaveLength(2);
    expect(g.s.logs.filter((l) => l === 'account: the orders could not be read (refused)')).toHaveLength(1);
    expect(g.s.logs.filter((l) => l === 'account: the positions could not be read (refused)')).toHaveLength(1);
  });

  it('a pending positions read is quiet after the read key went away and came back: the streak ended, and no new one starts', async () => {
    const g = gated(true);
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
    const g = gated(true);
    let asked = 0;
    g.s.o.ready = () => {
      asked += 1;
      return { readKey: true };
    };
    await first(g.s);
    expect(asked).toBe(2); // orders, positions
  });

  it('stop() releases the onReady listener (and so does the last unsubscribe)', async () => {
    const g = gated(true);
    const { svc } = await first(g.s);
    expect(g.readyListeners.size).toBe(1);
    svc.stop();
    expect(g.readyListeners.size).toBe(0);

    const h = gated(true);
    const { stop } = await first(h.s);
    expect(h.readyListeners.size).toBe(1);
    stop();
    expect(h.readyListeners.size).toBe(0);
  });

  it('an onReady after stop() asks for nothing', async () => {
    const g = gated(false);
    const { svc } = await first(g.s);
    const listener = [...g.readyListeners][0]!;
    svc.stop();
    g.ready.readKey = true;
    listener();
    expect(g.s.timers.pending(ACCOUNT_REFRESH_MS)).toBe(0);
    await flush();
    expect(g.s.calls.positions).toHaveLength(0);
  });

  it('a ready() that throws counts as not ready: null lists, one fixed line once per streak, no failure streak for the parts', async () => {
    const g = gated(true);
    g.s.o.ready = () => {
      throw new Error(`ready failed for ${SECRET}`);
    };
    const { views } = await first(g.s);
    expect(views[0]).toMatchObject({ orders: null, ordersCount: null, positions: null });
    expect(g.s.logs).toEqual(['account: what is ready could not be read']);
    expect(g.s.calls.order).toEqual([]);
    // Several more reads: still the one line.
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    g.s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(g.s.logs).toEqual(['account: what is ready could not be read']);
    // A good answer ends the streak; the first failure once ready is logged as today.
    g.s.o.ready = () => ({ readKey: true });
    g.s.state.resting = new Error('down');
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
    for (const bad of [undefined, null, 'yes', {}, { readKey: 'true' }, { readKey: 1 }]) {
      const g = gated(true);
      g.s.o.ready = (() => bad) as unknown as typeof g.s.o.ready;
      const { views } = await first(g.s);
      expect(views[0]).toMatchObject({ orders: null, ordersCount: null, positions: null });
      g.s.timers.fire(ACCOUNT_POLL_MS);
      await flush();
      expect(g.s.logs).toEqual(['account: what is ready could not be read']);
      expect(g.s.calls.order).toEqual([]);
    }
  });

  it('a failure logged while ready, then a not-ready spell, then a failure again once ready, is logged again', async () => {
    const g = gated(true);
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

  it('onReady is registered again after the last unsubscribe and a new subscribe', async () => {
    const g = gated(true);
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
    s.state.resting = new Error('down');
    const { views } = await first(s);
    expect(views[0]!.orders).toBeNull();
    expect(views[0]!.positions).toEqual([]);
    expect(s.logs).toEqual(['account: the orders could not be read (refused)']);
  });
});

describe('the perps account (the chart-first window, step 3b)', () => {
  const perp = (ticker: string, subaccount: number, p: number): PerpPosition => ({ subaccount, ticker, position: p, entryPrice: 9_501_200, unrealizedPnl: -1_250_000 });
  const sub = (subaccount: number, accountEquity: number): PerpSubaccountBalance => ({ subaccount, accountEquity });
  const resting = (orderId: string, createdMs: number | null, remainingCount = 500, side: 'bid' | 'ask' = 'bid'): PerpRestingOrder => ({
    orderId,
    ticker: 'KXBTCPERP',
    side,
    price: 9_400_000,
    remainingCount,
    createdMs,
  });
  const withPerps = (
    s: Setup,
    positions: PerpPosition[] | Error,
    balances: PerpSubaccountBalance[] | Error,
    orders: PerpRestingOrder[] | Error = [],
  ): { positions: number; balances: number; orders: number } => {
    const asked = { positions: 0, balances: 0, orders: 0 };
    const answer = <T>(v: T | Error): Promise<T> => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
    s.o.perps = () => ({
      positions: () => {
        asked.positions += 1;
        return answer(positions);
      },
      restingOrders: () => {
        asked.orders += 1;
        return answer(orders);
      },
      balances: () => {
        asked.balances += 1;
        return answer(balances);
      },
    });
    return asked;
  };

  it('carries every open position, by ticker then subaccount, without the flat ones, and the equity summed over the subaccounts', async () => {
    const s = setup();
    withPerps(s, [perp('KXETHPERP', 0, 100), perp('KXBTCPERP', 70, -5), perp('KXBTCPERP', 0, 5), perp('KXSOLPERP', 0, 0)], [sub(0, 1_000_000_000), sub(70, 250_500_000)]);
    const { views } = await first(s);
    expect(views[0]!.perpPositions).toEqual([
      { ticker: 'KXBTCPERP', subaccount: 0, position: 5, entryPrice: 9_501_200, unrealizedPnl: -1_250_000 },
      { ticker: 'KXBTCPERP', subaccount: 70, position: -5, entryPrice: 9_501_200, unrealizedPnl: -1_250_000 },
      { ticker: 'KXETHPERP', subaccount: 0, position: 100, entryPrice: 9_501_200, unrealizedPnl: -1_250_000 },
    ]);
    expect(views[0]!.perpEquity).toBe(1_250_500_000);
    expect(s.logs).toEqual([]);
  });

  it('with no perps reads (none given, none yet, or a throw) both are null and nothing is logged; with no read key nothing is asked', async () => {
    for (const perps of [undefined, () => undefined, () => { throw new Error('x'); }]) {
      const s = setup();
      s.o.perps = perps;
      const { views } = await first(s);
      expect(views[0]).toMatchObject({ perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null, orders: [], positions: [] });
      expect(s.logs).toEqual([]);
    }
    const s = setup();
    const asked = withPerps(s, [perp('KXBTCPERP', 0, 5)], [sub(0, 1)]);
    s.o.ready = () => ({ readKey: false });
    const { views } = await first(s);
    expect(views[0]).toMatchObject({ perpPositions: null, perpOrders: null, perpEquity: null });
    expect(asked).toEqual({ positions: 0, balances: 0, orders: 0 });
    expect(s.logs).toEqual([]);
  });

  it('each perps read fails alone, with its own fixed line once per streak; the rest of the view is shown', async () => {
    const s = setup();
    s.state.positions = [position('KXOTHER-1', 300)];
    withPerps(s, new Error(SECRET), [sub(0, 7)]);
    const { views } = await first(s);
    expect(views[0]).toMatchObject({ perpPositions: null, perpEquity: 7, positions: [{ ticker: 'KXOTHER-1', position: 300 }] });
    s.timers.fire(ACCOUNT_POLL_MS);
    await flush();
    expect(s.logs).toEqual(['account: the perps positions could not be read (refused)']);

    const b = setup();
    withPerps(b, [perp('KXBTCPERP', 0, 5)], new Error(SECRET));
    const got = await first(b);
    expect(got.views[0]).toMatchObject({ perpPositions: [{ ticker: 'KXBTCPERP', position: 5 }], perpEquity: null });
    expect(b.logs).toEqual(['account: the perps balance could not be read (refused)']);
  });
  it('carries the resting perps orders with something left, newest first (an order with no time last), the first ACCOUNT_ORDERS_MAX, all counted', async () => {
    const s = setup();
    const many = Array.from({ length: ACCOUNT_ORDERS_MAX + 2 }, (_, i) => resting(`m-${i}`, NOW - 100_000 - i));
    withPerps(s, [], [], [resting('old', NOW - 9_000, 500, 'ask'), resting('none', null), resting('done', NOW, 0), resting('new', NOW - 1_000), ...many]);
    const { views } = await first(s);
    const v = views[0]!;
    expect(v.perpOrdersCount).toBe(ACCOUNT_ORDERS_MAX + 5);
    expect(v.perpOrders).toHaveLength(ACCOUNT_ORDERS_MAX);
    expect(v.perpOrders!.slice(0, 2)).toEqual([
      { orderId: 'new', ticker: 'KXBTCPERP', action: 'buy', price: 9_400_000, count: 500 },
      { orderId: 'old', ticker: 'KXBTCPERP', action: 'sell', price: 9_400_000, count: 500 },
    ]);
    expect(v.perpOrders!.some((o) => o.orderId === 'done' || o.orderId === 'none')).toBe(false);

    const f = setup();
    withPerps(f, [], [], new Error(SECRET));
    expect((await first(f)).views[0]).toMatchObject({ perpOrders: null, perpOrdersCount: null, perpPositions: [] });
    expect(f.logs).toEqual(['account: the perps orders could not be read (refused)']);
  });
});
