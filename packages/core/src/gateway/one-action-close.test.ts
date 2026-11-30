/**
 * The one-action Close, step 9e-iii, KaDesk's decision 46 point 6: createOneActionClose (one at a time, the press, the caught-up reads, flat, what is
 * checked before any cancel, an order improvedbroccoli didn't place blocking, one in flight refusing, the cancels, the read-back and the wait for Kalshi's
 * list, the size and price from fresh reads, the close's side, action and price (the slippage limit), the fraction, the answers, the deadlines, the
 * offer to put back and what a put-back may place, the lines). Every dependency is a fake, and the clock is scripted: `sleep` moves it.
 */
import { describe, expect, it, vi } from 'vitest';
import type { KalshiOrder } from '../kalshi/orders';
import type { Market, MarketPosition, Positions } from '../kalshi/types';
import type { CommittedOrder } from '../ledger/types';
import type { CancelResult, GatewayBook, PlaceResult } from './gateway';
import {
  CLOSE_CANCEL_WAIT_MS,
  CLOSE_CATCH_UP_TRIES,
  CLOSE_OFFER_LIFE_MS,
  CLOSE_READBACK_TRIES,
  createOneActionClose,
  type OneActionCloseOptions,
  type OneActionCloseResult,
} from './one-action-close';

const T = 'KXSECRET-MKT-A';
const T2 = 'KXSECRET-MKT-B';
const EV = 'KXSECRET-EV';
const FLOOR = 1_000_000;
const EVERY_UNIT = [{ start: 1, end: 9999, step: 1 }];
/** Kalshi's `linear_cent`: one band, a step of 1 cent (100 units). */
const LINEAR_CENT = [{ start: 0, end: 10000, step: 100 }];
/** Kalshi's `tapered_deci_cent`: a tenth of a cent (10 units) below 10 cents and above 90 cents, a cent between; the bands share their end points. */
const TAPERED_DECI_CENT = [
  { start: 0, end: 1000, step: 10 },
  { start: 1000, end: 9000, step: 100 },
  { start: 9000, end: 10000, step: 10 },
];
const CLOSE_KEY = 'close-secret-key';
/** What every order put back carries: the gateway refuses it unless it closes (`closingOnly`); nothing else (no `noConfirmation`: nothing asks). */
const BACK = { closingOnly: true } as const;

const kalshiOrder = (over: Partial<KalshiOrder> = {}): KalshiOrder => ({
  orderId: 'oid-secret-1',
  clientOrderId: 'key-secret-1',
  ticker: T,
  bookSide: 'ask',
  status: 'resting',
  yesPrice: 6100,
  fillCount: 0,
  remainingCount: 100,
  initialCount: 100,
  subaccount: 0,
  ...over,
});

const row = (over: Partial<CommittedOrder> = {}): CommittedOrder => ({
  orderKey: 'key-secret-1',
  source: 'improvedbroccoli',
  subaccount: 0,
  ticker: T,
  eventTicker: EV,
  bookSide: 'ask',
  yesPrice: 6100,
  count: 100,
  immediateClose: false,
  maxCost: 0,
  maxFee: 0,
  localDate: '2026-11-20',
  committedAtMs: 1,
  state: 'accepted',
  stateAtMs: 1,
  countedCost: 0,
  countedFee: 0,
  largestPaid: 0,
  largestCount: 100,
  orderId: 'oid-secret-1',
  ...over,
});

const market = (over: Partial<Market> = {}): Market =>
  ({ ticker: T, eventTicker: EV, status: 'active', lastPrice: 5000, priceRanges: EVERY_UNIT, ...over }) as Market;

/** The orders of improvedbroccoli's the cancel tests use: each has its Kalshi order and its store row. */
const mineAt = (n: number, over: Partial<KalshiOrder> = {}): { k: KalshiOrder; r: CommittedOrder } => ({
  k: kalshiOrder({
    orderId: `oid-secret-${n}`,
    clientOrderId: `key-secret-${n}`,
    yesPrice: 6000 + n * 100,
    initialCount: over.initialCount ?? over.remainingCount ?? 100,
    ...over,
  }),
  r: row({
    orderKey: `key-secret-${n}`,
    orderId: `oid-secret-${n}`,
    yesPrice: 6000 + n * 100,
    count: over.remainingCount ?? 100,
    largestCount: over.remainingCount ?? 100,
    ...(over.bookSide ? { bookSide: over.bookSide } : {}),
  }),
});

interface World {
  position: number;
  /** The position once a cancel has been made (undefined: the same). */
  positionAfterCancel: number | undefined;
  listed: KalshiOrder[] | undefined;
  open: CommittedOrder[];
  status: string;
  floor: number | undefined | 'throws';
  asOf: number;
  book: GatewayBook | undefined;
  lastPrice: number | null;
  /** The market's price grid (default: every unit); anything, to try one that can't be read. */
  priceRanges: unknown;
  /** What each cancel answers, by key (default: canceled). */
  cancelAnswer: Map<string, CancelResult>;
  /** A key whose cancel leaves the order listed (the list lags). */
  stays: Set<string>;
  /** A key whose cancel removes the order from the list whatever the answer (Kalshi cancelled it, the answer was lost). */
  vanishes: Set<string>;
  /** What the gateway answers to a placed order. */
  place: PlaceResult;
  /** Overrides `place`: the answer to an order, or a throw. */
  placeFn: ((intent: Record<string, unknown>) => PlaceResult | Promise<PlaceResult>) | undefined;
  /** Whether an order has been sent to the gateway (the position then reads as `afterPosition`). */
  sent: boolean;
  /** The position after the close is placed. */
  afterPosition: number | undefined;
  closeOrder: KalshiOrder | undefined;
  /** What a cancelled order reads back as, by client order ID (default: canceled with nothing filled). */
  ended: Map<string, KalshiOrder>;
  /** Client order IDs whose read-back can't be read. */
  unreadableBack: Set<string>;
  /** A read that fails: the market, the event's positions, the store's open orders. */
  marketFails: boolean;
  positionsFail: boolean;
  openFails: boolean;
  /** Every order Kalshi has listed, by lower-case client order ID (what a read-back is made from). */
  known: Map<string, KalshiOrder>;
  t: number;
  /** What `account()` answers: a number, undefined, or 'throws' for a throw. */
  account: unknown;
}

const goodBook = (over: Partial<GatewayBook> = {}): GatewayBook => ({ feedLive: true, silentMs: 100, reliable: true, bestBid: 5000, bestAsk: 5010, ...over });

function setup(init: Partial<World> = {}, over: Partial<OneActionCloseOptions> = {}) {
  const w: World = {
    position: 100,
    positionAfterCancel: undefined,
    listed: [],
    open: [],
    status: 'active',
    floor: FLOOR,
    asOf: FLOOR + 1_000,
    book: goodBook(),
    lastPrice: 5000,
    priceRanges: EVERY_UNIT,
    cancelAnswer: new Map(),
    stays: new Set(),
    vanishes: new Set(),
    place: { kind: 'placed', orderKey: CLOSE_KEY, orderId: 'close-secret-oid' },
    placeFn: undefined,
    sent: false,
    afterPosition: undefined,
    closeOrder: undefined,
    ended: new Map(),
    unreadableBack: new Set(),
    marketFails: false,
    positionsFail: false,
    openFails: false,
    known: new Map(),
    t: 0,
    account: 0,
    ...init,
  };
  const remember = (list: KalshiOrder[] | undefined): void => {
    for (const k of list ?? []) w.known.set(k.clientOrderId.toLowerCase(), k);
  };
  remember(w.listed);
  const lines: string[] = [];
  const intents: Record<string, unknown>[] = [];
  const cancelled: string[] = [];
  const release = vi.fn();
  const watched: string[] = [];
  const sleeps: number[] = [];
  const reads: string[] = [];
  const calls = { timestamp: 0, positions: 0, resting: 0, readOrder: 0, readCancelled: 0, market: 0, account: 0 };
  /** The subaccount each read was given. */
  const subs = { positions: [] as number[], resting: [] as number[], readOrder: [] as number[] };

  const o: OneActionCloseOptions = {
    account: () => {
      calls.account++;
      if (w.account === 'throws') throw new Error('account');
      return w.account as number | undefined;
    },
    gateway: {
      place: async (intent: unknown) => {
        intents.push(intent as Record<string, unknown>);
        w.sent = true;
        return w.placeFn === undefined ? w.place : await w.placeFn(intent as Record<string, unknown>);
      },
      cancel: async (key: string) => {
        cancelled.push(key);
        const answer = w.cancelAnswer.get(key) ?? ({ kind: 'canceled' } as CancelResult);
        const orderId = w.open.find((r) => r.orderKey === key)?.orderId;
        if (!w.stays.has(key) && (answer.kind === 'canceled' || w.vanishes.has(key)) && w.listed !== undefined) {
          w.listed = w.listed.filter((k) => k.clientOrderId.toLowerCase() !== key.toLowerCase() && k.orderId !== orderId);
        }
        // the store ends the order (it is no longer open) when the cancel is confirmed
        if (answer.kind === 'canceled') w.open = w.open.filter((r) => r.orderKey !== key);
        return answer;
      },
    },
    market: async () => {
      calls.market++;
      if (w.marketFails) throw new Error('market');
      return market({ status: w.status, lastPrice: w.lastPrice, priceRanges: w.priceRanges as Market['priceRanges'] });
    },
    positions: async (_event: string, subaccount: number) => {
      calls.positions++;
      subs.positions.push(subaccount);
      if (w.positionsFail) throw new Error('positions');
      const position =
        w.sent && w.afterPosition !== undefined ? w.afterPosition : cancelled.length > 0 && w.positionAfterCancel !== undefined ? w.positionAfterCancel : w.position;
      const markets = [{ ticker: T, position } as MarketPosition, { ticker: T2, position: 700 } as MarketPosition];
      return { markets, events: [] } as Positions;
    },
    userDataTimestamp: async () => {
      calls.timestamp++;
      return w.asOf;
    },
    lastFillMs: () => {
      if (w.floor === 'throws') throw new Error('no floor');
      return w.floor;
    },
    restingOrders: async (_ticker: string, subaccount: number) => {
      calls.resting++;
      subs.resting.push(subaccount);
      remember(w.listed);
      return w.listed;
    },
    readOrder: async (_ticker: string, id: string, subaccount: number) => {
      reads.push(id);
      subs.readOrder.push(subaccount);
      if (id === CLOSE_KEY) {
        calls.readOrder++;
        return w.closeOrder;
      }
      calls.readCancelled++;
      if (w.unreadableBack.has(id)) return undefined;
      const set = w.ended.get(id);
      if (set !== undefined) return set;
      const k = w.known.get(id.toLowerCase());
      return k === undefined ? undefined : { ...k, status: 'canceled', fillCount: 0, remainingCount: 0 };
    },
    ledger: {
      openOrders: async () => {
        if (w.openFails) throw new Error('open');
        return w.open;
      },
      getOrder: async () => undefined,
    },
    book: () => w.book,
    watchBook: (t: string) => {
      watched.push(t);
      return release;
    },
    log: (line: string) => lines.push(line),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      w.t += ms;
    },
    now: () => w.t,
    ...over,
  };
  const c = createOneActionClose(o);
  return { c, w, lines, intents, cancelled, release, watched, sleeps, calls, reads, subs };
}

const UNREADABLE = { kind: 'refused', reason: 'unreadable' } as const;
const FLAT = { kind: 'flat', fractionLeft: false } as const;

/** No line says a ticker, a price, an ID or a key (the test data's names carry "secret"; the prices are the ones the tests use). */
function expectCleanLines(lines: readonly string[]): void {
  for (const line of lines) {
    expect(line).not.toMatch(/secret|KX|key-|oid-|4997|5013|5000|5010|6100|6200|6300|6400/i);
  }
}

describe('one at a time, the press, stopped', () => {
  it('a second Close while one runs is refused busy, and the first goes on', async () => {
    let free: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      free = resolve;
    });
    const { c, w } = setup({}, { market: async () => { await gate; return market(); } });
    w.position = 0;
    const first = c.close(T);
    const second = await c.close(T2);
    expect(second).toEqual({ kind: 'refused', reason: 'busy' });
    free();
    expect(await first).toEqual(FLAT);
    // and after it ends, another is accepted
    expect(await c.close(T)).toEqual(FLAT);
  });

  it('after stop() every Close and every putBack is refused stopped', async () => {
    const { c, calls, watched } = setup();
    c.stop();
    expect(await c.close(T)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(await c.putBack(T)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(calls.positions).toBe(0);
    expect(watched).toEqual([]);
  });

  it('a stop during the catch-up refuses stopped, sending nothing', async () => {
    const t: ReturnType<typeof setup> = setup(
      { asOf: 0 },
      {
        sleep: async () => {
          t.c.stop();
        },
      },
    );
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(t.intents).toEqual([]);
  });

  it('the book is watched for the action and released however it ends', async () => {
    const flat = setup({ position: 0 });
    expect(await flat.c.close(T)).toEqual(FLAT);
    expect(flat.watched).toEqual([T]);
    expect(flat.release).toHaveBeenCalledTimes(1);

    const bad = setup({ listed: undefined });
    expect((await bad.c.close(T)).kind).toBe('refused');
    expect(bad.release).toHaveBeenCalledTimes(1);

    const placed = setup({ position: 100 });
    expect((await placed.c.close(T)).kind).toBe('placed');
    expect(placed.release).toHaveBeenCalledTimes(1);

    const throws = setup({}, { market: async () => { throw new Error('x'); } });
    expect((await throws.c.close(T)).kind).toBe('refused');
    expect(throws.release).toHaveBeenCalledTimes(1);
  });

  it('a watch that throws refuses unreadable, and a release that throws is not a problem', async () => {
    const a = setup({}, { watchBook: () => { throw new Error('x'); } });
    expect(await a.c.close(T)).toEqual(UNREADABLE);
    const b = setup({ position: 0 }, { watchBook: () => () => { throw new Error('x'); } });
    expect(await b.c.close(T)).toEqual(FLAT);
  });
});

