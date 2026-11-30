import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, KalshiOrder, OrdersRead } from '../kalshi/orders';
import type { Market, MarketPosition, Positions } from '../kalshi/types';
import type { MarketFee } from '../ledger/order-fee';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, MAX_ORDER_PAGES, ORDER_PAGE_LIMIT, READ_DEADLINE_MS, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

/**
 * The order gateway's exposure reads and their refusals (docs/order-entry.md, "As built (step 9b-ii)"): the order of the reads, their
 * arguments, and each refusal. The counting itself is in gateway-exposure-count.test.ts and exposure.test.ts.
 */

const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const NOW = 1_800_000_000_000;
const TODAY = '2026-11-18';
const KEY = '11111111-2222-4333-8444-555555555555';
const GOOD = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 100, count: 100 } as const;

function marketOf(ticker: string, extra: Record<string, unknown> = {}): Market {
  return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], ...extra } as unknown as Market;
}

function position(ticker: string, count: number): MarketPosition {
  return { ticker, exchangeIndex: null, position: count, totalTraded: null, marketExposure: null, realizedPnl: null, feesPaid: null, lastUpdatedTs: null };
}

const positionsOf = (...markets: MarketPosition[]): Positions => ({ markets, events: [] });

function kalshiOrder(orderId: string, ticker = 'KXOTHER-1'): KalshiOrder {
  return { orderId, clientOrderId: '', ticker, bookSide: 'bid', status: 'resting', yesPrice: 100, fillCount: 0, remainingCount: 100, initialCount: 100 };
}

const page = (orders: KalshiOrder[], cursor = '', skipped = 0): OrdersRead => ({ kind: 'ok', orders, cursor, skipped });
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

type OrdersQuery = Parameters<GatewayOptions['orders']['getOrders']>[0];

interface Reads {
  timestamp?: () => Promise<number>;
  positions?: (eventTicker: string) => Promise<Positions>;
  /** Called for each page of either list; `q.eventTicker` tells which. */
  getOrders?: (q: OrdersQuery) => Promise<OrdersRead>;
  openOrders?: () => Promise<CommittedOrder[]>;
}

function setup(reads: Reads = {}, overrides: Partial<Omit<GatewayOptions, 'ledger'>> = {}, ledgerOverrides: Partial<GatewayLedger> = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: unknown[] = [];
  const recorded: unknown[] = [];
  const feeCalls: string[] = [];
  const dayCostCalls: string[] = [];
  /** Every read, in the order it was asked. */
  const calls: string[] = [];
  const orderQueries: OrdersQuery[] = [];
  const positionCalls: string[] = [];
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const ledger: GatewayLedger = {
    isReady: () => true,
    commitOrder: (input): Promise<OrderCommitResult> => {
      commits.push(input);
      return Promise.resolve('committed');
    },
    dayCost: (d) => {
      dayCostCalls.push(d);
      return Promise.resolve(0);
    },
    latestLocalDate: () => Promise.resolve(undefined),
    getOrder: () => Promise.resolve(undefined),
    openOrders: () => {
      calls.push('open-orders');
      return (reads.openOrders ?? ((): Promise<CommittedOrder[]> => Promise.resolve([])))();
    },
    ...ledgerOverrides,
  };
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      create: (r) => {
        created.push(r);
        return Promise.resolve(placed);
      },
      cancel: () => Promise.resolve({ kind: 'unknown' }),
      getOrders: (q) => {
        calls.push(q.eventTicker === undefined ? 'orders-account' : 'orders-event');
        orderQueries.push(q);
        return (reads.getOrders ?? ((): Promise<OrdersRead> => Promise.resolve(page([]))))(q);
      },
    },
    latch: { isLatched: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: { orderGroupId: () => 'group-1', onOrderRefused: () => undefined },
    ledger,
    steps: { record: (s) => void recorded.push(s) },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    // A live book around 2 cents, so the order here (1 cent) is inside the price band.
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 100, bestAsk: 300 }),
    market: (t) => Promise.resolve(marketOf(t)),
    feeOf: (t): Promise<MarketFee | undefined> => {
      feeCalls.push(t);
      return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
    },
    portfolio: {
      userDataTimestamp: () => {
        calls.push('timestamp');
        return (reads.timestamp ?? ((): Promise<number> => Promise.resolve(NOW)))();
      },
      positions: (eventTicker) => {
        calls.push('positions');
        positionCalls.push(eventTicker);
        return (reads.positions ?? ((): Promise<Positions> => Promise.resolve(positionsOf())))(eventTicker);
      },
    },
    account: () => 0,
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]),
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (l) => void logs.push(l),
    now: () => NOW,
    localDate: () => TODAY,
    newOrderKey: () => KEY,
    ...overrides,
  };
  return { gateway: createGateway(options), commits, logs, created, recorded, feeCalls, dayCostCalls, calls, orderQueries, positionCalls };
}

