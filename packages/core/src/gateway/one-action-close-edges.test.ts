/**
 * The one-action Close: tests for the edges the first suite did not see (a mutation run's survivors, KaDesk's decision 44 point 3): the second look at the
 * fill floor, an order of Kalshi's list that is not usable, another market's order, the wait matching an order by either ID, a read-back with more
 * fills than orders, a stop noticed after the cancels / before the close / in the close's read-back, the put-back's count of orders in flight
 * (their market, account and an immediate close's full count) and a Close that can't reject. Every dependency is a fake, and the clock is scripted.
 */
import { describe, expect, it, vi } from 'vitest';
import type { KalshiOrder } from '../kalshi/orders';
import type { Market, MarketPosition, Positions } from '../kalshi/types';
import type { CommittedOrder } from '../ledger/types';
import type { CancelResult, GatewayBook, PlaceResult } from './gateway';
import { createOneActionClose, type OneActionCloseOptions } from './one-action-close';

const T = 'KXSECRET-MKT-A';
const T2 = 'KXSECRET-MKT-B';
const EV = 'KXSECRET-EV';
const FLOOR = 1_000_000;
const EVERY_UNIT = [{ start: 1, end: 9999, step: 1 }];
const CLOSE_KEY = 'close-secret-key';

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
  const calls = { timestamp: 0, positions: 0, resting: 0, readOrder: 0, readCancelled: 0, market: 0 };

  const o: OneActionCloseOptions = {
    account: () => 0, // these edge tests run in the primary account; the trading account's own rules are in one-action-close.test.ts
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
      return market({ status: w.status, lastPrice: w.lastPrice });
    },
    positions: async () => {
      calls.positions++;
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
    restingOrders: async () => {
      calls.resting++;
      remember(w.listed);
      return w.listed;
    },
    readOrder: async (_ticker: string, id: string) => {
      reads.push(id);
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
  return { c, w, lines, intents, cancelled, release, watched, sleeps, calls, reads };
}

const UNREADABLE = { kind: 'refused', reason: 'unreadable' } as const;
const STOPPED = { kind: 'refused', reason: 'stopped' } as const;
const NOT_CONFIRMED = { kind: 'refused', reason: 'cancels-not-confirmed' } as const;
const LINE_STOPPED = 'close: stopped; nothing more was sent';
const LINE_UNREADABLE = 'close: the market, its position or its orders could not be read; nothing was done';
const LINE_NO_READ_BACK = 'close: 1 cancelled closing orders could not be read back and are not kept';

describe('the reads: the second look at the fill floor', () => {
  it('a fill after the as-of time but inside the margin (floor + 1 s past the as-of time) refuses unreadable: the margin counts again', async () => {
    const a = mineAt(1);
    const t: ReturnType<typeof setup> = setup(
      { listed: [a.k], open: [a.r] },
      {
        restingOrders: async () => {
          t.w.floor = t.w.asOf - 500; // a fill 0.5 s before Kalshi's as-of time: the as-of time is not 1 s past it
          return t.w.listed;
        },
      },
    );
    expect(await t.c.close(T)).toEqual(UNREADABLE);
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toEqual([]);
  });
});

describe('the reads: Kalshi\'s list', () => {
  it('an order with a price that can not be used makes the list unreadable (not a stranger\'s order that blocks)', async () => {
    for (const yesPrice of [0, 10_000, 61.5, Number.NaN]) {
      const t = setup({ listed: [kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', yesPrice })] });
      expect(await t.c.close(T)).toEqual(UNREADABLE);
      expect(t.cancelled).toEqual([]);
      expect(t.intents).toEqual([]);
    }
  });

  it('an order with a remaining count that can not be used makes the list unreadable (not a stranger\'s order that blocks)', async () => {
    for (const remainingCount of [1.5, -1, Number.NaN, '100' as unknown as number]) {
      const t = setup({ listed: [kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', remainingCount })] });
      expect(await t.c.close(T)).toEqual(UNREADABLE);
      expect(t.cancelled).toEqual([]);
      expect(t.intents).toEqual([]);
    }
  });

  it('a resting order of another market, on the far side and not improvedbroccoli\'s, is not looked at: it neither blocks nor is cancelled', async () => {
    const t = setup({ listed: [kalshiOrder({ orderId: 'oid-secret-9', clientOrderId: 'outside-secret', ticker: T2 })] });
    expect((await t.c.close(T)).kind).toBe('placed');
    expect(t.cancelled).toEqual([]);
    expect(t.intents).toHaveLength(1);
  });
});

describe('the wait for Kalshi\'s list matches an order by either ID', () => {
  it('an order the list shows under its order ID is still listed (whatever client order ID it carries now)', async () => {
    const a = mineAt(1);
    let reads = 0;
    const t = setup(
      { listed: [a.k], open: [a.r] },
      { restingOrders: async () => (++reads === 1 ? [a.k] : [kalshiOrder({ orderId: 'oid-secret-1', clientOrderId: 'changed-secret' })]) },
    );
    expect(await t.c.close(T)).toEqual(NOT_CONFIRMED);
    expect(t.cancelled).toEqual(['key-secret-1']);
    expect(t.intents).toEqual([]);
  });

  it('an order the list shows under its client order ID (in any case) is still listed (whatever order ID it carries now)', async () => {
    const a = mineAt(1);
    let reads = 0;
    const t = setup(
      { listed: [a.k], open: [a.r] },
      { restingOrders: async () => (++reads === 1 ? [a.k] : [kalshiOrder({ orderId: 'oid-changed', clientOrderId: 'KEY-SECRET-1' })]) },
    );
    expect(await t.c.close(T)).toEqual(NOT_CONFIRMED);
    expect(t.cancelled).toEqual(['key-secret-1']);
    expect(t.intents).toEqual([]);
  });
});

describe('the read-back of a cancelled order with more fills than its initial count', () => {
  it('(answered canceled) is not read back: not offered, and said', async () => {
    const a = mineAt(1);
    const t = setup({
      listed: [a.k],
      open: [a.r],
      place: { kind: 'refused', reason: 'slippage' },
      ended: new Map([['key-secret-1', kalshiOrder({ status: 'canceled', initialCount: 100, fillCount: 101, remainingCount: 0 })]]),
    });
    expect(await t.c.close(T)).toMatchObject({ kind: 'not-placed', putBack: 0 });
    expect(t.lines).toContain(LINE_NO_READ_BACK);
  });

  it('(the cancel not answered canceled, the order gone) is not read back: not confirmed, nothing sent', async () => {
    const a = mineAt(1);
    const t = setup({
      listed: [a.k],
      open: [a.r],
      cancelAnswer: new Map<string, CancelResult>([['key-secret-1', { kind: 'not-confirmed' }]]),
      vanishes: new Set(['key-secret-1']),
      ended: new Map([['key-secret-1', kalshiOrder({ status: 'canceled', initialCount: 100, fillCount: 101, remainingCount: 0 })]]),
    });
    expect(await t.c.close(T)).toEqual(NOT_CONFIRMED);
    expect(t.intents).toEqual([]);
  });
});

describe('a stop is noticed', () => {
  it('right after the only cancel (it stopped the Close during it): refused stopped, not "not confirmed", with its line', async () => {
    const a = mineAt(1);
    const t: ReturnType<typeof setup> = setup(
      { listed: [a.k], open: [a.r] },
      {
        gateway: {
          place: async () => ({ kind: 'refused', reason: 'stopped' }) as PlaceResult,
          cancel: async (key: string) => {
            t.c.stop();
            t.cancelled.push(key);
            return { kind: 'canceled' } as CancelResult;
          },
        },
      },
    );
    expect(await t.c.close(T)).toEqual(STOPPED);
    expect(t.cancelled).toEqual(['key-secret-1']);
    expect(t.intents).toEqual([]);
    expect(t.lines).toEqual([LINE_STOPPED]);
  });

  it('during the read-back of the last cancelled order: refused stopped with its line, and nothing is said of the cancels', async () => {
    const a = mineAt(1);
    const t: ReturnType<typeof setup> = setup(
      { listed: [a.k], open: [a.r] },
      {
        readOrder: async () => {
          t.c.stop();
          return kalshiOrder({ status: 'canceled', initialCount: 100, fillCount: 0, remainingCount: 0 });
        },
      },
    );
    expect(await t.c.close(T)).toEqual(STOPPED);
    expect(t.intents).toEqual([]);
    expect(t.lines).toEqual([LINE_STOPPED]);
  });

  it('after the book was read for the price and before the close is sent (no order of improvedbroccoli\'s to cancel): refused stopped, nothing sent', async () => {
    const t: ReturnType<typeof setup> = setup(
      {},
      {
        book: () => {
          t.c.stop();
          return goodBook();
        },
      },
    );
    expect(await t.c.close(T)).toEqual(STOPPED);
    expect(t.intents).toEqual([]);
    expect(t.lines).toEqual([LINE_STOPPED]);
  });

  it('during a read-back of the close that found it resting: the read-back ends at once, without waiting a second more', async () => {
    const t: ReturnType<typeof setup> = setup(
      {},
      {
        readOrder: async () => {
          t.c.stop();
          return kalshiOrder({ status: 'resting' });
        },
      },
    );
    expect(await t.c.close(T)).toMatchObject({ kind: 'placed', filled: undefined });
    expect(t.sleeps).toEqual([]);
  });
});

describe('putBack: the orders in flight', () => {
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

  it('an immediate close in flight that has filled down (a count of 50 of a largest 300) still counts at its full 300', async () => {
    const t = await failedClose(); // 100 then 200, position 300
    t.w.open = [row({ orderKey: 'imm', orderId: undefined, state: 'committed', immediateClose: true, count: 50, largestCount: 300 })];
    t.w.placeFn = () => placedAgain;
    // 300 in flight: 100 fits the listed orders (none) but not with them (400): kept, and the put-back stops
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [], dropped: 0 });
    expect(t.intents).toEqual([]);
    expect(t.c.offered(T)).toBe(2);
  });

  it('a row of another market is not in flight here', async () => {
    const t = await failedClose();
    t.w.open = [row({ orderKey: 'other-market', ticker: T2, orderId: undefined, state: 'committed', count: 300, largestCount: 300 })];
    t.w.placeFn = () => placedAgain;
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain, placedAgain], dropped: 0 });
    expect(t.c.offered(T)).toBe(0);
  });

  it('a row of another account is not in flight here', async () => {
    const t = await failedClose();
    t.w.open = [row({ orderKey: 'other-account', subaccount: 1, orderId: undefined, state: 'committed', count: 300, largestCount: 300 })];
    t.w.placeFn = () => placedAgain;
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain, placedAgain], dropped: 0 });
    expect(t.c.offered(T)).toBe(0);
  });

  it('a row on the near side is not in flight here', async () => {
    const t = await failedClose();
    t.w.open = [row({ orderKey: 'near-side', bookSide: 'bid', orderId: undefined, state: 'committed', count: 300, largestCount: 300 })];
    t.w.placeFn = () => placedAgain;
    expect(await t.c.putBack(T)).toEqual({ kind: 'done', results: [placedAgain, placedAgain], dropped: 0 });
    expect(t.c.offered(T)).toBe(0);
  });
});

describe('a Close never rejects', () => {
  it('a read that throws where nothing guards it (a market whose field can not be read) is refused unreadable, the book released and the flag cleared', async () => {
    let broken = true;
    const boom = {
      get ticker(): string {
        throw new Error('x');
      },
    } as unknown as Market;
    const t = setup({}, { market: async () => (broken ? boom : market()) });
    expect(await t.c.close(T)).toEqual(UNREADABLE);
    expect(t.lines).toEqual([LINE_UNREADABLE]);
    expect(t.release).toHaveBeenCalledTimes(1);
    expect(t.intents).toEqual([]);
    broken = false;
    t.w.position = 0;
    expect(await t.c.close(T)).toEqual({ kind: 'flat', fractionLeft: false }); // not busy
  });
});