describe('the reads', () => {
  const unreadable = (r: OneActionCloseResult) => expect(r).toEqual(UNREADABLE);

  it('a market that can not be read, or is not the one asked for', async () => {
    const a = setup({}, { market: async () => { throw new Error('x'); } });
    unreadable(await a.c.close(T));
    const b = setup({}, { market: async () => market({ ticker: T2 }) });
    unreadable(await b.c.close(T));
    const c = setup({}, { market: async () => market({ eventTicker: '' }) });
    unreadable(await c.c.close(T));
    expect(a.intents.length + b.intents.length + c.intents.length).toBe(0);
  });

  it('a user data timestamp that rejects or is no number', async () => {
    const a = setup({}, { userDataTimestamp: async () => { throw new Error('x'); } });
    unreadable(await a.c.close(T));
    const b = setup({}, { userDataTimestamp: async () => Number.NaN });
    unreadable(await b.c.close(T));
    expect(a.intents.length + b.intents.length).toBe(0);
  });

  it('a fill floor that throws, or is no number: nothing goes', async () => {
    const a = setup({ floor: 'throws' });
    unreadable(await a.c.close(T));
    const b = setup({ floor: Number.NaN });
    unreadable(await b.c.close(T));
    expect(a.intents.length + b.intents.length).toBe(0);
  });

  it('positions that reject, are no list, name the market twice or hold a bad number', async () => {
    unreadable(await setup({}, { positions: async () => { throw new Error('x'); } }).c.close(T));
    unreadable(await setup({}, { positions: async () => ({}) as Positions }).c.close(T));
    const twice = { markets: [{ ticker: T, position: 100 }, { ticker: T, position: 100 }], events: [] } as unknown as Positions;
    unreadable(await setup({}, { positions: async () => twice }).c.close(T));
    const fraction = { markets: [{ ticker: T, position: 1.5 }], events: [] } as unknown as Positions;
    unreadable(await setup({}, { positions: async () => fraction }).c.close(T));
  });

  it('Kalshi\'s resting list that can not be read whole, rejects, or holds a bad order', async () => {
    unreadable(await setup({ listed: undefined }).c.close(T));
    unreadable(await setup({}, { restingOrders: async () => { throw new Error('x'); } }).c.close(T));
    const bad = { ...kalshiOrder(), bookSide: 'sideways' } as unknown as KalshiOrder;
    unreadable(await setup({ listed: [bad] }).c.close(T));
  });

  it('the store\'s open orders that reject or are no list', async () => {
    unreadable(await setup({}, { ledger: { openOrders: async () => { throw new Error('x'); }, getOrder: async () => undefined } }).c.close(T));
    unreadable(await setup({}, { ledger: { openOrders: async () => undefined as unknown as CommittedOrder[], getOrder: async () => undefined } }).c.close(T));
  });

  it('nothing is placed or cancelled after any unreadable read', async () => {
    const t = setup({ listed: undefined });
    unreadable(await t.c.close(T));
    expect(t.intents).toEqual([]);
    expect(t.cancelled).toEqual([]);
  });

  it('a portfolio that has not caught up is waited for, a second at a time, and then the Close goes', async () => {
    const t = setup({ asOf: FLOOR + 999 });
    // it catches up on the third read
    let reads = 0;
    const timestamps = [FLOOR + 999, FLOOR + 999, FLOOR + 1_000];
    const u = setup(
      { closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }) },
      { userDataTimestamp: async () => timestamps[Math.min(reads++, timestamps.length - 1)] as number },
    );
    const result = await u.c.close(T);
    expect(result.kind).toBe('placed');
    expect(reads).toBe(4); // three for the reads, one for the position read again after the close
    expect(u.sleeps).toEqual([1_000, 1_000]);
    expect(t.intents).toEqual([]);
  });

  it('a portfolio that never catches up: 30 tries a second apart, then unreadable', async () => {
    const t = setup({ asOf: FLOOR + 999 });
    unreadable(await t.c.close(T));
    expect(CLOSE_CATCH_UP_TRIES).toBe(30);
    expect(t.calls.timestamp).toBe(30);
    expect(t.sleeps).toEqual(Array.from({ length: 29 }, () => 1_000));
    expect(t.calls.positions).toBe(0);
    expect(t.calls.market).toBe(0); // the market is read after the catch-up, not before
    expect(t.intents).toEqual([]);
  });

  it('the reads go in this order: the catch-up, the market, Kalshi\'s list, the store, and the position last', async () => {
    const order: string[] = [];
    const t = setup(
      {},
      {
        userDataTimestamp: async () => {
          order.push('as-of');
          return FLOOR + 1_000;
        },
        market: async () => {
          order.push('market');
          return market();
        },
        restingOrders: async () => {
          order.push('list');
          return [];
        },
        ledger: {
          openOrders: async () => {
            order.push('store');
            return [];
          },
          getOrder: async () => undefined,
        },
        positions: async () => {
          order.push('position');
          return { markets: [{ ticker: T, position: 0 }], events: [] } as unknown as Positions;
        },
      },
    );
    expect(await t.c.close(T)).toEqual(FLAT);
    expect(order).toEqual(['as-of', 'market', 'list', 'store', 'position']);
  });

  it('a fill between the reads (the floor passes the as-of time while they are made) refuses unreadable, sending and cancelling nothing', async () => {
    const a = mineAt(1);
    const t: ReturnType<typeof setup> = setup(
      { listed: [a.k], open: [a.r] },
      {
        restingOrders: async () => {
          t.w.floor = FLOOR + 5_000; // a fill, after Kalshi's as-of time
          return t.w.listed;
        },
      },
    );
    expect(await t.c.close(T)).toEqual(UNREADABLE);
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
    expect(t.lines).toEqual(['close: the market, its position or its orders could not be read; nothing was done']);
  });

  it('a fill that came before the reads were made is waited for, as before', async () => {
    let asOf = FLOOR + 1_000;
    const u = setup(
      { floor: FLOOR + 5_000, position: 0 },
      {
        userDataTimestamp: async () => {
          asOf += 2_000;
          return asOf;
        },
      },
    );
    expect(await u.c.close(T)).toEqual(FLAT);
    expect(u.sleeps).toEqual([1_000, 1_000]); // FLOOR + 3_000 and + 5_000 are short of + 6_000; + 7_000 is enough
  });

  it('no fill yet (the floor is undefined): there is nothing to catch up with', async () => {
    const t = setup({ floor: undefined, asOf: 0, closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }) });
    expect((await t.c.close(T)).kind).toBe('placed');
    expect(t.sleeps).toEqual([]);
  });
});

describe('the deadlines: a read that never answers', () => {
  const never = (): Promise<never> => new Promise<never>(() => {});

  async function withTimers<T>(body: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
      return await body();
    } finally {
      vi.useRealTimers();
    }
  }

  it('a market that never answers is unreadable after 20 s, and the book is released', async () => {
    await withTimers(async () => {
      const t = setup({}, { market: never });
      const running = t.c.close(T);
      await vi.advanceTimersByTimeAsync(19_999);
      let done = false;
      void running.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await running).toEqual(UNREADABLE);
      expect(t.release).toHaveBeenCalledTimes(1);
      expect(t.intents).toEqual([]);
    });
  });

  it('each other read that never answers is unreadable too, and the busy flag is cleared', async () => {
    await withTimers(async () => {
      const cases: Array<Partial<OneActionCloseOptions>> = [
        { positions: never },
        { userDataTimestamp: never },
        { restingOrders: never },
        { ledger: { openOrders: never, getOrder: async () => undefined } },
      ];
      for (const over of cases) {
        const t = setup({}, over);
        const running = t.c.close(T);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await running).toEqual(UNREADABLE);
        expect(t.intents).toEqual([]);
        expect(t.cancelled).toEqual([]);
        // not busy any more
        const again = t.c.close(T);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await again).toEqual(UNREADABLE);
      }
    });
  });

  it('a cancel that never answers is not confirmed: refused cancels-not-confirmed, nothing sent', async () => {
    await withTimers(async () => {
      const a = mineAt(1);
      const t = setup(
        { listed: [a.k], open: [a.r] },
        { gateway: { place: async () => ({ kind: 'refused', reason: 'stopped' }) as PlaceResult, cancel: never } },
      );
      const running = t.c.close(T);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await running).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
      expect(t.intents).toEqual([]);
    });
  });

  it('a place that never answers is unknown after 60 s, and the next action is not refused busy', async () => {
    await withTimers(async () => {
      const a = mineAt(1);
      const t = setup({ listed: [a.k], open: [a.r], placeFn: never });
      const running = t.c.close(T);
      let done = false;
      void running.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(done).toBe(false); // still waiting: a read's 20 s is not the place's deadline
      await vi.advanceTimersByTimeAsync(1);
      expect(await running).toMatchObject({ kind: 'not-placed', result: { kind: 'unknown' }, putBack: 1 });
      expect(t.lines.at(-1)).toBe("close: the close's outcome is not known; check the position before putting 1 cancelled closing orders back");
      // not busy: the put-back, which shares the Close's flag, is not refused busy
      const second = t.c.putBack(T);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await second).not.toEqual({ kind: 'refused', reason: 'busy' });
    });
  });

  it('a place answered at 25 s (longer than a read\'s deadline) still counts, for a Close and for an order put back', async () => {
    await withTimers(async () => {
      const slow = (answer: PlaceResult) => () => new Promise<PlaceResult>((resolve) => setTimeout(() => resolve(answer), 25_000));
      const a = mineAt(1);
      const t = setup({ listed: [a.k], open: [a.r], closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }), afterPosition: 0 });
      t.w.placeFn = slow({ kind: 'placed', orderKey: CLOSE_KEY, orderId: 'close-secret-oid' });
      const running = t.c.close(T);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(await running).toMatchObject({ kind: 'placed', filled: 100, left: 0 });

      const b = mineAt(1);
      const u = setup({ listed: [b.k], open: [b.r], place: { kind: 'refused', reason: 'slippage' } });
      await vi.advanceTimersByTimeAsync(0);
      const failed = u.c.close(T);
      await vi.advanceTimersByTimeAsync(0);
      expect(await failed).toMatchObject({ kind: 'not-placed', putBack: 1 });
      u.w.placeFn = slow({ kind: 'placed', orderKey: 'again-secret', orderId: 'again-oid' });
      const putting = u.c.putBack(T);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(await putting).toMatchObject({ kind: 'done', results: [{ kind: 'placed' }], dropped: 0 });
    });
  });

  it('a read-back of a cancelled order that never answers is not read back: not offered, with a line', async () => {
    await withTimers(async () => {
      const a = mineAt(1);
      const t = setup(
        { listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
        { readOrder: never },
      );
      const running = t.c.close(T);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await running).toMatchObject({ kind: 'not-placed', putBack: 0 });
      expect(t.lines).toContain('close: 1 cancelled closing orders could not be read back and are not kept');
    });
  });
});

describe('flat', () => {
  it('a flat market does nothing, whatever the market\'s status', async () => {
    const own = mineAt(1);
    const t = setup({ position: 0, listed: [own.k], open: [own.r], status: 'closed' });
    expect(await t.c.close(T)).toEqual(FLAT);
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
  });

  it('a flat market drops the offer a failed Close left: put back now, those orders would open a position', async () => {
    const a = mineAt(1);
    const t = setup({ position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
    await t.c.close(T);
    expect(t.c.offered(T)).toBe(1);
    t.w.position = 0;
    expect(await t.c.close(T)).toEqual(FLAT);
    expect(t.c.offered(T)).toBe(0);
    expect(await t.c.putBack(T)).toEqual({ kind: 'none' });
  });

  it('a market the event does not list is flat; another market of the event is not looked at', async () => {
    const t = setup({}, { positions: async () => ({ markets: [{ ticker: T2, position: 700 }], events: [] }) as unknown as Positions });
    expect(await t.c.close(T)).toEqual(FLAT);
    expect(t.intents).toEqual([]);
  });

  it('less than a whole contract held: nothing improvedbroccoli can close, said once, with the fraction left', async () => {
    const t = setup({ position: 50 });
    expect(await t.c.close(T)).toEqual({ kind: 'flat', fractionLeft: true });
    expect(t.lines).toEqual(["close: 0.5 of a contract is left; close it on Kalshi's site"]);
    expect(t.intents).toEqual([]);
  });
});

describe('what is checked before any cancel', () => {
  it('a market that is not active: refused not-active, nothing cancelled or sent, no offer', async () => {
    const a = mineAt(1);
    for (const status of ['closed', 'initialized', 'finalized', '']) {
      const t = setup({ listed: [a.k], open: [a.r], status });
      expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'not-active' });
      expect(t.cancelled).toEqual([]);
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines).toEqual(['close: the market is not open for trading; nothing was done']);
    }
  });

  it('a book that is not watched, not live, not reliable, silent, crossed or with no opposing price: refused no-price, nothing cancelled', async () => {
    const a = mineAt(1);
    const books: Array<GatewayBook | undefined> = [
      undefined,
      goodBook({ feedLive: false }),
      goodBook({ reliable: false }),
      goodBook({ silentMs: 30_001 }),
      goodBook({ silentMs: undefined }),
      goodBook({ silentMs: Number.NaN }),
      goodBook({ silentMs: -1 }),
      goodBook({ bestBid: 5010, bestAsk: 5010 }),
      goodBook({ bestBid: 5020, bestAsk: 5010 }),
      goodBook({ bestBid: null }),
      goodBook({ bestBid: Number.NaN }),
    ];
    for (const book of books) {
      const t = setup({ listed: [a.k], open: [a.r], book });
      expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
      expect(t.cancelled).toEqual([]);
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
    }
  });

  it('a book heard from exactly 30 s ago is still fine', async () => {
    const t = setup({ book: goodBook({ silentMs: 30_000 }) });
    expect((await t.c.close(T)).kind).toBe('placed');
  });

  it('a grid that can not be read, or a best opposite price off it: refused no-price, nothing cancelled or sent, no offer', async () => {
    const a = mineAt(1);
    const cases: Array<{ priceRanges: unknown; bestBid: number }> = [
      { priceRanges: null, bestBid: 5000 },
      { priceRanges: 'x', bestBid: 5000 },
      { priceRanges: [], bestBid: 5000 },
      { priceRanges: [{ start: 0, end: 10000, step: 0 }], bestBid: 5000 },
      { priceRanges: LINEAR_CENT, bestBid: 5005 }, // the best bid not on the cent grid
    ];
    for (const { priceRanges, bestBid } of cases) {
      const t = setup({ listed: [a.k], open: [a.r], priceRanges, book: goodBook({ bestBid, bestAsk: 5100 }) });
      expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
      expect(t.cancelled).toEqual([]);
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines).toEqual(['close: no price to close at; nothing was sent']);
    }
  });

  it('an empty opposite side: refused no-price, none of the owner\'s orders cancelled, for a YES position and a NO one', async () => {
    const yes = mineAt(1); // an ask: a YES position's far side
    const t = setup({ position: 100, listed: [yes.k], open: [yes.r], book: goodBook({ bestBid: null, bestAsk: 5010 }) });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(0);

    const no = mineAt(1, { bookSide: 'bid', yesPrice: 3900 }); // a bid: a NO position's far side
    const u = setup({ position: -100, listed: [no.k], open: [no.r], book: goodBook({ bestBid: 5000, bestAsk: null }) });
    expect(await u.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(u.cancelled).toEqual([]);
    expect(u.intents).toEqual([]);
    expect(u.c.offered(T)).toBe(0);
  });

  it('the own side that is given but not a price makes the book unreadable: refused no-price, nothing cancelled', async () => {
    const a = mineAt(1);
    for (const bestAsk of [Number.NaN, 0, 10_000, 50.5, '5010' as unknown as number, undefined as unknown as number]) {
      const t = setup({ position: 100, listed: [a.k], open: [a.r], book: goodBook({ bestBid: 5000, bestAsk }) });
      expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
      expect(t.cancelled).toEqual([]);
    }
  });

  it('a book that throws: refused no-price, nothing cancelled', async () => {
    const a = mineAt(1);
    const t = setup({ listed: [a.k], open: [a.r] }, { book: () => { throw new Error('x'); } });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(t.cancelled).toEqual([]);
  });
});