type Setup = ReturnType<typeof setup>;

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

/** A refusal: the exact result and line, and nothing committed, priced or sent. */
function expectNothingDone(s: Setup, reason: GatewayRefusal): void {
  expect(s.logs).toEqual([refusedLine(reason)]);
  expect(s.created).toEqual([]);
  expect(s.recorded).toEqual([]);
  expect(s.commits).toEqual([]);
  expect(s.feeCalls).toEqual([]);
  expect(s.dayCostCalls).toEqual([]);
}

async function expectRefused(s: Setup, reason: GatewayRefusal, intent: unknown = GOOD): Promise<void> {
  expect(await s.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expectNothingDone(s, reason);
}

/** Places an order under fake timers and lets the reads' deadline pass. */
async function placeAfterDeadline(s: Setup): Promise<unknown> {
  const p = s.gateway.place(GOOD);
  await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
  return p;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the exposure reads: the order and the arguments', () => {
  it('asks the timestamp before the positions, both orders reads and the store, and asks all of them', async () => {
    let release: (ms: number) => void = () => undefined;
    const s = setup({ timestamp: () => new Promise<number>((resolve) => (release = resolve)) });
    const placing = s.gateway.place(GOOD);
    await flush();
    expect(s.calls).toEqual(['timestamp']);
    release(NOW);
    expect(await placing).toMatchObject({ kind: 'placed' });
    expect(s.calls[0]).toBe('timestamp');
    expect([...s.calls.slice(1)].sort()).toEqual(['open-orders', 'orders-account', 'orders-event', 'positions']);
  });

  it('reads the positions of the market\'s own event', async () => {
    const s = setup({}, { market: (t) => Promise.resolve(marketOf(t, { eventTicker: 'KXOTHEREVENT' })) });
    await s.gateway.place(GOOD);
    expect(s.positionCalls).toEqual(['KXOTHEREVENT']);
  });

  it('reads the resting orders of the primary account, 1000 a page, with the event\'s ticker once and without it once', async () => {
    const s = setup();
    await s.gateway.place(GOOD);
    expect(ORDER_PAGE_LIMIT).toBe(1000);
    expect(MAX_ORDER_PAGES).toBe(5);
    expect(s.orderQueries).toHaveLength(2);
    expect(s.orderQueries).toContainEqual({ status: 'resting', subaccount: 0, limit: 1000, eventTicker: 'KXTEST' });
    expect(s.orderQueries).toContainEqual({ status: 'resting', subaccount: 0, limit: 1000 });
    for (const q of s.orderQueries) expect(Object.keys(q)).not.toContain('cursor');
  });

  it('passes the cursor of a page on to the next page, for each list', async () => {
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => Promise.resolve(page([], q.cursor === undefined ? `next-${q.eventTicker ?? 'account'}` : ''));
    const s = setup({ getOrders });
    expect(await s.gateway.place(GOOD)).toMatchObject({ kind: 'placed' });
    const event = s.orderQueries.filter((q) => q.eventTicker === 'KXTEST');
    const account = s.orderQueries.filter((q) => q.eventTicker === undefined);
    expect(event).toEqual([
      { status: 'resting', subaccount: 0, limit: 1000, eventTicker: 'KXTEST' },
      { status: 'resting', subaccount: 0, limit: 1000, eventTicker: 'KXTEST', cursor: 'next-KXTEST' },
    ]);
    expect(account).toEqual([
      { status: 'resting', subaccount: 0, limit: 1000 },
      { status: 'resting', subaccount: 0, limit: 1000, cursor: 'next-account' },
    ]);
  });

  it('places a 1-contract order when every read is fine and nothing is held', async () => {
    const s = setup();
    expect(await s.gateway.place(GOOD)).toMatchObject({ kind: 'placed', orderKey: KEY });
    expect(s.commits).toHaveLength(1);
    expect(s.created).toHaveLength(1);
  });
});