describe('an order improvedbroccoli did not place', () => {
  it('on the far side it blocks the Close: nothing cancelled, nothing sent, a line', async () => {
    const mine = mineAt(1);
    const outside = kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', yesPrice: 6500 });
    const t = setup({ listed: [mine.k, outside], open: [mine.r] });
    expect(await t.c.close(T)).toEqual({ kind: 'blocked' });
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines).toEqual(["close: an order improvedbroccoli didn't place closes this position too; cancel it on Kalshi's site, then close again"]);
    expectCleanLines(t.lines);
  });

  it('on the near side it does not block', async () => {
    const outsideNear = kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', bookSide: 'bid', yesPrice: 4000 });
    const t = setup({ position: 100, listed: [outsideNear] });
    expect((await t.c.close(T)).kind).toBe('placed');
    expect(t.cancelled).toEqual([]);
  });

  it('a row of the store that is not improvedbroccoli\'s (source kalshi) does not make the order improvedbroccoli\'s', async () => {
    const k = kalshiOrder();
    const t = setup({ listed: [k], open: [row({ source: 'kalshi' })] });
    expect(await t.c.close(T)).toEqual({ kind: 'blocked' });
    expect(t.cancelled).toEqual([]);
  });

  it('a row of another account is not improvedbroccoli\'s either', async () => {
    const t = setup({ listed: [kalshiOrder()], open: [row({ subaccount: 1 })] });
    expect(await t.c.close(T)).toEqual({ kind: 'blocked' });
  });

  it('with no store row at all, it blocks', async () => {
    const t = setup({ listed: [kalshiOrder()], open: [] });
    expect(await t.c.close(T)).toEqual({ kind: 'blocked' });
  });

  it('an order is improvedbroccoli\'s by client order ID in either case, or by order ID alone', async () => {
    const byCase = kalshiOrder({ clientOrderId: 'KEY-SECRET-1' });
    const a = setup({ listed: [byCase], open: [row({ orderKey: 'key-secret-1', orderId: undefined })] });
    expect((await a.c.close(T)).kind).toBe('placed');
    expect(a.cancelled).toEqual(['key-secret-1']);

    const byId = kalshiOrder({ clientOrderId: 'something-else', orderId: 'oid-secret-1' });
    const b = setup({ listed: [byId], open: [row({ orderKey: 'key-secret-1', orderId: 'oid-secret-1' })], vanishes: new Set(['key-secret-1']) });
    b.w.cancelAnswer.set('key-secret-1', { kind: 'not-confirmed' });
    expect((await b.c.close(T)).kind).toBe('placed');
    expect(b.cancelled).toEqual(['key-secret-1']);
  });
});

describe('a listed order whose store row ended canceled: Kalshi\'s list lagging', () => {
  const lagging = (over: Partial<CommittedOrder> = {}, getOrder?: OneActionCloseOptions['ledger']['getOrder']) => {
    const a = mineAt(1);
    const ended = row({ state: 'canceled', ...over });
    return {
      a,
      ledger: { openOrders: async () => [] as CommittedOrder[], getOrder: getOrder ?? (async (key: string) => (key === 'key-secret-1' ? ended : undefined)) },
    };
  };

  it('counts as improvedbroccoli\'s: not blocking, not cancelled again, waited for until it leaves the list, not offered', async () => {
    const { a, ledger } = lagging();
    let reads = 0;
    const t = setup(
      { listed: [a.k], closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }) },
      { ledger, restingOrders: async () => (++reads <= 3 ? [a.k] : []) },
    );
    const result = await t.c.close(T);
    expect(result.kind).toBe('placed');
    expect(t.cancelled).toEqual([]);
    expect(reads).toBe(4);
    expect(t.sleeps).toEqual([1_000, 1_000]);
    expect(t.intents).toHaveLength(1);
    expect(t.reads).toEqual([CLOSE_KEY]); // no read-back for it
    expect(t.c.offered(T)).toBe(0);
  });

  it('still listed after 10 s: refused cancels-not-confirmed, nothing sent, nothing cancelled', async () => {
    const { a, ledger } = lagging();
    const t = setup({ listed: [a.k] }, { ledger });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(0);
  });

  it('a row that is not improvedbroccoli\'s, not the market\'s, not canceled, or not this order is a stranger\'s: blocked', async () => {
    for (const over of [{ source: 'kalshi' as const }, { subaccount: 1 }, { ticker: T2 }, { state: 'executed' as const }, { state: 'accepted' as const }, { orderKey: 'key-secret-7', orderId: 'oid-secret-7' }]) {
      const { a, ledger } = lagging(over, async () => row({ state: 'canceled', ...over }));
      const t = setup({ listed: [a.k] }, { ledger });
      expect(await t.c.close(T)).toEqual({ kind: 'blocked' });
      expect(t.cancelled).toEqual([]);
    }
  });

  it('a store lookup that throws or has no such row: blocked', async () => {
    const a = mineAt(1);
    const throws = setup({ listed: [a.k] }, { ledger: { openOrders: async () => [], getOrder: async () => { throw new Error('x'); } } });
    expect(await throws.c.close(T)).toEqual({ kind: 'blocked' });
    const none = setup({ listed: [a.k] });
    expect(await none.c.close(T)).toEqual({ kind: 'blocked' });
  });
});

describe('a improvedbroccoli order in flight', () => {
  it('a store row open on the far side with no order ID refuses in-flight', async () => {
    const t = setup({ open: [row({ orderId: undefined, state: 'committed' })], listed: [] });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'in-flight' });
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
    expect(t.lines).toEqual(['close: a closing order of improvedbroccoli is still being placed; try again in a moment']);
  });

  it('a row with an order ID that Kalshi does not list yet refuses in-flight, even while another order is listed and would be cancelled', async () => {
    const listedOne = mineAt(1);
    const t = setup({ listed: [listedOne.k], open: [listedOne.r, row({ orderKey: 'key-secret-2', orderId: 'oid-secret-2' })] });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'in-flight' });
    expect(t.cancelled).toEqual([]);
  });

  it('an open order on the near side, or in another market, is not in flight for this Close', async () => {
    const t = setup({
      open: [row({ orderKey: 'near', bookSide: 'bid', orderId: undefined }), row({ orderKey: 'other', ticker: T2, orderId: undefined })],
    });
    expect((await t.c.close(T)).kind).toBe('placed');
  });

  it('a row of an order that is not improvedbroccoli\'s is not an order of improvedbroccoli\'s in flight', async () => {
    const t = setup({ open: [row({ source: 'kalshi', orderId: undefined })] });
    expect((await t.c.close(T)).kind).toBe('placed');
  });

  it('improvedbroccoli\'s own immediate close on the far side never rests, so it is not in flight', async () => {
    const t = setup({ open: [row({ orderKey: 'earlier-close', immediateClose: true, orderId: undefined, state: 'committed' })] });
    expect((await t.c.close(T)).kind).toBe('placed');
    expect(t.intents).toHaveLength(1);
  });
});

describe('the cancels and the wait for Kalshi\'s list', () => {
  it('improvedbroccoli\'s own far-side orders are cancelled through the gateway, in the list\'s order, then the close goes', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({ listed: [a.k, b.k], open: [a.r, b.r] });
    const result = await t.c.close(T);
    expect(result.kind).toBe('placed');
    expect(t.cancelled).toEqual(['key-secret-1', 'key-secret-2']);
    expect(t.intents).toHaveLength(1);
    expect(t.lines).toContain("close: 2 of improvedbroccoli's closing orders cancelled or ended");
    expectCleanLines(t.lines);
  });

  it('the close waits until Kalshi\'s list no longer shows the orders (gone in time)', async () => {
    const a = mineAt(1);
    // read 1 is the first look; reads 2 to 4 still show the order after the cancel (the list lags); read 5 does not
    let reads = 0;
    const lagging = setup(
      { listed: [a.k], open: [a.r], closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }) },
      { restingOrders: async () => (++reads <= 4 ? [a.k] : []) },
    );
    const result = await lagging.c.close(T);
    expect(result.kind).toBe('placed');
    expect(lagging.intents).toHaveLength(1);
    expect(reads).toBe(5);
    expect(lagging.sleeps).toEqual([1_000, 1_000, 1_000]);
  });

  it('an order still listed after 10 s: refused cancels-not-confirmed, nothing sent, what was read back kept', async () => {
    const a = mineAt(1);
    const t = setup({ listed: [a.k], open: [a.r], stays: new Set(['key-secret-1']) });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(1);
    expect(CLOSE_CANCEL_WAIT_MS).toBe(10_000);
    const waited = t.sleeps.reduce((s, n) => s + n, 0);
    expect(waited).toBeGreaterThanOrEqual(10_000);
    expect(waited).toBeLessThanOrEqual(11_000);
    expect(t.lines).toEqual(['close: the cancels were not confirmed in time; nothing was sent; 1 cancelled orders can be put back']);
    expectCleanLines(t.lines);
  });

  it('a cancel that is not answered canceled stops the cancelling: the others are not cancelled, nothing sent, nothing offered', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({
      listed: [a.k, b.k],
      open: [a.r, b.r],
      cancelAnswer: new Map<string, CancelResult>([['key-secret-1', { kind: 'not-confirmed' }]]),
      stays: new Set(['key-secret-1']),
    });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(t.cancelled).toEqual(['key-secret-1']);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(0); // the one asked is still resting; the other was never asked
    expect(t.calls.resting).toBe(2); // the first look and one look after (no wait: the refusal was certain)
  });

  it('a cancel that failed on the first of two, after one was cancelled earlier, keeps the cancelled one', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({
      listed: [a.k, b.k],
      open: [a.r, b.r],
      cancelAnswer: new Map<string, CancelResult>([['key-secret-2', { kind: 'not-confirmed' }]]),
      stays: new Set(['key-secret-2']),
    });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(t.cancelled).toEqual(['key-secret-1', 'key-secret-2']);
    expect(t.c.offered(T)).toBe(1);
    expect(t.intents).toEqual([]);
  });

  it('a cancel answered not-confirmed whose order is gone from the list is read back, and offered when it was cancelled', async () => {
    const a = mineAt(1);
    // Kalshi cancelled it though the answer was lost
    const t = setup({
      listed: [a.k],
      open: [a.r],
      place: { kind: 'refused', reason: 'slippage' },
      cancelAnswer: new Map<string, CancelResult>([['key-secret-1', { kind: 'not-confirmed' }]]),
      vanishes: new Set(['key-secret-1']),
    });
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'not-placed', putBack: 1 });
    expect(t.c.offered(T)).toBe(1);
    expect(t.reads).toContain('key-secret-1');
  });

  it('a cancel not answered canceled, the order gone, but its read-back unreadable: not confirmed, nothing sent', async () => {
    const a = mineAt(1);
    const t = setup({
      listed: [a.k],
      open: [a.r],
      cancelAnswer: new Map<string, CancelResult>([['key-secret-1', { kind: 'not-confirmed' }]]),
      vanishes: new Set(['key-secret-1']),
      unreadableBack: new Set(['key-secret-1']),
    });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(0);
  });

  it('a cancel not answered canceled, the order gone, but its read-back says it did not end (still resting): not confirmed', async () => {
    const a = mineAt(1);
    const t = setup({
      listed: [a.k],
      open: [a.r],
      cancelAnswer: new Map<string, CancelResult>([['key-secret-1', { kind: 'not-confirmed' }]]),
      vanishes: new Set(['key-secret-1']),
      ended: new Map([['key-secret-1', kalshiOrder({ status: 'resting' })]]),
    });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(t.intents).toEqual([]);
  });

  it('a cancel not answered canceled whose read-back says executed: it ended, so the Close goes on, and it is not offered', async () => {
    const a = mineAt(1);
    const t = setup({
      listed: [a.k],
      open: [a.r],
      place: { kind: 'refused', reason: 'slippage' },
      cancelAnswer: new Map<string, CancelResult>([['key-secret-1', { kind: 'not-confirmed' }]]),
      vanishes: new Set(['key-secret-1']),
      ended: new Map([['key-secret-1', kalshiOrder({ status: 'executed', fillCount: 100, remainingCount: 0 })]]),
    });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
  });

  it('a cancel that throws counts as not confirmed', async () => {
    const a = mineAt(1);
    const t = setup(
      { listed: [a.k], open: [a.r] },
      {
        gateway: {
          place: async () => ({ kind: 'refused', reason: 'stopped' }) as PlaceResult,
          cancel: async () => {
            throw new Error('x');
          },
        },
      },
    );
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
  });

  it('a list that can not be read during the wait is tried again, and one that never reads fails the wait', async () => {
    const a = mineAt(1);
    let reads = 0;
    const flaky = setup(
      { listed: [a.k], open: [a.r] },
      {
        restingOrders: async () => {
          reads++;
          if (reads === 1) return [a.k];
          if (reads <= 3) return undefined;
          return [];
        },
      },
    );
    expect((await flaky.c.close(T)).kind).toBe('placed');

    let n = 0;
    const never = setup(
      { listed: [a.k], open: [a.r] },
      { restingOrders: async () => (n++ === 0 ? [a.k] : undefined) },
    );
    expect(await never.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(never.intents).toEqual([]);
  });

  it('with no own order on the far side there is no cancel and no wait', async () => {
    const t = setup({ listed: [], closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }) });
    expect((await t.c.close(T)).kind).toBe('placed');
    expect(t.cancelled).toEqual([]);
    expect(t.calls.resting).toBe(1);
    expect(t.sleeps).toEqual([]);
    expect(t.calls.market).toBe(1); // no wait: the first reads are fresh
  });

  it('a stop while the cancels are made refuses stopped and sends nothing', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({ listed: [a.k, b.k], open: [a.r, b.r] });
    const stopper = setup(
      { listed: [a.k, b.k], open: [a.r, b.r] },
      {
        gateway: {
          place: async () => ({ kind: 'refused', reason: 'stopped' }) as PlaceResult,
          cancel: async (key: string) => {
            stopper.c.stop();
            stopper.cancelled.push(key);
            return { kind: 'canceled' } as CancelResult;
          },
        },
      },
    );
    expect(await stopper.c.close(T)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(stopper.cancelled).toEqual(['key-secret-1']);
    expect(stopper.intents).toEqual([]);
    expect(t.intents).toEqual([]);
  });
});