describe('the exposure reads: positions-unreadable (the timestamp)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses when the timestamp read rejects, and reads nothing else', async () => {
    const s = setup({ timestamp: () => Promise.reject(new Error('no read key')) });
    await expectRefused(s, 'positions-unreadable');
    expect(s.calls).toEqual(['timestamp']);
  });

  it('refuses when the timestamp read throws at once', async () => {
    const s = setup({
      timestamp: () => {
        throw new Error('no read key');
      },
    });
    await expectRefused(s, 'positions-unreadable');
  });

  it('refuses when the timestamp read does not answer within the deadline', async () => {
    vi.useFakeTimers();
    const s = setup({ timestamp: () => never<number>() });
    expect(await placeAfterDeadline(s)).toEqual({ kind: 'refused', reason: 'positions-unreadable' });
    expectNothingDone(s, 'positions-unreadable');
    expect(s.calls).toEqual(['timestamp']);
  });

  it('refuses a timestamp that is not a finite number', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1800000000000', null, undefined] as unknown[]) {
      const s = setup({ timestamp: () => Promise.resolve(bad as number) });
      await expectRefused(s, 'positions-unreadable');
      expect(s.calls).toEqual(['timestamp']);
    }
  });
});

describe('the exposure reads: positions-unreadable (the positions)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses when the positions read rejects', async () => {
    const s = setup({ positions: () => Promise.reject(new Error('503')) });
    await expectRefused(s, 'positions-unreadable');
  });

  it('refuses when the positions read does not answer within the deadline', async () => {
    vi.useFakeTimers();
    const s = setup({ positions: () => never<Positions>() });
    expect(await placeAfterDeadline(s)).toEqual({ kind: 'refused', reason: 'positions-unreadable' });
    expectNothingDone(s, 'positions-unreadable');
  });

  const unusable: [string, unknown][] = [
    ['no markets array', { events: [] }],
    ['markets that is not an array', { markets: 'none', events: [] }],
    ['the answer being null', null],
    ['a market listed twice', positionsOf(position('KXTEST-2', 100), position('KXTEST-2', 100))],
    ['a market listed twice, once flat', positionsOf(position('KXTEST-2', 0), position('KXTEST-2', 100))],
    ['a position that is not an integer (1.5)', positionsOf(position('KXTEST-2', 1.5))],
    ['a position that is NaN', positionsOf(position('KXTEST-2', Number.NaN))],
    ['a position that is not a safe integer (1e20)', positionsOf(position('KXTEST-2', 1e20))],
    ['a position that is a string', positionsOf({ ...position('KXTEST-2', 0), position: '100' as unknown as number })],
    ['a position of an empty ticker', positionsOf(position('', 100))],
    ['an entry that is not an object', { markets: [null], events: [] }],
  ];
  for (const [name, answer] of unusable) {
    it(`refuses ${name}`, async () => {
      const s = setup({ positions: () => Promise.resolve(answer as Positions) });
      await expectRefused(s, 'positions-unreadable');
    });
  }

  it('takes positions that are listed once each, a short and a long one among them', async () => {
    const s = setup({ positions: () => Promise.resolve(positionsOf(position('KXTEST-2', -100), position('KXTEST-3', 0))) });
    expect(await s.gateway.place(GOOD)).toMatchObject({ kind: 'placed' });
  });
});