describe('the read-back of what was cancelled: what remains is offered', () => {
  it('an order that filled in part before it was cancelled is offered for what remained (its initial count less its fills)', async () => {
    const a = mineAt(1, { remainingCount: 100, initialCount: 200 });
    const t = setup({
      position: 100,
      listed: [a.k],
      open: [a.r],
      place: { kind: 'refused', reason: 'slippage' },
      ended: new Map([['key-secret-1', kalshiOrder({ status: 'canceled', fillCount: 100, remainingCount: 0, initialCount: 200 })]]),
    });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 1 });
    t.intents.length = 0;
    await t.c.putBack(T);
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 6100, count: 100, ...BACK }]);
  });

  it('an order that was filled whole (executed) is not offered; one canceled with nothing left is not offered either', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({
      listed: [a.k, b.k],
      open: [a.r, b.r],
      place: { kind: 'refused', reason: 'slippage' },
      ended: new Map([
        ['key-secret-1', kalshiOrder({ status: 'executed', fillCount: 100, remainingCount: 0 })],
        ['key-secret-2', kalshiOrder({ orderId: 'oid-secret-2', clientOrderId: 'key-secret-2', status: 'canceled', fillCount: 100, initialCount: 100, remainingCount: 0 })],
      ]),
    });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
  });

  it('a read-back that can not be read (answered canceled): not offered, a line, the Close goes on', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({
      listed: [a.k, b.k],
      open: [a.r, b.r],
      place: { kind: 'refused', reason: 'slippage' },
      unreadableBack: new Set(['key-secret-1']),
    });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 1 });
    expect(t.lines).toContain('close: 1 cancelled closing orders could not be read back and are not kept');
    expect(t.intents).toHaveLength(1);
    expectCleanLines(t.lines);
  });

  it('a read-back of another order, with a count that can not be used, or still resting is not used', async () => {
    const a = mineAt(1);
    const others = [
      kalshiOrder({ orderId: 'oid-secret-9', status: 'canceled' }),
      kalshiOrder({ status: 'canceled', initialCount: 100, fillCount: 101 }),
      kalshiOrder({ status: 'canceled', initialCount: 1.5 }),
      kalshiOrder({ status: 'resting' }),
    ];
    for (const seen of others) {
      const t = setup({ listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' }, ended: new Map([['key-secret-1', seen]]) });
      expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 0 });
    }
  });
});

describe('the size and the price come from fresh reads after the wait', () => {
  it('the close is sized from the position read again: a cancelled order that filled in the meantime made it smaller', async () => {
    const a = mineAt(1);
    const t = setup({ position: 300, positionAfterCancel: 200, listed: [a.k], open: [a.r], closeOrder: kalshiOrder({ status: 'executed', fillCount: 200 }) });
    await t.c.close(T);
    expect(t.intents[0]).toMatchObject({ action: 'sell', count: 200 });
  });

  it('a position that became flat after the cancels: nothing is sent, the offer is dropped', async () => {
    const a = mineAt(1);
    const t = setup({ position: 100, positionAfterCancel: 0, listed: [a.k], open: [a.r] });
    expect(await t.c.close(T)).toEqual(FLAT);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(0);
  });

  it('a position that became a fraction after the cancels: said, nothing sent, the offer kept', async () => {
    const a = mineAt(1);
    const t = setup({ position: 300, positionAfterCancel: 50, listed: [a.k], open: [a.r] });
    expect(await t.c.close(T)).toEqual({ kind: 'flat', fractionLeft: true });
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(1);
  });

  it('a position that can not be read again after the cancels: refused unreadable, nothing sent, the offer kept', async () => {
    const a = mineAt(1);
    let reads = 0;
    const t = setup(
      { listed: [a.k], open: [a.r] },
      { positions: async () => { if (++reads > 1) throw new Error('x'); return { markets: [{ ticker: T, position: 100 }], events: [] } as unknown as Positions; } },
    );
    expect(await t.c.close(T)).toEqual(UNREADABLE);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(1);
  });

  it('a position on the other side after the cancels is not closed: refused unreadable, the offer kept', async () => {
    const a = mineAt(1);
    const t = setup({ position: 100, positionAfterCancel: -100, listed: [a.k], open: [a.r] });
    expect(await t.c.close(T)).toEqual(UNREADABLE);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(1);
  });

  it('the market is read again after the cancels: a grid that can no longer be read is no price, the offer kept', async () => {
    const a = mineAt(1);
    let reads = 0;
    const t = setup(
      { listed: [a.k], open: [a.r] },
      { market: async () => market({ priceRanges: (++reads === 1 ? EVERY_UNIT : null) as unknown as Market['priceRanges'] }) },
    );
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(reads).toBe(2);
    expect(t.cancelled).toEqual(['key-secret-1']);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(1);
    expect(t.lines.at(-1)).toBe('close: no price to close at; nothing was sent');
  });

  it('the price comes from the grid read again after the cancels, not the first read\'s', async () => {
    const a = mineAt(1);
    let reads = 0;
    const t = setup({ listed: [a.k], open: [a.r] }, { market: async () => market({ priceRanges: ++reads === 1 ? EVERY_UNIT : LINEAR_CENT }) });
    await t.c.close(T);
    expect(reads).toBe(2);
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 4700, count: 100, close: true }]);
  });

  it('the price comes from the book read again after the cancels (step 8), not the first read\'s (step 4)', async () => {
    // with an order cancelled and with none: the best bid is 5000 at step 4 and 4900 by step 8, on the every-unit grid
    for (const withCancel of [true, false]) {
      const a = mineAt(1);
      let reads = 0;
      const t = setup(withCancel ? { listed: [a.k], open: [a.r] } : {}, { book: () => goodBook({ bestBid: ++reads === 1 ? 5000 : 4900 }) });
      expect(await t.c.close(T)).toMatchObject({ kind: 'placed' });
      expect(reads).toBe(2);
      expect(t.cancelled).toEqual(withCancel ? ['key-secret-1'] : []);
      expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 4897, count: 100, close: true }]);
    }
  });

  it('a last trade that moved away between the reads changes nothing: no centre is looked at', async () => {
    const a = mineAt(1);
    let reads = 0;
    const t = setup(
      { listed: [a.k], open: [a.r], book: goodBook({ bestBid: 5000, bestAsk: null }) },
      { market: async () => market({ lastPrice: ++reads === 1 ? 5000 : 4000 }) },
    );
    expect(await t.c.close(T)).toMatchObject({ kind: 'placed' });
    expect(reads).toBe(2);
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 4997, count: 100, close: true }]);
  });

  it('the market read again that can not be read, is not the one asked for, or is no longer active: refused, the offer kept', async () => {
    const a = mineAt(1);
    const seconds: Array<[() => Promise<Market>, 'no-price' | 'not-active']> = [
      [async () => { throw new Error('x'); }, 'no-price'],
      [async () => market({ ticker: T2 }), 'no-price'],
      [async () => market({ status: 'closed' }), 'not-active'],
    ];
    for (const [second, reason] of seconds) {
      let n = 0;
      const t = setup({ listed: [a.k], open: [a.r] }, { market: async () => (++n === 1 ? market() : second()) });
      expect(await t.c.close(T)).toEqual({ kind: 'refused', reason });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(1);
    }
  });

  it('a book that lost its price during the wait: refused no-price, the offer kept', async () => {
    const a = mineAt(1);
    const t: ReturnType<typeof setup> = setup(
      { listed: [a.k], open: [a.r] },
      { book: () => (t.cancelled.length > 0 ? goodBook({ bestBid: null }) : goodBook()) },
    );
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(t.c.offered(T)).toBe(1);
    expect(t.lines.at(-1)).toBe('close: no price to close at; nothing was sent');
  });
});

describe('the close: its side, action, price (the slippage limit) and count', () => {
  it('a YES position is closed by a YES sell 3 grid steps under the best bid, with the one press and nothing else', async () => {
    const t = setup({ position: 300, book: goodBook({ bestBid: 5000, bestAsk: 5010 }) });
    const result = await t.c.close(T);
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 4997, count: 300, close: true }]);
    expect(result).toMatchObject({ kind: 'placed', orderKey: CLOSE_KEY });
  });

  it('a NO position is closed by a YES buy 3 grid steps over the best ask', async () => {
    const t = setup({ position: -200, book: goodBook({ bestBid: 5000, bestAsk: 5010 }) });
    await t.c.close(T);
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5013, count: 200, close: true }]);
  });

  it('a wide spread changes nothing: the limit counts from the best opposite price, with no centre', async () => {
    const t = setup({ position: 100, book: goodBook({ bestBid: 4500, bestAsk: 5500 }) });
    await t.c.close(T);
    expect(t.intents[0]).toMatchObject({ action: 'sell', price: 4497 });
    const u = setup({ position: -100, book: goodBook({ bestBid: 4500, bestAsk: 5500 }) });
    await u.c.close(T);
    expect(u.intents[0]).toMatchObject({ action: 'buy', price: 5503 });
  });

  it('on a linear-cent grid the limit is 3 cents through: a 5000 bid gives 4700, a 5000 ask 5300', async () => {
    const t = setup({ position: 100, priceRanges: LINEAR_CENT, book: goodBook({ bestBid: 5000, bestAsk: 5100 }) });
    expect(await t.c.close(T)).toMatchObject({ kind: 'placed' });
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 4700, count: 100, close: true }]);
    const u = setup({ position: -100, priceRanges: LINEAR_CENT, book: goodBook({ bestBid: 4900, bestAsk: 5000 }) });
    await u.c.close(T);
    expect(u.intents).toEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5300, count: 100, close: true }]);
  });

  it('on a tapered deci-cent grid each range\'s own step counts, across a range\'s end too', async () => {
    const cases: Array<[number, number | null, number | null, number]> = [
      // position, best bid, best ask, the close's price
      [100, 5000, 5100, 4700], // the cent range: 3 cents under
      [100, 1000, 1100, 970], // at 10 cents: 3 tenths of a cent under
      [100, 1100, 1200, 980], // one cent down to 10 cents, then 2 tenths
      [-100, 8900, 9000, 9030], // at 90 cents: 3 tenths of a cent over
      [-100, 8800, 8900, 9020], // one cent up to 90 cents, then 2 tenths
    ];
    for (const [position, bestBid, bestAsk, price] of cases) {
      const t = setup({ position, priceRanges: TAPERED_DECI_CENT, book: goodBook({ bestBid, bestAsk }) });
      await t.c.close(T);
      expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: position > 0 ? 'sell' : 'buy', price, count: 100, close: true }]);
    }
  });

  it('near the grid\'s end the limit is fewer ticks, never past 1 or 9999', async () => {
    const t = setup({ position: 100, priceRanges: LINEAR_CENT, book: goodBook({ bestBid: 200, bestAsk: 300 }) });
    await t.c.close(T);
    expect(t.intents[0]).toMatchObject({ action: 'sell', price: 100 });
    const u = setup({ position: -100, book: goodBook({ bestBid: 9990, bestAsk: 9998 }) });
    await u.c.close(T);
    expect(u.intents[0]).toMatchObject({ action: 'buy', price: 9999 });
  });

  it('no last trade and the owner\'s own side empty still prices it: the limit needs no centre', async () => {
    for (const lastPrice of [null, 0, 5000, 4000]) {
      const ask = setup({ position: 100, lastPrice, book: goodBook({ bestBid: 5000, bestAsk: null }) });
      expect(await ask.c.close(T)).toMatchObject({ kind: 'placed' });
      expect(ask.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 4997, count: 100, close: true }]);
      expect(ask.intents[0]).not.toHaveProperty('extraPress'); // one press of Close sends it: the gateway needs no press (fluffyfiesta's decision 15, cut 1)

      const bid = setup({ position: -100, lastPrice, book: goodBook({ bestBid: null, bestAsk: 5010 }) });
      expect(await bid.c.close(T)).toMatchObject({ kind: 'placed' });
      expect(bid.intents).toEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5013, count: 100, close: true }]);
    }
  });

  it('the opposing side empty: refused no-price, nothing sent', async () => {
    const t = setup({ position: 100, book: goodBook({ bestBid: null, bestAsk: 5010 }) });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(t.intents).toEqual([]);
    const b = setup({ position: -100, book: goodBook({ bestBid: 5000, bestAsk: null }) });
    expect(await b.c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
  });

  it('a book that can not be read (none, or a throw): refused no-price', async () => {
    expect(await setup({ book: undefined }).c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(await setup({}, { book: () => { throw new Error('x'); } }).c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
    expect(await setup({ book: goodBook({ bestBid: Number.NaN }) }).c.close(T)).toEqual({ kind: 'refused', reason: 'no-price' });
  });

  it('a fractional position: the whole contracts are closed, the fraction is said once the close is placed, and the answer says a fraction is left', async () => {
    const t = setup({ position: 250, afterPosition: 50, closeOrder: kalshiOrder({ status: 'executed', fillCount: 200, remainingCount: 0, initialCount: 200 }) });
    const result = await t.c.close(T);
    expect(t.intents[0]).toMatchObject({ count: 200 });
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: 200, left: 50, fractionLeft: true, putBack: 0 });
    expect(t.lines).toContain("close: 0.5 of a contract is left; close it on Kalshi's site");
    expectCleanLines(t.lines);
  });

  it('a fractional position whose close is not placed does not say the fraction', async () => {
    const t = setup({ position: 250, place: { kind: 'refused', reason: 'slippage' } });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed' });
    expect(t.lines.filter((l) => l.includes('left'))).toEqual([]);
  });

  it('a whole position leaves no fraction', async () => {
    const t = setup({ position: 200, afterPosition: 0, closeOrder: kalshiOrder({ status: 'executed', fillCount: 200 }) });
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'placed', fractionLeft: false });
    expect(t.lines.filter((l) => l.includes('left'))).toEqual([]);
  });
});