describe('the exposure reads: orders-unreadable', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const list of ['the event\'s', 'the account\'s'] as const) {
    const isThis = (q: OrdersQuery): boolean => (list === 'the event\'s') === (q.eventTicker !== undefined);
    const otherwise = (): Promise<OrdersRead> => Promise.resolve(page([]));

    it(`refuses when ${list} orders read fails`, async () => {
      const s = setup({ getOrders: (q) => (isThis(q) ? Promise.resolve({ kind: 'failed', code: 'unreadable' }) : otherwise()) });
      await expectRefused(s, 'orders-unreadable');
    });

    it(`refuses when ${list} orders read rejects`, async () => {
      const s = setup({ getOrders: (q) => (isThis(q) ? Promise.reject(new Error('boom')) : otherwise()) });
      await expectRefused(s, 'orders-unreadable');
    });

    it(`refuses when ${list} orders read has an order that did not parse (skipped > 0)`, async () => {
      const s = setup({ getOrders: (q) => (isThis(q) ? Promise.resolve(page([], '', 1)) : otherwise()) });
      await expectRefused(s, 'orders-unreadable');
    });

    it(`refuses when ${list} orders read does not answer within the deadline`, async () => {
      vi.useFakeTimers();
      const s = setup({ getOrders: (q) => (isThis(q) ? never<OrdersRead>() : otherwise()) });
      expect(await placeAfterDeadline(s)).toEqual({ kind: 'refused', reason: 'orders-unreadable' });
      expectNothingDone(s, 'orders-unreadable');
    });
  }

  it('refuses when a later page has an order that did not parse', async () => {
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => Promise.resolve(q.cursor === undefined ? page([kalshiOrder('a')], 'c1') : page([], '', 2));
    await expectRefused(setup({ getOrders }), 'orders-unreadable');
  });

  it('refuses when a later page fails', async () => {
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => Promise.resolve(q.cursor === undefined ? page([], 'c1') : { kind: 'failed', code: 'unreadable' });
    await expectRefused(setup({ getOrders }), 'orders-unreadable');
  });

  it('refuses a list that repeats a cursor (it would page for ever)', async () => {
    const s = setup({ getOrders: () => Promise.resolve(page([], 'same')) });
    await expectRefused(s, 'orders-unreadable');
    // the first page, the second (which repeats the cursor): the walk stops there
    expect(s.orderQueries.filter((q) => q.eventTicker === undefined)).toHaveLength(2);
  });

  it('refuses a list that needs more than MAX_ORDER_PAGES pages', async () => {
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => Promise.resolve(page([], `c-${q.cursor ?? 'start'}`));
    const s = setup({ getOrders });
    await expectRefused(s, 'orders-unreadable');
    expect(s.orderQueries.filter((q) => q.eventTicker === undefined)).toHaveLength(MAX_ORDER_PAGES);
  });

  it('reads a list of exactly MAX_ORDER_PAGES pages that ends on the last one', async () => {
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => {
      const n = q.cursor === undefined ? 1 : Number(q.cursor.slice(1)) + 1;
      return Promise.resolve(page([], n < MAX_ORDER_PAGES ? `p${n}` : ''));
    };
    const s = setup({ getOrders });
    expect(await s.gateway.place(GOOD)).toMatchObject({ kind: 'placed' });
    expect(s.orderQueries.filter((q) => q.eventTicker === undefined)).toHaveLength(MAX_ORDER_PAGES);
  });

  it('reads a list spread over several pages whole: orders on every page count', async () => {
    const pages = new Map<string | undefined, OrdersRead>([
      [undefined, page([kalshiOrder('a')], 'c1')],
      ['c1', page([kalshiOrder('b')], 'c2')],
      ['c2', page([kalshiOrder('c')], '')],
    ]);
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => (q.eventTicker === undefined ? Promise.resolve(pages.get(q.cursor) ?? page([], '', 1)) : Promise.resolve(page([])));
    const s = setup({ getOrders });
    // three resting orders in the account, and the new one: the open-orders cap of 3 refuses it only if all three pages were read
    await expectRefused(s, 'open-orders-cap');
    expect(s.orderQueries.filter((q) => q.eventTicker === undefined).map((q) => q.cursor)).toEqual([undefined, 'c1', 'c2']);
  });

  it('places an order when a list spread over several pages ends with fewer orders than the cap', async () => {
    const pages = new Map<string | undefined, OrdersRead>([
      [undefined, page([kalshiOrder('a')], 'c1')],
      ['c1', page([kalshiOrder('b')], '')],
    ]);
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => (q.eventTicker === undefined ? Promise.resolve(pages.get(q.cursor) ?? page([], '', 1)) : Promise.resolve(page([])));
    expect(await setup({ getOrders }).gateway.place(GOOD)).toMatchObject({ kind: 'placed' });
  });
});

describe('the exposure reads: the account\'s list first, then the event\'s, each with its own deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const delayed = (ms: number): Promise<OrdersRead> => new Promise<OrdersRead>((resolve) => setTimeout(() => resolve(page([])), ms));

  it('asks the account\'s first page, and asks the event\'s first page only after the account\'s has been answered', async () => {
    const releases: ((r: OrdersRead) => void)[] = [];
    const s = setup({ getOrders: () => new Promise<OrdersRead>((resolve) => releases.push(resolve)) });
    const placing = s.gateway.place(GOOD);
    await flush();
    expect(s.orderQueries).toEqual([{ status: 'resting', subaccount: 0, limit: 1000 }]);
    expect(s.calls).toContain('orders-account');
    expect(s.calls).not.toContain('orders-event');
    releases[0]?.(page([]));
    await flush();
    expect(s.orderQueries).toHaveLength(2);
    expect(s.orderQueries[1]).toEqual({ status: 'resting', subaccount: 0, limit: 1000, eventTicker: 'KXTEST' });
    releases[1]?.(page([]));
    expect(await placing).toMatchObject({ kind: 'placed' });
  });

  it('asks every page of the account\'s list before the event\'s first page', async () => {
    const getOrders = (q: OrdersQuery): Promise<OrdersRead> => {
      if (q.eventTicker !== undefined) return Promise.resolve(page([]));
      return Promise.resolve(q.cursor === undefined ? page([], 'c1') : q.cursor === 'c1' ? page([], 'c2') : page([]));
    };
    const s = setup({ getOrders });
    expect(await s.gateway.place(GOOD)).toMatchObject({ kind: 'placed' });
    expect(s.orderQueries.map((q) => [q.eventTicker, q.cursor])).toEqual([
      [undefined, undefined],
      [undefined, 'c1'],
      [undefined, 'c2'],
      ['KXTEST', undefined],
    ]);
  });

  const accountFailures: [string, (q: OrdersQuery) => Promise<OrdersRead>][] = [
    ['fails', () => Promise.resolve({ kind: 'failed', code: 'unreadable' })],
    ['rejects', () => Promise.reject(new Error('boom'))],
    ['has an order that did not parse (skipped > 0)', () => Promise.resolve(page([], '', 1))],
    ['fails on a later page', (q) => Promise.resolve(q.cursor === undefined ? page([], 'c1') : { kind: 'failed', code: 'unreadable' })],
    ['skips an order on a later page', (q) => Promise.resolve(q.cursor === undefined ? page([], 'c1') : page([], '', 1))],
    ['repeats a cursor', () => Promise.resolve(page([], 'same'))],
  ];
  for (const [name, account] of accountFailures) {
    it(`never asks for the event's list when the account's list ${name}`, async () => {
      const s = setup({ getOrders: (q) => (q.eventTicker === undefined ? account(q) : Promise.resolve(page([]))) });
      await expectRefused(s, 'orders-unreadable');
      expect(s.calls).not.toContain('orders-event');
      expect(s.orderQueries.every((q) => q.eventTicker === undefined)).toBe(true);
    });
  }

  it('never asks for the event\'s list when the account\'s list does not answer within the deadline', async () => {
    vi.useFakeTimers();
    const s = setup({ getOrders: (q) => (q.eventTicker === undefined ? never<OrdersRead>() : Promise.resolve(page([]))) });
    expect(await placeAfterDeadline(s)).toEqual({ kind: 'refused', reason: 'orders-unreadable' });
    expectNothingDone(s, 'orders-unreadable');
    expect(s.calls).not.toContain('orders-event');
    expect(s.orderQueries).toHaveLength(1);
  });

  it('never asks for the event\'s list when the account\'s list needs more than MAX_ORDER_PAGES pages', async () => {
    const s = setup({ getOrders: (q) => Promise.resolve(page([], `c-${q.cursor ?? 'start'}`)) });
    await expectRefused(s, 'orders-unreadable');
    expect(s.calls).not.toContain('orders-event');
  });

  it('still asks the event\'s list when the account\'s reads whole, and refuses when only the event\'s fails', async () => {
    const s = setup({ getOrders: (q) => (q.eventTicker === undefined ? Promise.resolve(page([])) : Promise.resolve({ kind: 'failed', code: 'unreadable' })) });
    await expectRefused(s, 'orders-unreadable');
    expect(s.calls.filter((c) => c === 'orders-account')).toHaveLength(1);
    expect(s.calls.filter((c) => c === 'orders-event')).toHaveLength(1);
  });

  it('gives each list its own deadline: an account list answering at 19 s and an event list answering 19 s later still pass', async () => {
    vi.useFakeTimers();
    const wait = READ_DEADLINE_MS - 1000;
    expect(wait).toBe(19_000);
    const s = setup({ getOrders: () => delayed(wait) });
    const placing = s.gateway.place(GOOD);
    await vi.advanceTimersByTimeAsync(wait);
    // the account's list has answered; the event's has just been asked
    expect(s.orderQueries).toHaveLength(2);
    expect(s.orderQueries[1]).toMatchObject({ eventTicker: 'KXTEST' });
    await vi.advanceTimersByTimeAsync(wait);
    expect(await placing).toMatchObject({ kind: 'placed' });
    expect(s.created).toHaveLength(1);
  });

  it('refuses an event list that does not answer within its own deadline, after an account list that answered at 19 s', async () => {
    vi.useFakeTimers();
    const wait = READ_DEADLINE_MS - 1000;
    const s = setup({ getOrders: (q) => (q.eventTicker === undefined ? delayed(wait) : never<OrdersRead>()) });
    const placing = s.gateway.place(GOOD);
    await vi.advanceTimersByTimeAsync(wait);
    expect(s.orderQueries).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(await placing).toEqual({ kind: 'refused', reason: 'orders-unreadable' });
    expectNothingDone(s, 'orders-unreadable');
  });

  it('still reads the positions and the store\'s open orders while the account\'s list is being read', async () => {
    let release: (r: OrdersRead) => void = () => undefined;
    const s = setup({ getOrders: (q) => (q.eventTicker === undefined ? new Promise<OrdersRead>((resolve) => (release = resolve)) : Promise.resolve(page([]))) });
    const placing = s.gateway.place(GOOD);
    await flush();
    expect([...s.calls].sort()).toEqual(['open-orders', 'orders-account', 'positions', 'timestamp']);
    release(page([]));
    expect(await placing).toMatchObject({ kind: 'placed' });
  });
});