describe('the answer', () => {
  it('not placed: refused by the gateway keeps the cancelled orders as an offer, and says so', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({ listed: [a.k, b.k], open: [a.r, b.r], place: { kind: 'refused', reason: 'slippage' } });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'not-placed', result: { kind: 'refused', reason: 'slippage' }, putBack: 2 });
    expect(t.c.offered(T)).toBe(2);
    expect(t.lines.at(-1)).toBe('close: the close was not placed; 2 cancelled closing orders can be put back');
    expectCleanLines(t.lines);
  });

  it('not placed by Kalshi (not-placed) is the same, with nothing to put back when nothing was cancelled', async () => {
    const t = setup({ place: { kind: 'not-placed', orderKey: CLOSE_KEY, code: 'x' } });
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'not-placed', putBack: 0 });
    expect(t.lines.at(-1)).toBe('close: the close was not placed');
  });

  it('an unknown outcome is not placed too, with a line to check the position before putting back', async () => {
    const a = mineAt(1);
    const t = setup({ listed: [a.k], open: [a.r], place: { kind: 'unknown', orderKey: CLOSE_KEY } });
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'not-placed', putBack: 1 });
    expect(t.lines.at(-1)).toBe("close: the close's outcome is not known; check the position before putting 1 cancelled closing orders back");
    expectCleanLines(t.lines);
  });

  it('a gateway that throws or answers with nothing counts as unknown', async () => {
    const a = setup({}, { gateway: { place: async () => { throw new Error('x'); }, cancel: async () => ({ kind: 'canceled' }) as CancelResult } });
    expect(await a.c.close(T)).toMatchObject({ kind: 'not-placed', result: { kind: 'unknown' } });
    const b = setup({}, { gateway: { place: async () => undefined as unknown as PlaceResult, cancel: async () => ({ kind: 'canceled' }) as CancelResult } });
    expect(await b.c.close(T)).toMatchObject({ kind: 'not-placed', result: { kind: 'unknown' } });
  });

  it('placed and filled: the order is read back by its key in its market, the position again, and the offer is dropped', async () => {
    const a = mineAt(1);
    const t = setup({
      position: 200,
      listed: [a.k],
      open: [a.r],
      afterPosition: 0,
      closeOrder: kalshiOrder({ status: 'executed', fillCount: 200, remainingCount: 0, initialCount: 200 }),
    });
    const result = await t.c.close(T);
    expect(t.reads).toContain(CLOSE_KEY);
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: 200, left: 0, fractionLeft: false, putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines.at(-1)).toBe('close: the close filled the whole position');
    expectCleanLines(t.lines);
  });

  it('placed and partly filled: the counts are said, and the offer is dropped', async () => {
    const a = mineAt(1);
    const t = setup({
      position: 300,
      listed: [a.k],
      open: [a.r],
      afterPosition: 100,
      closeOrder: kalshiOrder({ status: 'canceled', fillCount: 200, remainingCount: 0, initialCount: 300 }),
    });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: 200, left: 100, fractionLeft: false, putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines.at(-1)).toBe('close: the close filled 2 contracts; 1 left');
    expectCleanLines(t.lines);
  });

  it('placed but filled nothing and the position unchanged: the offer is kept, its size is reported, and the line says so', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({
      position: 200,
      listed: [a.k, b.k],
      open: [a.r, b.r],
      afterPosition: 200,
      closeOrder: kalshiOrder({ status: 'canceled', fillCount: 0, remainingCount: 0, initialCount: 200 }),
    });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: 0, left: 200, fractionLeft: false, putBack: 2 });
    expect(t.c.offered(T)).toBe(2);
    expect(t.lines.at(-1)).toBe('close: the close filled nothing; 2 cancelled closing orders can be put back');
    expectCleanLines(t.lines);
  });

  it('placed, filled nothing, but the position changed: something filled, so the offer is dropped', async () => {
    const a = mineAt(1);
    const t = setup({
      position: 200,
      listed: [a.k],
      open: [a.r],
      afterPosition: 100,
      closeOrder: kalshiOrder({ status: 'canceled', fillCount: 0, remainingCount: 0, initialCount: 200 }),
    });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: 0, left: 100, fractionLeft: false, putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines.at(-1)).toBe('close: the close filled nothing, but the position changed; the cancelled closing orders were dropped');
  });

  it('placed, filled nothing, and the same size on the other side: the signed position changed, so the offer is dropped', async () => {
    const a = mineAt(1);
    const t = setup({
      position: 200,
      listed: [a.k],
      open: [a.r],
      afterPosition: -200,
      closeOrder: kalshiOrder({ status: 'canceled', fillCount: 0, remainingCount: 0, initialCount: 200 }),
    });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: 0, left: 200, fractionLeft: false, putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines.at(-1)).toBe('close: the close filled nothing, but the position changed; the cancelled closing orders were dropped');
    expect(await t.c.putBack(T)).toEqual({ kind: 'none' });
  });

  it('the signed comparison is against the position the close was sized from (the one read after the cancels), not the first read', async () => {
    const a = mineAt(1);
    const t = setup({
      position: 300,
      positionAfterCancel: 200,
      listed: [a.k],
      open: [a.r],
      afterPosition: 200,
      closeOrder: kalshiOrder({ status: 'canceled', fillCount: 0, remainingCount: 0, initialCount: 200 }),
    });
    expect(await t.c.close(T)).toMatchObject({ kind: 'placed', filled: 0, left: 200, putBack: 1 });
    expect(t.c.offered(T)).toBe(1);
  });

  it('placed, filled nothing, but the position can not be read again: the offer is dropped', async () => {
    const a = mineAt(1);
    let reads = 0;
    const t = setup(
      { position: 200, listed: [a.k], open: [a.r], closeOrder: kalshiOrder({ status: 'canceled', fillCount: 0, remainingCount: 0, initialCount: 200 }) },
      { positions: async () => { if (++reads > 2) throw new Error('x'); return { markets: [{ ticker: T, position: 200 }], events: [] } as unknown as Positions; } },
    );
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: 0, left: undefined, fractionLeft: false, putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines.at(-1)).toBe('close: the close filled nothing, but the position could not be read again; the cancelled closing orders were dropped');
  });

  it('the order read back that can not be read: filled is undefined, the offer is not kept (a fill is not ruled out)', async () => {
    const a = mineAt(1);
    const t = setup({ position: 100, listed: [a.k], open: [a.r], afterPosition: 100, closeOrder: undefined });
    const result = await t.c.close(T);
    expect(result).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: undefined, left: 100, fractionLeft: false, putBack: 0 });
    expect(t.calls.readOrder).toBe(CLOSE_READBACK_TRIES);
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines.at(-1)).toBe('close: the close was placed; its fills could not be read');
  });

  it('an order still resting at the last read has no fill count to give', async () => {
    const t = setup({ closeOrder: kalshiOrder({ status: 'resting', fillCount: 100 }) });
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'placed', filled: undefined });
  });

  it('the read-back waits a second between tries while the order rests, then takes the settled one', async () => {
    let n = 0;
    const readOrder = async () => (++n < 3 ? kalshiOrder({ status: 'resting' }) : kalshiOrder({ status: 'executed', fillCount: 100 }));
    const t = setup({ position: 100, afterPosition: 0 }, { readOrder });
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'placed', filled: 100, left: 0 });
    expect(n).toBe(3);
    expect(t.sleeps.filter((ms) => ms === 1_000).length).toBe(2);
  });

  it('a stop during the read-back ends it: filled is undefined, the offer is dropped', async () => {
    const a = mineAt(1);
    const t: ReturnType<typeof setup> = setup(
      { position: 100, listed: [a.k], open: [a.r], closeOrder: kalshiOrder({ status: 'resting' }) },
      {
        sleep: async () => {
          t.c.stop();
        },
      },
    );
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'placed', filled: undefined, left: undefined, putBack: 0 });
    expect(t.calls.readOrder).toBe(1);
    expect(t.c.offered(T)).toBe(0);
  });

  it('a position that can not be read again leaves `left` undefined; a read that throws too', async () => {
    const closeOrder = kalshiOrder({ status: 'executed', fillCount: 100 });
    let reads = 0;
    const a = setup({ closeOrder }, { positions: async () => { if (++reads > 1) throw new Error('x'); return { markets: [{ ticker: T, position: 100 }], events: [] } as unknown as Positions; } });
    expect(await a.c.close(T)).toMatchObject({ kind: 'placed', filled: 100, left: undefined });
    // after the place the portfolio never catches up (the fill floor moved on)
    const c: ReturnType<typeof setup> = setup({ closeOrder }, { lastFillMs: () => (c.intents.length > 0 ? FLOOR + 10_000_000 : FLOOR) });
    expect(await c.c.close(T)).toMatchObject({ kind: 'placed', filled: 100, left: undefined });
  });

  it('a log that throws never throws out of a Close', async () => {
    const t = setup({ position: 50 }, { log: () => { throw new Error('x'); } });
    expect(await t.c.close(T)).toEqual({ kind: 'flat', fractionLeft: true });
  });
});