describe('the exposure reads: store-failed', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses when the store\'s open orders read rejects', async () => {
    await expectRefused(setup({ openOrders: () => Promise.reject(new Error('store down')) }), 'store-failed');
  });

  it('refuses when the store\'s open orders read does not answer within the deadline', async () => {
    vi.useFakeTimers();
    const s = setup({ openOrders: () => never<CommittedOrder[]>() });
    expect(await placeAfterDeadline(s)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expectNothingDone(s, 'store-failed');
  });

  it('refuses when the store\'s open orders answer is not a list', async () => {
    await expectRefused(setup({ openOrders: () => Promise.resolve(undefined as unknown as CommittedOrder[]) }), 'store-failed');
  });
});

describe('the exposure reads: where they sit among the checks', () => {
  it('names positions-unreadable before orders-unreadable and store-failed when several reads fail', async () => {
    const s = setup({
      positions: () => Promise.reject(new Error('503')),
      getOrders: () => Promise.resolve({ kind: 'failed', code: 'unreadable' }),
      openOrders: () => Promise.reject(new Error('store down')),
    });
    await expectRefused(s, 'positions-unreadable');
  });

  it('names orders-unreadable before store-failed when both fail', async () => {
    const s = setup({
      getOrders: () => Promise.resolve({ kind: 'failed', code: 'unreadable' }),
      openOrders: () => Promise.reject(new Error('store down')),
    });
    await expectRefused(s, 'orders-unreadable');
  });

  it('reads nothing when the per-order cap refuses first', async () => {
    const s = setup({ timestamp: () => Promise.reject(new Error('no read key')) });
    await expectRefused(s, 'per-order-cap', { ...GOOD, count: 200 });
    expect(s.calls).toEqual([]);
  });

  it('reads nothing when the day\'s orders are not checked (orders-not-checked comes first)', async () => {
    const s = setup({ timestamp: () => Promise.reject(new Error('no read key')) }, { ordersChecked: () => false });
    await expectRefused(s, 'orders-not-checked');
    expect(s.calls).toEqual([]);
  });

  it('reads nothing when the ledger is not ready (orders-not-checked comes first)', async () => {
    const s = setup({ timestamp: () => Promise.reject(new Error('no read key')) }, {}, { isReady: () => false });
    await expectRefused(s, 'orders-not-checked');
    expect(s.calls).toEqual([]);
  });

  it('reads the fee only after the reads: a failed read never reaches unpriced', async () => {
    const s = setup({ positions: () => Promise.reject(new Error('503')) }, { feeOf: () => Promise.resolve(undefined) });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'positions-unreadable' });
    expect(s.logs).toEqual([refusedLine('positions-unreadable')]);
  });

  it('reaches the fee read when the reads are fine: an unpriced market is refused unpriced', async () => {
    const s = setup({}, { feeOf: () => Promise.resolve(undefined) });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'unpriced' });
    expect(s.calls).toHaveLength(5);
  });
});