describe('putBack', () => {
  async function failedClose() {
    const a = mineAt(1, { bookSide: 'ask', yesPrice: 6100, remainingCount: 100 });
    const b = mineAt(2, { bookSide: 'ask', yesPrice: 6200, remainingCount: 200 });
    const t = setup({ position: 300, listed: [a.k, b.k], open: [a.r, b.r], place: { kind: 'refused', reason: 'slippage' } });
    const result = await t.c.close(T);
    expect(result).toMatchObject({ kind: 'not-placed', putBack: 2 });
    t.intents.length = 0;
    return t;
  }

  const placedAgain: PlaceResult = { kind: 'placed', orderKey: 'again-secret', orderId: 'again-oid' };

  it('places each kept order again in YES terms, one after another, with no close and no press, and drops what was placed', async () => {
    const t = await failedClose();
    let inside = 0;
    let overlapped = false;
    t.w.placeFn = async () => {
      if (inside++ > 0) overlapped = true;
      await Promise.resolve();
      inside--;
      return placedAgain;
    };
    const result = await t.c.putBack(T);
    expect(result).toEqual({ kind: 'done', results: [placedAgain, placedAgain], dropped: 0 });
    expect(t.intents).toEqual([
      { ticker: T, side: 'yes', action: 'sell', price: 6100, count: 100, ...BACK },
      { ticker: T, side: 'yes', action: 'sell', price: 6200, count: 200, ...BACK },
    ]);
    for (const intent of t.intents) {
      expect(intent).not.toHaveProperty('close');
      expect(intent).not.toHaveProperty('extraPress');
    }
    expect(overlapped).toBe(false);
    expect(t.c.offered(T)).toBe(0);
    expect(await t.c.putBack(T)).toEqual({ kind: 'none' });
    expect(t.lines.at(-1)).toBe('close: 2 of 2 orders put back');
    expect(t.watched.length).toBeGreaterThan(1); // the book is watched for the put-back too
    expectCleanLines(t.lines);
  });

  it('a NO position\'s kept bids go back as YES buys', async () => {
    const a = mineAt(1, { bookSide: 'bid', yesPrice: 3900, remainingCount: 100 });
    const t = setup({ position: -100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
    await t.c.close(T);
    t.intents.length = 0;
    await t.c.putBack(T);
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'buy', price: 3900, count: 100, ...BACK }]);
  });

  it('an offer whose answer was refused or not placed is kept, still offered, and put back again later; placed or unknown are dropped', async () => {
    const t = await failedClose();
    const answers: PlaceResult[] = [{ kind: 'refused', reason: 'never-flip' }, { kind: 'unknown', orderKey: 'u-secret' }];
    let i = 0;
    t.w.placeFn = () => answers[i++] as PlaceResult;
    const result = await t.c.putBack(T);
    expect(result).toEqual({ kind: 'done', results: answers, dropped: 0 });
    expect(t.c.offered(T)).toBe(1); // the refused one
    expect(t.lines.at(-1)).toBe('close: 0 of 2 orders put back');

    t.intents.length = 0;
    t.w.placeFn = () => placedAgain;
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 6100, count: 100, ...BACK }]);
    expect(t.c.offered(T)).toBe(0);

    const u = await failedClose();
    u.w.placeFn = () => ({ kind: 'not-placed', orderKey: 'n-secret', code: 'x' });
    await u.c.putBack(T);
    expect(u.c.offered(T)).toBe(2);
  });

  it('nothing kept: none; and a market with no offer is none', async () => {
    const t = setup();
    expect(await t.c.putBack(T)).toEqual({ kind: 'none' });
    const failed = await failedClose();
    expect(await failed.c.putBack(T2)).toEqual({ kind: 'none' });
    expect(failed.c.offered(T)).toBe(2);
  });

  it('a Close that fills drops the offer; a later putBack has nothing', async () => {
    const a = mineAt(1);
    const t = setup({ position: 100, listed: [a.k], open: [a.r], afterPosition: 0, closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }) });
    await t.c.close(T);
    expect(t.c.offered(T)).toBe(0);
    expect(await t.c.putBack(T)).toEqual({ kind: 'none' });
  });

  it('the busy flag is shared: a putBack while a Close runs is refused busy (the offer kept), and a Close while a putBack runs is refused busy', async () => {
    let free: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      free = resolve;
    });
    let block = false;
    const a = mineAt(1);
    const t = setup(
      { position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
      { market: async () => { if (block) await gate; return market(); } },
    );
    await t.c.close(T);
    expect(t.c.offered(T)).toBe(1);
    block = true;
    const running = t.c.close(T);
    expect(await t.c.putBack(T)).toEqual({ kind: 'refused', reason: 'busy' });
    expect(t.c.offered(T)).toBe(1);
    free();
    await running;
    block = false;

    // the other way: a put-back that is waiting on the gateway
    let release: () => void = () => {};
    const placing = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.intents.length = 0;
    t.w.placeFn = async () => {
      await placing;
      return placedAgain;
    };
    const putting = t.c.putBack(T);
    await vi.waitFor(() => expect(t.intents.length).toBe(1));
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'busy' });
    release();
    expect(await putting).toMatchObject({ kind: 'done' });
    // and both are accepted again
    t.w.position = 0;
    expect(await t.c.close(T)).toEqual(FLAT);
  });

  it('a gateway that throws on a put back counts that order as unknown, and the rest still go', async () => {
    const a = mineAt(1);
    const b = mineAt(2);
    const t = setup({ position: 200, listed: [a.k, b.k], open: [a.r, b.r], place: { kind: 'refused', reason: 'slippage' } });
    await t.c.close(T);
    let calls = 0;
    t.w.placeFn = () => {
      if (++calls === 1) throw new Error('x');
      return placedAgain;
    };
    const result = await t.c.putBack(T);
    expect(result).toMatchObject({ kind: 'done' });
    expect((result as { results: PlaceResult[] }).results.map((r) => r.kind)).toEqual(['unknown', 'placed']);
  });

  it('offers from two failed Closes of one market add up, and a later fill drops all of them', async () => {
    const a = mineAt(1);
    const t = setup({ position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
    await t.c.close(T);
    expect(t.c.offered(T)).toBe(1);
    t.w.listed = [mineAt(2).k];
    t.w.open = [mineAt(2).r];
    await t.c.close(T);
    expect(t.c.offered(T)).toBe(2);
    t.w.open = [];
    t.w.place = { kind: 'placed', orderKey: CLOSE_KEY, orderId: 'close-secret-oid' };
    t.w.closeOrder = kalshiOrder({ status: 'executed', fillCount: 100 });
    t.w.afterPosition = 0;
    t.w.sent = false; // the position reads 100 until the close is sent, then 0
    const third = await t.c.close(T);
    expect(third).toMatchObject({ kind: 'placed', filled: 100 });
    expect(t.c.offered(T)).toBe(0);
  });

  describe('it never opens or flips a position', () => {
    it('from flat every offer is dropped, nothing is placed, and the answer counts them', async () => {
      const t = await failedClose();
      t.w.position = 0;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 2 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines.at(-1)).toBe('close: 2 cancelled closing orders did not fit the position and were dropped');
      expectCleanLines(t.lines);
    });

    it('against a NO position an ask is dropped (it is on the near side), and a bid is placed', async () => {
      const t = await failedClose(); // two asks kept
      t.w.position = -300;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 2 });
      expect(t.intents).toEqual([]);

      const a = mineAt(1, { bookSide: 'bid', yesPrice: 3900, remainingCount: 100 });
      const u = setup({ position: -100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
      await u.c.close(T);
      u.intents.length = 0;
      u.w.position = 100; // now a YES position: the kept bid is on the near side
      expect(await u.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 1 });
      expect(u.intents).toEqual([]);
    });

    it('against a smaller position only what fits is placed, in order', async () => {
      const t = await failedClose(); // 100 then 200
      t.w.position = 200;
      t.w.placeFn = () => placedAgain;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 1 });
      expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 6100, count: 100, ...BACK }]);
      expect(t.c.offered(T)).toBe(0);
    });

    it('the far-side orders Kalshi lists count against the position, improvedbroccoli\'s or not', async () => {
      const t = await failedClose(); // 100 then 200, position 300
      t.w.listed = [kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', remainingCount: 250, initialCount: 250 })];
      t.w.placeFn = () => placedAgain;
      // 250 listed: 100 would make 350 over 300, and 200 too
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 2 });
      expect(t.intents).toEqual([]);

      // a near-side order listed does not count
      const u = await failedClose();
      u.w.listed = [kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', bookSide: 'bid', remainingCount: 250 })];
      u.w.placeFn = () => placedAgain;
      expect(await u.c.putBack(T)).toMatchObject({ kind: 'done', dropped: 0 });
      expect(u.intents).toHaveLength(2);
    });

    it('improvedbroccoli\'s far-side orders in flight count, an immediate close among them at its full count (as the gateway\'s never-flip counts it); a listed one counted once', async () => {
      const t = await failedClose(); // 100 then 200, position 300
      t.w.open = [row({ orderKey: 'in-flight', orderId: undefined, state: 'committed', count: 150, largestCount: 150 })];
      t.w.placeFn = () => placedAgain;
      // 150 in flight: 100 fits (250), 200 fits Kalshi's listed orders and the 100 placed (300) but not with the 150 in flight (450): kept, stopped
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
      expect(t.c.offered(T)).toBe(1);

      const u = await failedClose();
      u.w.open = [row({ orderKey: 'imm', orderId: undefined, state: 'committed', immediateClose: true, count: 300, largestCount: 300 })];
      u.w.placeFn = () => placedAgain;
      // an immediate close of 300 in flight counts 300: neither 100 nor 200 would fit with it, but both fit without it: nothing is dropped
      expect(await u.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 0 });
      expect(u.intents).toEqual([]);
      expect(u.c.offered(T)).toBe(2);

      const w = await failedClose();
      w.w.open = [row({ orderKey: 'imm', orderId: undefined, state: 'committed', immediateClose: true, count: 100, largestCount: 100 })];
      w.w.placeFn = () => placedAgain;
      // 100 in flight: 100 fits (200), 200 does not with it (400) but fits without it: kept
      expect(await w.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
      expect(w.c.offered(T)).toBe(1);

      const v = await failedClose();
      const listedOne = mineAt(5, { remainingCount: 100 });
      v.w.listed = [listedOne.k];
      v.w.open = [listedOne.r]; // listed and stored: counted once, as 100
      v.w.placeFn = () => placedAgain;
      expect(await v.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 1 }); // 100 + 100 fits, +200 does not
    });

    it('an offer that fits Kalshi\'s listed orders but not those in flight stops the put-back, kept, with a line; it goes once they end', async () => {
      const t = await failedClose(); // 100 then 200, position 300
      t.w.open = [row({ orderKey: 'in-flight', orderId: undefined, state: 'committed', count: 250, largestCount: 250 })];
      t.w.placeFn = () => placedAgain;
      // 100 fits Kalshi's list (0 listed), but not with 250 in flight (350): kept, nothing placed, the second not tried either
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 0 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(2);
      expect(t.lines.at(-1)).toBe('close: a closing order of improvedbroccoli is still being placed; the cancelled closing orders are kept; try again in a moment');
      expectCleanLines(t.lines);
      // the order in flight ended: both go
      t.w.open = [];
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain, placedAgain], dropped: 0 });
      expect(t.c.offered(T)).toBe(0);
    });

    it('an offer that does not fit even Kalshi\'s listed orders is still dropped, whatever is in flight', async () => {
      const t = await failedClose(); // 100 then 200, position 300
      t.w.listed = [kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', remainingCount: 250, initialCount: 250 })];
      t.w.open = [row({ orderKey: 'in-flight', orderId: undefined, state: 'committed', count: 50, largestCount: 50 })];
      t.w.placeFn = () => placedAgain;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 2 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
    });

    it('only rows of improvedbroccoli\'s count as in flight: another source\'s open row does not', async () => {
      const t = await failedClose(); // 100 then 200, position 300
      t.w.open = [row({ orderKey: 'not-ours', source: 'kalshi', orderId: undefined, state: 'committed', count: 300, largestCount: 300 })];
      t.w.placeFn = () => placedAgain;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain, placedAgain], dropped: 0 });
      expect(t.c.offered(T)).toBe(0);
    });

    it('an offer is put back in whole contracts only: a fraction is rounded down, and an offer of less than a contract is dropped', async () => {
      const small = mineAt(1, { remainingCount: 60 });
      const a = setup({ position: 100, listed: [small.k], open: [small.r], place: { kind: 'refused', reason: 'slippage' } });
      await a.c.close(T);
      expect(a.c.offered(T)).toBe(1); // 0.6 of a contract is kept
      a.intents.length = 0;
      a.w.placeFn = () => placedAgain;
      expect(await a.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 1 });
      expect(a.intents).toEqual([]);
      expect(a.c.offered(T)).toBe(0);
      expect(a.lines.at(-1)).toBe('close: 1 cancelled closing orders did not fit the position and were dropped');

      const big = mineAt(1, { remainingCount: 160 });
      const b = setup({ position: 200, listed: [big.k], open: [big.r], place: { kind: 'refused', reason: 'slippage' } });
      await b.c.close(T);
      b.intents.length = 0;
      b.w.placeFn = () => placedAgain;
      expect(await b.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
      expect(b.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 6100, count: 100, ...BACK }]);
      expect(b.c.offered(T)).toBe(0);
    });

    it('the offers placed so far in the put-back count: a refused one does not, an unknown one does', async () => {
      const a = mineAt(1, { remainingCount: 200 });
      const b = mineAt(2, { remainingCount: 200 });
      const t = setup({ position: 300, listed: [a.k, b.k], open: [a.r, b.r], place: { kind: 'refused', reason: 'slippage' } });
      await t.c.close(T);
      t.intents.length = 0;
      t.w.placeFn = () => ({ kind: 'refused', reason: 'never-flip' });
      // the first is refused (not counted), so the second fits too
      expect(await t.c.putBack(T)).toMatchObject({ kind: 'done', dropped: 0 });
      expect(t.intents).toHaveLength(2);

      const u = setup({ position: 300, listed: [a.k, b.k], open: [a.r, b.r], place: { kind: 'refused', reason: 'slippage' } });
      await u.c.close(T);
      u.intents.length = 0;
      u.w.placeFn = () => ({ kind: 'unknown', orderKey: 'u-secret' });
      // the first may be placed (200), so the second (400) does not fit
      expect(await u.c.putBack(T)).toMatchObject({ kind: 'done', dropped: 1 });
      expect(u.intents).toHaveLength(1);
    });

    it('after a close of unknown outcome where the position went flat, the offers are dropped', async () => {
      const a = mineAt(1);
      const t = setup({ position: 100, afterPosition: 0, listed: [a.k], open: [a.r], place: { kind: 'unknown', orderKey: CLOSE_KEY } });
      expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 1 });
      t.intents.length = 0;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 1 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
    });

    it('the Close\'s own reads come first: unreadable ones refuse, the offer kept, and nothing is placed', async () => {
      const t = await failedClose();
      t.w.asOf = FLOOR + 999; // the portfolio has not caught up
      expect(await t.c.putBack(T)).toEqual(UNREADABLE);
      t.w.asOf = FLOOR + 1_000;
      t.w.listed = undefined;
      expect(await t.c.putBack(T)).toEqual(UNREADABLE);
      t.w.listed = [];
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(2);
      // readable again: the offers go
      expect(await t.c.putBack(T)).toMatchObject({ kind: 'done', dropped: 0 });
      expect(t.intents).toHaveLength(2);
    });

    it('each read that fails (market, positions, store, fill floor, a count that can not be added up) refuses the put-back unreadable, the offer kept', async () => {
      const breaks: Array<(w: ReturnType<typeof setup>['w']) => void> = [
        (w) => { w.marketFails = true; },
        (w) => { w.positionsFail = true; },
        (w) => { w.openFails = true; },
        (w) => { w.floor = 'throws'; },
        (w) => { w.open = [row({ orderKey: 'odd', orderId: undefined, state: 'committed', count: 1.5, largestCount: 1.5 })]; },
        (w) => { w.open = [null as unknown as CommittedOrder]; },
      ];
      for (const breakIt of breaks) {
        const t = await failedClose();
        breakIt(t.w);
        expect(await t.c.putBack(T)).toEqual(UNREADABLE);
        expect(t.intents).toEqual([]);
        expect(t.c.offered(T)).toBe(2);
      }
    });

    it('a book that can not be watched refuses the put-back unreadable, the offer kept', async () => {
      const a = mineAt(1);
      let fail = false;
      const t = setup(
        { position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
        { watchBook: () => { if (fail) throw new Error('x'); return () => {}; } },
      );
      await t.c.close(T);
      fail = true;
      t.intents.length = 0;
      expect(await t.c.putBack(T)).toEqual(UNREADABLE);
      expect(t.c.offered(T)).toBe(1);
      expect(t.intents).toEqual([]);
    });

    it('a stop during the put-back leaves the orders not yet tried kept', async () => {
      const t = await failedClose();
      t.w.placeFn = () => {
        t.c.stop();
        return placedAgain;
      };
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
      expect(t.intents).toHaveLength(1);
      expect(t.c.offered(T)).toBe(1);
    });

    it('every put-back intent carries closingOnly, and none a close, a press or noConfirmation (nothing asks)', async () => {
      const t = await failedClose();
      t.w.placeFn = () => ({ kind: 'refused', reason: 'not-a-close' });
      await t.c.putBack(T);
      expect(t.intents).toHaveLength(2);
      for (const intent of t.intents) {
        expect(intent).toMatchObject({ closingOnly: true });
        expect(intent).not.toHaveProperty('close');
        expect(intent).not.toHaveProperty('extraPress');
        expect(intent).not.toHaveProperty('noConfirmation');
      }
      // refused not-a-close (the gateway's own fresh read says it no longer closes the position): dropped, and counted as not fitting
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines.at(-1)).toBe('close: 2 cancelled closing orders did not fit the position and were dropped');
    });

    it('a refusal other than not-a-close keeps the offer; not-a-close drops only that offer', async () => {
      for (const reason of ['never-flip', 'book-not-live'] as const) {
        const t = await failedClose();
        t.w.placeFn = () => ({ kind: 'refused', reason }) as PlaceResult;
        expect(await t.c.putBack(T)).toMatchObject({ kind: 'done', dropped: 0 });
        expect(t.c.offered(T)).toBe(2);
      }
      const u = await failedClose();
      const answers: PlaceResult[] = [{ kind: 'refused', reason: 'not-a-close' }, { kind: 'refused', reason: 'never-flip' }];
      let i = 0;
      u.w.placeFn = () => answers[i++] as PlaceResult;
      expect(await u.c.putBack(T)).toEqual({ kind: 'done', results: answers, dropped: 1 });
      expect(u.c.offered(T)).toBe(1);
      u.intents.length = 0;
      u.w.placeFn = () => placedAgain;
      await u.c.putBack(T);
      expect(u.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 6200, count: 200, ...BACK }]); // the second, kept
    });

    it('the position is read again right before each placement: one the first filled down drops the second', async () => {
      const t = await failedClose(); // 100 then 200, position 300
      const before = t.calls.positions;
      t.w.placeFn = () => {
        t.w.position = 100; // the first order filled, and the position is down to 100
        return placedAgain;
      };
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 1 });
      expect(t.intents).toHaveLength(1);
      expect(t.calls.positions - before).toBe(3); // the reads, then once before each of the two offers
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines.at(-1)).toBe('close: 1 cancelled closing orders did not fit the position and were dropped');
    });

    it('a position that went flat, or to the other side, between two placements drops every offer left', async () => {
      for (const position of [0, -300]) {
        const t = await failedClose();
        t.w.placeFn = () => {
          t.w.position = position;
          return placedAgain;
        };
        expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 1 });
        expect(t.intents).toHaveLength(1);
        expect(t.c.offered(T)).toBe(0);
      }
    });

    it('a position that can not be read again before a placement stops the put-back with the offers left kept', async () => {
      const t = await failedClose();
      t.w.placeFn = () => {
        t.w.positionsFail = true;
        return placedAgain;
      };
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
      expect(t.intents).toHaveLength(1);
      expect(t.c.offered(T)).toBe(1); // the second, kept
      expect(t.lines).toContain('close: the position or the orders could not be read; the cancelled closing orders are kept');
    });

    it('a fill between the reads of a put-back (the floor passes the as-of time) refuses unreadable, the offers kept, nothing placed', async () => {
      const a = mineAt(1);
      let bump = false;
      const t: ReturnType<typeof setup> = setup(
        { position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
        {
          restingOrders: async () => {
            if (bump) t.w.floor = FLOOR + 5_000;
            return t.w.listed;
          },
        },
      );
      await t.c.close(T);
      t.intents.length = 0;
      bump = true;
      expect(await t.c.putBack(T)).toEqual(UNREADABLE);
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(1);
    });

    describe('Kalshi\'s list lagging a confirmed cancel', () => {
      async function lagged(armed: { on: boolean }) {
        const a = mineAt(1);
        const ended = row({ state: 'canceled' });
        const t: ReturnType<typeof setup> = setup(
          { position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
          { ledger: { openOrders: async () => t.w.open, getOrder: async (key: string) => (armed.on && key === 'key-secret-1' ? ended : undefined) } },
        );
        await t.c.close(T);
        expect(t.c.offered(T)).toBe(1);
        t.intents.length = 0;
        t.w.listed = [a.k]; // Kalshi still lists the cancelled order
        t.w.open = [];
        return t;
      }

      it('a listed far-side order whose improvedbroccoli row ended canceled refuses the put-back unreadable, the offers kept, nothing placed', async () => {
        const armed = { on: true };
        const t = await lagged(armed);
        expect(await t.c.putBack(T)).toEqual(UNREADABLE);
        expect(t.intents).toEqual([]);
        expect(t.c.offered(T)).toBe(1);
        expect(t.lines.at(-1)).toBe('close: the position or the orders could not be read; the cancelled closing orders are kept');
        // Kalshi's list catches up: the put-back goes
        t.w.listed = [];
        t.w.placeFn = () => placedAgain;
        expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
      });

      it('with no such row the listed order is a stranger\'s and counts against the position (the offer does not fit)', async () => {
        const armed = { on: false };
        const t = await lagged(armed);
        expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 1 });
        expect(t.intents).toEqual([]);
      });
    });

    it('a refused offer is kept and the next is still tried, after each re-read', async () => {
      const t = await failedClose();
      const answers: PlaceResult[] = [{ kind: 'refused', reason: 'never-flip' }, placedAgain];
      let i = 0;
      t.w.placeFn = () => answers[i++] as PlaceResult;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: answers, dropped: 0 });
      expect(t.c.offered(T)).toBe(1);
    });
  });

  describe('an offer lives 10 minutes from when it was kept', () => {
    it('older ones are dropped at offered() and at putBack, with a line; one just inside the limit is kept', async () => {
      expect(CLOSE_OFFER_LIFE_MS).toBe(600_000);
      const t = await failedClose();
      t.w.t = CLOSE_OFFER_LIFE_MS;
      expect(t.c.offered(T)).toBe(2);
      t.w.t = CLOSE_OFFER_LIFE_MS + 1;
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines.at(-1)).toBe('close: 2 cancelled closing orders were kept too long and were dropped');
      expect(await t.c.putBack(T)).toEqual({ kind: 'none' });

      const u = await failedClose();
      u.w.t = CLOSE_OFFER_LIFE_MS + 1;
      expect(await u.c.putBack(T)).toEqual({ kind: 'none' });
      expect(u.intents).toEqual([]);
      expect(u.lines.at(-1)).toBe('close: 2 cancelled closing orders were kept too long and were dropped');
    });

    it('only the old ones are dropped: the newer one is put back, and the answer counts the dropped', async () => {
      const a = mineAt(1);
      const b = mineAt(2);
      const t = setup({ position: 300, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
      await t.c.close(T); // a, kept at 0
      t.w.t = 300_000;
      t.w.listed = [b.k];
      t.w.open = [b.r];
      await t.c.close(T); // b, kept at 300 000
      expect(t.c.offered(T)).toBe(2);
      t.w.t = CLOSE_OFFER_LIFE_MS + 1; // a is 600 001 old, b 300 001
      t.intents.length = 0;
      t.w.placeFn = () => placedAgain;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 1 });
      expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 6200, count: 100, ...BACK }]);
    });

    it('the age is looked at again after the reads: offers that grew old while they were made are dropped, not placed', async () => {
      const a = mineAt(1);
      let slow = false;
      const t: ReturnType<typeof setup> = setup(
        { position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
        {
          market: async () => {
            if (slow) t.w.t += CLOSE_OFFER_LIFE_MS + 1; // the reads took that long
            return market();
          },
        },
      );
      await t.c.close(T);
      t.intents.length = 0;
      slow = true;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 1 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines.at(-1)).toBe('close: 1 cancelled closing orders were kept too long and were dropped');
    });

    it('the age is checked right before each order: one that grew old while an earlier one was placed is dropped', async () => {
      const t = await failedClose();
      t.w.placeFn = () => {
        t.w.t += CLOSE_OFFER_LIFE_MS + 1; // the first placement took that long
        return placedAgain;
      };
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 1 });
      expect(t.intents).toHaveLength(1);
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines).toContain('close: 1 cancelled closing orders were kept too long and were dropped');
    });

    it('offered() counts the offers a put-back still has while it runs, and not the ones it has dealt with', async () => {
      const t = await failedClose();
      const seen: number[] = [];
      t.w.placeFn = () => {
        seen.push(t.c.offered(T));
        return placedAgain;
      };
      await t.c.putBack(T);
      expect(seen).toEqual([2, 1]);
      expect(t.c.offered(T)).toBe(0);

      // a refused one goes back to the offers afterwards
      const u = await failedClose();
      u.w.placeFn = () => ({ kind: 'refused', reason: 'never-flip' });
      await u.c.putBack(T);
      expect(u.c.offered(T)).toBe(2);
    });

    it('a clock that gives no time counts every offer as too old', async () => {
      const a = mineAt(1);
      let broken = false;
      const t = setup(
        { position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
        { now: () => { if (broken) throw new Error('x'); return 0; } },
      );
      await t.c.close(T);
      expect(t.c.offered(T)).toBe(1);
      broken = true;
      expect(t.c.offered(T)).toBe(0);
    });
  });
});

describe('lines and rejections', () => {
  it('no line of any path carries a ticker, a price, an ID or a key', async () => {
    const lines: string[] = [];
    const a = mineAt(1);
    const outside = kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', yesPrice: 6500 });
    const runs: Array<ReturnType<typeof setup>> = [
      setup({ listed: [a.k, outside], open: [a.r] }),
      setup({ open: [row({ orderId: undefined })] }),
      setup({ listed: [a.k], open: [a.r], stays: new Set(['key-secret-1']) }),
      setup({ position: 250, listed: [a.k], open: [a.r], afterPosition: 50, closeOrder: kalshiOrder({ status: 'executed', fillCount: 200 }) }),
      setup({ listed: [a.k], open: [a.r], place: { kind: 'unknown', orderKey: CLOSE_KEY } }),
      setup({ listed: [a.k], open: [a.r], book: undefined }),
      setup({ listed: [a.k], open: [a.r], status: 'closed' }),
      setup({ listed: [a.k], open: [a.r], unreadableBack: new Set(['key-secret-1']), place: { kind: 'refused', reason: 'slippage' } }),
      setup({ position: 200, listed: [a.k], open: [a.r], afterPosition: 100, closeOrder: kalshiOrder({ status: 'canceled', fillCount: 0 }) }),
      setup({ listed: undefined }),
      setup({ position: 50 }),
    ];
    for (const r of runs) {
      await r.c.close(T);
      r.w.t += CLOSE_OFFER_LIFE_MS + 1;
      await r.c.putBack(T);
      lines.push(...r.lines);
    }
    expect(lines.length).toBeGreaterThan(10);
    expectCleanLines(lines);
  });

  it('an error\'s text never reaches a line', async () => {
    const t = setup({}, { market: async () => { throw new Error('KXSECRET-LEAK key-secret-1 5000'); } });
    await t.c.close(T);
    expect(t.lines).toEqual(['close: the market, its position or its orders could not be read; nothing was done']);
  });

  it('a book that throws is a no-price refusal, and a missing ledger is an unreadable refusal: neither rejects, and the book is released', async () => {
    const t = setup({}, { book: () => { throw new Error('x'); } });
    await expect(t.c.close(T)).resolves.toEqual({ kind: 'refused', reason: 'no-price' });
    const u = setup({}, { ledger: undefined as unknown as OneActionCloseOptions['ledger'] });
    await expect(u.c.close(T)).resolves.toEqual(UNREADABLE);
    expect(u.release).toHaveBeenCalledTimes(1);
  });

  it('a ticker that is not text is refused unreadable', async () => {
    const t = setup();
    await expect(t.c.close('' as string)).resolves.toEqual(UNREADABLE);
    expect(t.watched).toEqual([]);
  });

  it('offered() is 0 for a market never closed', () => {
    expect(setup().c.offered(T)).toBe(0);
  });
});

describe('the one-action Close: edges the mutation run found', () => {
  const placedAgain: PlaceResult = { kind: 'placed', orderKey: 'again-secret', orderId: 'again-oid' };

  /** A failed Close that keeps two offers (100 at 6100, 200 at 6200) on a YES position of 300; the intents are cleared. */
  async function keptTwo() {
    const a = mineAt(1, { bookSide: 'ask', yesPrice: 6100, remainingCount: 100 });
    const b = mineAt(2, { bookSide: 'ask', yesPrice: 6200, remainingCount: 200 });
    const t = setup({ position: 300, listed: [a.k, b.k], open: [a.r, b.r], place: { kind: 'refused', reason: 'slippage' } });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 2 });
    t.intents.length = 0;
    return t;
  }

  it('reads: a listed far-side order that is not resting (canceled, executed) is no stranger: the Close goes, nothing is cancelled', async () => {
    for (const status of ['canceled', 'executed'] as const) {
      const gone = kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', status, yesPrice: 6500 });
      const t = setup({ listed: [gone], open: [] });
      expect((await t.c.close(T)).kind).toBe('placed');
      expect(t.cancelled).toEqual([]);
      expect(t.intents).toHaveLength(1);
    }
  });

  it('own: a store row whose client order ID is in upper case matches the listed order in lower case (the store key is compared in lower case)', async () => {
    const t = setup({ listed: [kalshiOrder({ clientOrderId: 'key-secret-1' })], open: [row({ orderKey: 'KEY-SECRET-1', orderId: undefined })] });
    expect((await t.c.close(T)).kind).toBe('placed');
    expect(t.cancelled).toEqual(['KEY-SECRET-1']);
    expect(t.intents).toHaveLength(1);
  });

  it('back: an order read back as executed is not offered, even with a remaining count on the read', async () => {
    const a = mineAt(1);
    const t = setup({
      listed: [a.k],
      open: [a.r],
      place: { kind: 'refused', reason: 'slippage' },
      ended: new Map([['key-secret-1', kalshiOrder({ status: 'executed', fillCount: 100, remainingCount: 100 })]]),
    });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 0 });
    expect(t.c.offered(T)).toBe(0);
  });

  it('answer: a fill count that is not a whole number of 0.01 contracts is not taken: filled is undefined, left is still read', async () => {
    const counts: unknown[] = [1.5, -1, Number.NaN, '100'];
    for (const fillCount of counts) {
      const t = setup({ closeOrder: kalshiOrder({ status: 'executed', fillCount: fillCount as number }) });
      expect(await t.c.close(T)).toEqual({ kind: 'placed', orderKey: CLOSE_KEY, filled: undefined, left: 100, fractionLeft: false, putBack: 0 });
      expect(t.lines.at(-1)).toBe('close: the close was placed; its fills could not be read');
    }
  });

  it('put: an open row of improvedbroccoli\'s on the near side is not an order in flight on the far side: both offers go', async () => {
    const t = await keptTwo();
    t.w.open = [row({ orderKey: 'near-secret', bookSide: 'bid', orderId: undefined, state: 'committed', count: 300, largestCount: 300 })];
    t.w.placeFn = () => placedAgain;
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain, placedAgain], dropped: 0 });
    expect(t.c.offered(T)).toBe(0);
  });

  it('put: a flat position is noticed at once: the offers are dropped without a position read for each', async () => {
    const t = await keptTwo();
    t.w.position = 0;
    const before = t.calls.positions;
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 2 });
    expect(t.calls.positions - before).toBe(1); // the put-back's own reads only
    expect(t.intents).toEqual([]);
  });

  it('age: a clock that answers with no number (not a throw) counts every offer as too old', async () => {
    const a = mineAt(1);
    let broken = false;
    const t = setup(
      { position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } },
      { now: () => (broken ? (undefined as unknown as number) : 0) },
    );
    await t.c.close(T);
    expect(t.c.offered(T)).toBe(1);
    broken = true;
    expect(t.c.offered(T)).toBe(0);
  });

  it('deadline: a put-back whose read throws out of the sequence is refused unreadable, never rejected, and not left busy', async () => {
    const t = await keptTwo();
    const thrower = {
      get orderKey(): string {
        throw new Error('x');
      },
    } as unknown as CommittedOrder;
    t.w.open = [thrower];
    await expect(t.c.putBack(T)).resolves.toEqual(UNREADABLE);
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(2);
    // not busy: the next put-back runs
    t.w.open = [];
    t.w.placeFn = () => placedAgain;
    expect(await t.c.putBack(T)).toMatchObject({ kind: 'done', dropped: 0 });
  });

  it('stop: a stop while the reads are made refuses stopped (not flat, not a Close), without a line', async () => {
    const flat: ReturnType<typeof setup> = setup(
      { position: 0 },
      {
        restingOrders: async () => {
          flat.c.stop();
          return [];
        },
      },
    );
    expect(await flat.c.close(T)).toEqual({ kind: 'refused', reason: 'stopped' });

    const held: ReturnType<typeof setup> = setup(
      { position: 100 },
      {
        restingOrders: async () => {
          held.c.stop();
          return [];
        },
      },
    );
    expect(await held.c.close(T)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(held.intents).toEqual([]);
    expect(held.cancelled).toEqual([]);
    expect(held.lines).toEqual([]);
  });

  it('stop: a stop in the put-back keeps the offers not yet tried, even when they have grown old by then', async () => {
    const t = await keptTwo();
    t.w.placeFn = () => {
      t.c.stop();
      t.w.t += CLOSE_OFFER_LIFE_MS + 1; // the first placement took that long: the second is old, but a stop comes first
      return placedAgain;
    };
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 0 });
    expect(t.intents).toHaveLength(1);
    t.w.t = 0;
    expect(t.c.offered(T)).toBe(1);
  });

  it('reads: an as-of time that is no number is unreadable even when no fill has been seen yet', async () => {
    const bad: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, 'x'];
    for (const asOf of bad) {
      const t = setup({ floor: undefined }, { userDataTimestamp: async () => asOf as number });
      expect(await t.c.close(T)).toEqual(UNREADABLE);
      expect(t.intents).toEqual([]);
      expect(t.cancelled).toEqual([]);
      expect(t.sleeps).toEqual([]);
    }
  });

  it('lag: the client order ID is also looked up in lower case: a listed order in upper case whose canceled row is stored in lower case is lagging, not blocked', async () => {
    const a = mineAt(1, { clientOrderId: 'KEY-SECRET-1' });
    const ended = row({ state: 'canceled' });
    const looked: string[] = [];
    const t = setup(
      { listed: [a.k] },
      {
        ledger: {
          openOrders: async () => [],
          getOrder: async (key: string) => {
            looked.push(key);
            return key === 'key-secret-1' ? ended : undefined;
          },
        },
      },
    );
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(looked).toContain('key-secret-1');
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
  });

  it('put: a listed order whose row is open is counted once, not again as in flight', async () => {
    const t = await keptTwo(); // 100 then 200
    t.w.position = 200;
    const listedOne = mineAt(5, { remainingCount: 100 });
    t.w.listed = [listedOne.k];
    t.w.open = [listedOne.r];
    t.w.placeFn = () => placedAgain;
    // listed 100 + the first offer 100 = 200 fits; counted twice (300) it would be kept and the put-back stopped
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain], dropped: 1 });
    expect(t.intents).toEqual([{ ticker: T, side: 'yes', action: 'sell', price: 6100, count: 100, ...BACK }]);
  });

  it('wait: when Kalshi\'s list can not be read during the wait, every order asked about still counts as listed: one not answered canceled is not read back, not offered', async () => {
    const a = mineAt(1);
    let n = 0;
    const t = setup(
      { listed: [a.k], open: [a.r], cancelAnswer: new Map<string, CancelResult>([['key-secret-1', { kind: 'not-confirmed' }]]) },
      { restingOrders: async () => (n++ === 0 ? [a.k] : undefined) },
    );
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'cancels-not-confirmed' });
    expect(t.reads).toEqual([]);
    expect(t.c.offered(T)).toBe(0);
    expect(t.lines).toEqual(['close: the cancels were not confirmed in time; nothing was sent; 0 cancelled orders can be put back']);
    expect(t.intents).toEqual([]);
  });
});

describe('the trading account (step 12b)', () => {
  const NO_ACCOUNT_LINE = 'close: there is no trading account; nothing was done';
  const again: PlaceResult = { kind: 'placed', orderKey: 'again-secret', orderId: 'again-oid' };
  /** improvedbroccoli's order in account 5: its Kalshi order and its store row. */
  const inFive = (n: number, over: Partial<KalshiOrder> = {}) => {
    const a = mineAt(n, over);
    return { k: { ...a.k, subaccount: 5 }, r: { ...a.r, subaccount: 5 } };
  };
  const noAccounts: ReadonlyArray<readonly [string, unknown]> = [
    ['undefined', undefined],
    ['a throw', 'throws'],
    ['64', 64],
    ['-1', -1],
    ['1.5', 1.5],
    ['a string', '5'],
  ];

  it.each(noAccounts)('a Close with the account %s is refused no-subaccount before anything is read, cancelled or sent', async (_n, account) => {
    const a = inFive(1);
    const t = setup({ account, listed: [a.k], open: [a.r] });
    expect(await t.c.close(T)).toEqual({ kind: 'refused', reason: 'no-subaccount' });
    expect(t.calls).toEqual({ timestamp: 0, positions: 0, resting: 0, readOrder: 0, readCancelled: 0, market: 0, account: 1 });
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
    expect(t.watched).toEqual([]);
    expect(t.lines).toEqual([NO_ACCOUNT_LINE]);
    expectCleanLines(t.lines);
  });

  it('asks the account once for a Close, and names it in every read: the positions, the resting list, the read-backs', async () => {
    const a = inFive(1);
    const t = setup({ account: 5, position: 200, afterPosition: 0, listed: [a.k], open: [a.r], closeOrder: kalshiOrder({ status: 'executed', fillCount: 200 }) });
    const result = await t.c.close(T);
    expect(result.kind).toBe('placed');
    expect(t.cancelled).toEqual(['key-secret-1']);
    expect(t.calls.account).toBe(1);
    expect(t.subs.positions.length).toBeGreaterThanOrEqual(3);
    expect(t.subs.resting.length).toBeGreaterThanOrEqual(2);
    expect(t.subs.readOrder.length).toBeGreaterThanOrEqual(2); // the cancelled order read back, and the close
    for (const list of [t.subs.positions, t.subs.resting, t.subs.readOrder]) expect(list.every((s) => s === 5)).toBe(true);
  });

  it('still uses account 0 when that is the account', async () => {
    const t = setup({ account: 0, position: 100, afterPosition: 0, closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }) });
    expect((await t.c.close(T)).kind).toBe('placed');
    for (const list of [t.subs.positions, t.subs.resting, t.subs.readOrder]) expect(list.length > 0 && list.every((s) => s === 0)).toBe(true);
  });

  it('an order of account 0 is a stranger\'s when the account is 5: the Close is blocked and cancels nothing', async () => {
    const zero = mineAt(1); // its store row is account 0
    const t = setup({ account: 5, listed: [zero.k], open: [zero.r] });
    expect(await t.c.close(T)).toEqual({ kind: 'blocked' });
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
  });

  it('and the other way: an order of account 5 is a stranger\'s when the account is 0', async () => {
    const five = inFive(1);
    const t = setup({ account: 0, listed: [five.k], open: [five.r] });
    expect(await t.c.close(T)).toEqual({ kind: 'blocked' });
    expect(t.cancelled).toEqual([]);
  });

  it('an open row of account 0 is not in flight for a Close in account 5', async () => {
    const t = setup({
      account: 5,
      position: 100,
      afterPosition: 0,
      closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }),
      open: [row({ orderKey: 'zero-flight', orderId: undefined, state: 'committed', subaccount: 0 })],
    });
    expect((await t.c.close(T)).kind).toBe('placed');
    // and a row of account 5 is
    const u = setup({ account: 5, open: [row({ orderKey: 'five-flight', orderId: undefined, state: 'committed', subaccount: 5 })] });
    expect(await u.c.close(T)).toEqual({ kind: 'refused', reason: 'in-flight' });
  });

  it('a listed order whose canceled row is of account 0 is a stranger\'s in account 5, and one of account 5 is Kalshi\'s list lagging', async () => {
    const five = inFive(1);
    const asZero = setup({ account: 5, listed: [five.k] }, { ledger: { openOrders: async () => [], getOrder: async () => row({ state: 'canceled', subaccount: 0 }) } });
    expect(await asZero.c.close(T)).toEqual({ kind: 'blocked' });
    const asFive = setup(
      { account: 5, listed: [five.k], closeOrder: kalshiOrder({ status: 'executed', fillCount: 100 }), afterPosition: 0 },
      { ledger: { openOrders: async () => [], getOrder: async () => row({ state: 'canceled', subaccount: 5 }) }, restingOrders: (() => { let n = 0; return async () => (++n <= 2 ? [five.k] : []); })() },
    );
    expect((await asFive.c.close(T)).kind).toBe('placed');
    expect(asFive.cancelled).toEqual([]);
  });

  describe('the put-back', () => {
    const keptOne = async (account: unknown) => {
      const a = inFive(1);
      const t = setup({ account, position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
      expect((await t.c.close(T)).kind).toBe('not-placed');
      expect(t.c.offered(T)).toBe(1);
      t.intents.length = 0;
      return t;
    };

    it.each(noAccounts)('with the account %s the put-back is refused no-subaccount, nothing read or sent, the offer kept', async (_n, account) => {
      const t = await keptOne(5);
      t.w.account = account;
      const before = { ...t.calls };
      t.w.placeFn = () => again;
      expect(await t.c.putBack(T)).toEqual({ kind: 'refused', reason: 'no-subaccount' });
      expect(t.calls).toEqual({ ...before, account: before.account + 1 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(1);
      expect(t.lines.at(-1)).toBe(NO_ACCOUNT_LINE);
      // and with an account again, the kept offer goes
      t.w.account = 5;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [again], dropped: 0 });
    });

    it('asks the account once for a put-back and names it in every read, however many offers it places', async () => {
      const a = inFive(1, { remainingCount: 100 });
      const b = inFive(2, { remainingCount: 100 });
      const t = setup({ account: 5, position: 200, listed: [a.k, b.k], open: [a.r, b.r], place: { kind: 'refused', reason: 'slippage' } });
      await t.c.close(T);
      expect(t.c.offered(T)).toBe(2);
      const before = t.calls.account;
      t.subs.positions.length = 0;
      t.subs.resting.length = 0;
      t.w.placeFn = () => again;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [again, again], dropped: 0 });
      expect(t.calls.account - before).toBe(1);
      expect(t.subs.positions.length).toBe(3); // the reads, then once before each of the two offers
      expect(t.subs.positions.every((s) => s === 5)).toBe(true);
      expect(t.subs.resting.length).toBeGreaterThan(0);
      expect(t.subs.resting.every((s) => s === 5)).toBe(true);
    });

    it('an open row of account 0 is not in flight for a put-back in account 5', async () => {
      const t = await keptOne(5);
      t.w.open = [row({ orderKey: 'zero-flight', orderId: undefined, state: 'committed', subaccount: 0, count: 900, largestCount: 900 })];
      t.w.placeFn = () => again;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [again], dropped: 0 });
    });

    it('an open row of account 5 is in flight for a put-back in account 5: the offer is kept and the put-back stops', async () => {
      const t = await keptOne(5);
      t.w.open = [row({ orderKey: 'five-flight', orderId: undefined, state: 'committed', subaccount: 5, count: 900, largestCount: 900 })];
      t.w.placeFn = () => again;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 0 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(1);
    });

    it('offers made in account 0 and put back in account 4 are dropped, with nothing sent', async () => {
      const a = mineAt(1);
      const t = setup({ account: 0, position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
      expect((await t.c.close(T)).kind).toBe('not-placed');
      expect(t.c.offered(T)).toBe(1);
      t.intents.length = 0;
      t.w.account = 4;
      t.w.placeFn = () => again;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 1 });
      expect(t.intents).toEqual([]);
      expect(t.c.offered(T)).toBe(0);
      expect(t.lines.at(-1)).toBe('close: 1 cancelled closing orders did not fit the position and were dropped');
      expect(await t.c.putBack(T)).toEqual({ kind: 'none' });
    });

    it('an offer made in account 0 and put back in account 0 is placed', async () => {
      const a = mineAt(1);
      const t = setup({ account: 0, position: 100, listed: [a.k], open: [a.r], place: { kind: 'refused', reason: 'slippage' } });
      await t.c.close(T);
      t.intents.length = 0;
      t.w.placeFn = () => again;
      expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [again], dropped: 0 });
      expect(t.intents.length).toBe(1);
    });
  });
});
