import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { KalshiOrder, OrderClient, OrderRead, OrdersRead } from '../kalshi/orders';
import type { PrivateOrderUpdate } from '../live/private-messages';
import { maxOrderCost, maxOrderFee } from './order-cost';
import type { MarketFee } from './order-fee';
import { MAX_MONEY } from './order-events';
import { MAX_KNOWN_IDS, MAX_PASSES, OrderReconciler, type OrderReconcilerOptions } from './order-reconciler';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from './types';

// How the order reconciler compares a private-feed update (onUpdate) with the store's order and re-prices an order that grew on Kalshi
// (KaDesk's decision 28): which updates are compared, how the order is found, what the amended row holds, what is kept and retried, what is
// remembered. Everything here is synthetic.

const NOW = 1_800_000_000_000;
const MIDNIGHT = 1_799_990_000_123;
const COMMITTED = NOW - 7777;
const OID = 'ORD-1';
const OID2 = 'ORD-2';
const OID3 = 'ORD-3';
const TICKER = 'TICK-1';
const UUID1 = 'a1b2c3d4-0000-4000-8000-000000000001';
const TEN_MIN = 600_000;

const CHECKED_0_0 = "ledger: today's orders on Kalshi are checked (0 added from elsewhere, 0 still to add)";
const AMENDED = 'ledger: an order changed on Kalshi is counted at its new maximum';
const AMEND_UNPRICED = 'ledger: an order changed on Kalshi could not be priced (its fee is unknown); no new order goes until it is';
const AMEND_UNRECORDABLE = "ledger: an order changed on Kalshi could not be recorded (improvedbroccoli can't take its price or count); no new order goes until it is";
const AMEND_FAILED = 'ledger: an order update could not be compared with the store yet; trying again';

function dec(text: string): ExactDecimal {
  const d = parseExactDecimal(text);
  if (d === null) throw new Error(`bad decimal ${text}`);
  return d;
}
const MULT = dec('0.07');
const MULT2 = dec('0.035');
/** So large that the fee bound is beyond a safe integer. */
const HUGE = dec('1' + '0'.repeat(40));

/** The most fee for an order, which must be priceable. */
function bound(mult: ExactDecimal, side: 'bid' | 'ask', yes: number, count: number): number {
  const f = maxOrderFee(mult, side, yes, count);
  if (f === undefined) throw new Error('unpriceable');
  return f;
}

type FakeFee = { eventTicker: string; largestSince: ReturnType<typeof vi.fn<(fromMs: number) => ExactDecimal | undefined>> };
function marketFee(mult: ExactDecimal | undefined = MULT, eventTicker = 'EVT-1'): FakeFee {
  return { eventTicker, largestSince: vi.fn<(fromMs: number) => ExactDecimal | undefined>(() => mult) };
}

function kalshiOrder(over: Partial<KalshiOrder> = {}): KalshiOrder {
  return {
    orderId: OID,
    clientOrderId: UUID1,
    ticker: TICKER,
    bookSide: 'bid',
    status: 'resting',
    yesPrice: 4000,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    createdTimeMs: NOW - 1000,
    ...over,
  };
}

/**
 * The order the store holds: a bid at $0.40 for 1 contract, counted at that. Its counted cost is its largest price paid times its
 * largest count unless a test says otherwise.
 */
function held(over: Partial<CommittedOrder> = {}): CommittedOrder {
  const order: CommittedOrder = {
    orderKey: UUID1,
    source: 'improvedbroccoli',
    subaccount: 0,
    ticker: TICKER,
    eventTicker: 'EVT-1',
    bookSide: 'bid',
    yesPrice: 4000,
    count: 100,
    immediateClose: false,
    maxCost: 400_000,
    maxFee: 26_900,
    localDate: 'D1',
    committedAtMs: COMMITTED,
    state: 'accepted',
    stateAtMs: NOW - 4000,
    orderId: OID,
    countedCost: 400_000,
    countedFee: 26_900,
    largestPaid: 4000,
    largestCount: 100,
    ...over,
  };
  if (over.countedCost === undefined) order.countedCost = order.largestPaid * order.largestCount;
  return order;
}

function update(over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate {
  return {
    orderId: OID,
    clientOrderId: UUID1,
    ticker: TICKER,
    status: 'resting',
    bookSide: 'bid',
    yesPrice: 4000,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    ...over,
  };
}

/** An update that names a total count (initial and remaining). */
function counted(count: number, over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate {
  return update({ initialCount: count, remainingCount: count, ...over });
}

/** An amended step: the largest price (a yes price) and count, the new maximum cost and fee, dated by the fake `localDate` of its time. */
function amended(orderKey: string, yesPrice: number, count: number, maxCost: number, maxFee: number, atMs = NOW, localDate = `D${atMs}`): OrderStepInput {
  return { orderKey, kind: 'amended', atMs, yesPrice, count, maxCost, maxFee, localDate };
}

/** The amended steps among everything recorded. */
function amendedSteps(): OrderStepInput[] {
  return recorded.flat().filter((s) => s.kind === 'amended');
}

function page(orders: KalshiOrder[], cursor = '', skipped = 0): OrdersRead {
  return { kind: 'ok', orders, cursor, skipped };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

class FakeLedger {
  ready = true;
  held = new Map<string, CommittedOrder>();
  keys = new Map<string, string>();
  open: CommittedOrder[] = [];
  isReady = vi.fn((): boolean => this.ready);
  getOrder = vi.fn(async (key: string): Promise<CommittedOrder | undefined> => this.held.get(key));
  orderKeyFor = vi.fn(async (orderId: string): Promise<string | undefined> => this.keys.get(orderId));
  commitOrder = vi.fn(async (_input: OrderCommitInput): Promise<OrderCommitResult> => 'committed');
  openOrders = vi.fn(async (): Promise<CommittedOrder[]> => this.open);
  /** Both reads answer from the maps again. */
  heal(): void {
    this.getOrder.mockImplementation(async (key: string) => this.held.get(key));
    this.orderKeyFor.mockImplementation(async (orderId: string) => this.keys.get(orderId));
  }
}

class FakeOrders {
  getOrders = vi.fn(async (_q: Parameters<OrderClient['getOrders']>[0]): Promise<OrdersRead> => page([]));
  getHistoricalOrders = vi.fn(async (_q: Parameters<OrderClient['getHistoricalOrders']>[0]): Promise<OrdersRead> => page([]));
  historicalCutoff = vi.fn(async (): Promise<Awaited<ReturnType<OrderClient['historicalCutoff']>>> => ({ kind: 'ok', ordersUpdatedMs: MIDNIGHT }));
  reads = new Map<string, OrderRead>();
  getOrder = vi.fn(async (id: string): Promise<OrderRead> => this.reads.get(id) ?? { kind: 'not-found' });
}

let ledger: FakeLedger;
let orders: FakeOrders;
let recorded: OrderStepInput[][];
let lines: string[];
let clock: number;
let pendingSteps: () => number;
let feedLive: () => boolean;
let fee: FakeFee;
let feeOf: ReturnType<typeof vi.fn<(ticker: string) => Promise<MarketFee | undefined>>>;
let rec: OrderReconciler | undefined;

function make(over: Partial<OrderReconcilerOptions> = {}): OrderReconciler {
  rec = new OrderReconciler({
    ledger,
    orders,
    steps: {
      record: (s) => void recorded.push([...s]),
      pending: () => pendingSteps(),
    },
    feeOf,
    feedLive: () => feedLive(),
    log: (l) => void lines.push(l),
    now: () => clock,
    localDate: (ms) => `D${ms}`,
    localMidnight: () => MIDNIGHT,
    ...over,
  });
  return rec;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0);
}

/** One round, to its end. */
async function run(r: OrderReconciler): Promise<void> {
  ledger.ready = true;
  await r.runNow();
  await flush();
}

/** A reconciler whose check has succeeded (nothing listed), with the records and lines of that cleared. */
async function checked(over: Partial<OrderReconcilerOptions> = {}): Promise<OrderReconciler> {
  const r = make(over);
  await run(r);
  expect(r.ready()).toBe(true);
  expect(lines).toEqual([CHECKED_0_0]);
  lines = [];
  recorded = [];
  ledger.isReady.mockClear();
  orders.getOrders.mockClear();
  orders.getOrder.mockClear();
  return r;
}

/** The store holds `o` under `key`, found by its Kalshi order ID. */
function store(o: CommittedOrder, key = 'found-key', orderId = OID): void {
  ledger.keys.set(orderId, key);
  ledger.held.set(key, { ...o, orderKey: key });
}

/** An update reaches the reconciler, and it is compared. */
async function feed(r: OrderReconciler, u: PrivateOrderUpdate): Promise<void> {
  r.onUpdate(u);
  await flush();
}

/** A check round (asked for by recheck(), 3 s after the last) in which Kalshi lists these orders. */
async function roundListing(r: OrderReconciler, listed: KalshiOrder[]): Promise<void> {
  orders.getOrders.mockResolvedValue(page(listed));
  clock += 3000;
  r.recheck();
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  clock = NOW;
  ledger = new FakeLedger();
  orders = new FakeOrders();
  recorded = [];
  lines = [];
  pendingSteps = () => 0;
  feedLive = () => true;
  fee = marketFee();
  feeOf = vi.fn<(ticker: string) => Promise<MarketFee | undefined>>(async () => fee);
});

afterEach(() => {
  rec?.stop();
  rec = undefined;
  vi.useRealTimers();
});

describe('onUpdate: updates that are ignored', () => {
  it('ignores an update after stop()', async () => {
    store(held());
    const r = await checked();
    r.stop();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
  });

  it.each([
    ['an empty order ID', ''],
    ['a non-string order ID', 5 as unknown as string],
  ])('ignores an update with %s', async (_n, orderId) => {
    store(held());
    const r = await checked();
    await feed(r, update({ orderId, yesPrice: 4500 }));
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(true);
  });

  it('ignores an update of an order remembered as old (and compares another order)', async () => {
    orders.getOrders.mockResolvedValue(page([kalshiOrder({ createdTimeMs: MIDNIGHT - 1 })]));
    const r = make();
    await run(r);
    expect(r.ready()).toBe(true);
    ledger.orderKeyFor.mockClear();
    ledger.getOrder.mockClear();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.getOrder).not.toHaveBeenCalled();
    await feed(r, update({ orderId: OID2, yesPrice: 4500 }));
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID2]]);
  });

  it('ignores an update of an order known to lack (and compares another order)', async () => {
    const r = make();
    ledger.ready = false;
    r.onLacked({ orderKey: 'feed-key', kind: 'executed', atMs: NOW, orderId: OID });
    await flush();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(r.ready()).toBe(false);
    await feed(r, update({ orderId: OID2, yesPrice: 4500 }));
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID2]]);
  });

  it('swallows a throw inside (a malformed update), and goes on', async () => {
    store(held());
    const r = await checked();
    expect(() => r.onUpdate(null as unknown as PrivateOrderUpdate)).not.toThrow();
    expect(() => r.onUpdate({} as PrivateOrderUpdate)).not.toThrow();
    await flush();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(r.ready()).toBe(true);
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toHaveLength(1);
  });
});

describe('onUpdate: what is compared', () => {
  it('has the documented size for the remembered orders', () => {
    expect(MAX_KNOWN_IDS).toBe(10_000);
  });

  it('compares an update at once, without a round, and tells ready() while it runs', async () => {
    store(held());
    const r = await checked();
    const pending = deferred<string | undefined>();
    ledger.orderKeyFor.mockImplementation(() => pending.promise);
    r.onUpdate(update({ yesPrice: 4500 }));
    await flush();
    expect(r.ready()).toBe(false);
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID]]);
    pending.resolve('found-key');
    await flush();
    expect(r.ready()).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(ledger.isReady).not.toHaveBeenCalled();
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('has ready() false while a comparison that finds nothing runs, then true again', async () => {
    const r = await checked();
    const pending = deferred<string | undefined>();
    ledger.orderKeyFor.mockImplementation(() => pending.promise);
    r.onUpdate(update());
    await flush();
    expect(r.ready()).toBe(false);
    pending.resolve(undefined);
    await flush();
    expect(r.ready()).toBe(true);
  });

  it('has ready() true again after a comparison that throws (and keeps the change)', async () => {
    store(held());
    const r = await checked();
    ledger.orderKeyFor.mockImplementation(async () => Promise.reject(new Error('read failed')));
    await feed(r, update({ yesPrice: 4500 }));
    expect(r.ready()).toBe(false); // the change is kept, not the comparison running
    ledger.heal();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(r.ready()).toBe(true);
  });

  it('does not compare an update that raises neither the remembered paid price nor the count', async () => {
    store(held());
    const r = await checked();
    await feed(r, update()); // not grown: remembered at the store's largest
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, update()); // the same
    await feed(r, update({ yesPrice: 3000 })); // a lower price
    await feed(r, counted(50)); // a lower count
    await feed(r, update({ fillCount: 100, remainingCount: 0 })); // the count: filled plus remaining, 100
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(ledger.getOrder).toHaveBeenCalledTimes(2); // found, then read again for the comparison
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('compares an update that raises the remembered paid price by one, or the count by one', async () => {
    store(held());
    const r = await checked();
    await feed(r, update());
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, update({ yesPrice: 4001 }));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
    await feed(r, counted(101));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(3);
  });

  it('judges a remembered ask update by its paid price (a lower yes price raises it)', async () => {
    store(held({ bookSide: 'ask', yesPrice: 6000, largestPaid: 4000 }));
    const r = await checked();
    await feed(r, update({ bookSide: 'ask', yesPrice: 6000 }));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, update({ bookSide: 'ask', yesPrice: 6500 })); // paid less
    await feed(r, update({ bookSide: 'ask', yesPrice: 6000 }));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, update({ bookSide: 'ask', yesPrice: 5999 })); // paid more
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
  });

  it('remembers the larger of the store paid price and the update, so a later update at the store largest is not compared', async () => {
    store(held({ largestPaid: 4500, largestCount: 300 }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4000 })); // below the store's largest: remembered at 4500 and 300
    await feed(r, update({ yesPrice: 4500 }));
    await feed(r, counted(300, { yesPrice: 4500 }));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, counted(301, { yesPrice: 4500 }));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
  });
});

describe('the comparison: finding the order', () => {
  it('finds the order by its Kalshi order ID first, then reads it by that key', async () => {
    store(held({ yesPrice: 4000 }), 'found-key');
    ledger.held.set(UUID1, held({ orderKey: UUID1, largestPaid: 9000 })); // the client order ID's key is not looked at
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID]]);
    expect(ledger.getOrder.mock.calls).toEqual([['found-key'], ['found-key']]); // found, then read again for the comparison
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });

  it('else finds it by the key its client order ID names', async () => {
    ledger.held.set(UUID1, held({ orderKey: UUID1, orderId: OID }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID]]);
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [UUID1]]);
    expect(recorded).toEqual([[amended(UUID1, 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });

  it('finds an order committed but never sent (no Kalshi order ID) by its client order ID', async () => {
    ledger.held.set(UUID1, held({ orderKey: UUID1, orderId: undefined, state: 'committed' }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [UUID1]]);
    expect(recorded).toEqual([[amended(UUID1, 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });

  it('else finds an order with no UUID client order ID by kalshi:<order ID>', async () => {
    ledger.held.set(`kalshi:${OID}`, held({ orderKey: `kalshi:${OID}`, source: 'kalshi' }));
    const r = await checked();
    await feed(r, update({ clientOrderId: 'client-1', yesPrice: 4500 }));
    expect(ledger.getOrder.mock.calls).toEqual([[`kalshi:${OID}`], [`kalshi:${OID}`]]);
    expect(recorded).toEqual([[amended(`kalshi:${OID}`, 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });

  it('keeps a reused client order ID apart: the order held under it is another Kalshi order, so kalshi:<order ID> is read', async () => {
    ledger.held.set(UUID1, held({ orderKey: UUID1, orderId: 'OTHER-ORDER', largestPaid: 9000 }));
    ledger.held.set(`kalshi:${OID}`, held({ orderKey: `kalshi:${OID}`, source: 'kalshi' }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [`kalshi:${OID}`], [`kalshi:${OID}`]]);
    expect(recorded).toEqual([[amended(`kalshi:${OID}`, 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });

  it('writes nothing for a reused client order ID when kalshi:<order ID> is not held either', async () => {
    ledger.held.set(UUID1, held({ orderKey: UUID1, orderId: 'OTHER-ORDER' }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [`kalshi:${OID}`]]);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(r.ready()).toBe(true);
  });

  it('writes nothing for an order the store does not hold, and does not remember it', async () => {
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID]]);
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1]]);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await feed(r, update({ yesPrice: 4500 })); // compared again
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
  });
});

describe('the comparison: an order that has not grown', () => {
  it.each([
    ['the same price and count', update(), {}],
    ['a lower bid price', update({ yesPrice: 3999 }), {}],
    ['a lower count', counted(99), {}],
    ['a count whose filled plus remaining is the same', update({ initialCount: 50, fillCount: 40, remainingCount: 60 }), {}],
    ['a price below the store largest paid', update({ yesPrice: 4400 }), { largestPaid: 4500 }],
    ['a count below the store largest count', counted(250), { largestCount: 300 }],
    ['an ask at the same yes price', update({ bookSide: 'ask', yesPrice: 6000 }), { bookSide: 'ask', yesPrice: 6000 }],
    ['an ask at a higher yes price (paid less)', update({ bookSide: 'ask', yesPrice: 6500 }), { bookSide: 'ask', yesPrice: 6000 }],
  ] as Array<[string, PrivateOrderUpdate, Partial<CommittedOrder>]>)('writes nothing for %s, and remembers it', async (_n, u, storeOver) => {
    store(held(storeOver));
    const r = await checked();
    await feed(r, u);
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(ledger.getOrder).toHaveBeenCalledTimes(2); // found, then read again for the comparison
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await feed(r, u); // remembered: not compared again
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
  });
});

describe('the comparison: an order that grew', () => {
  it('writes one amended step for a bid at a higher price, then the line', async () => {
    store(held());
    clock = NOW + 123;
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(feeOf.mock.calls).toEqual([[TICKER]]);
    expect(fee.largestSince.mock.calls).toEqual([[COMMITTED]]); // from the order's commit
    const maxFee = bound(MULT, 'bid', 4500, 100);
    expect(maxFee).toBeGreaterThan(0);
    expect(recorded).toEqual([
      [{ orderKey: 'found-key', kind: 'amended', atMs: NOW + 123, yesPrice: 4500, count: 100, maxCost: 450_000, maxFee, localDate: `D${NOW + 123}` }],
    ]);
    expect(lines).toEqual([AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes an amended step for a price one higher', async () => {
    store(held());
    const r = await checked();
    await feed(r, update({ yesPrice: 4001 }));
    expect(recorded).toEqual([[amended('found-key', 4001, 100, 400_100, bound(MULT, 'bid', 4001, 100))]]);
  });

  it('writes an amended step for an ask at a lower yes price (the price paid is the larger)', async () => {
    store(held({ bookSide: 'ask', yesPrice: 6000, largestPaid: 4000 }));
    const r = await checked();
    await feed(r, update({ bookSide: 'ask', yesPrice: 5500 }));
    const maxFee = bound(MULT, 'ask', 5500, 100);
    expect(maxOrderCost('ask', 5500, 100)).toBe(450_000);
    expect(recorded).toEqual([[amended('found-key', 5500, 100, 450_000, maxFee)]]);
    expect(lines).toEqual([AMENDED]);
  });

  it('writes an amended step for a count one higher, and takes the count as the larger of the initial and the filled plus remaining', async () => {
    store(held());
    const r = await checked();
    await feed(r, counted(101));
    expect(recorded).toEqual([[amended('found-key', 4000, 101, 404_000, bound(MULT, 'bid', 4000, 101))]]);
  });

  it('takes the filled plus remaining count when it is the larger', async () => {
    store(held());
    const r = await checked();
    await feed(r, update({ initialCount: 100, fillCount: 30, remainingCount: 90 }));
    expect(recorded).toEqual([[amended('found-key', 4000, 120, 480_000, bound(MULT, 'bid', 4000, 120))]]);
  });

  it('takes the initial count when it is the larger', async () => {
    store(held());
    const r = await checked();
    await feed(r, update({ initialCount: 150, fillCount: 0, remainingCount: 100 }));
    expect(recorded).toEqual([[amended('found-key', 4000, 150, 600_000, bound(MULT, 'bid', 4000, 150))]]);
  });

  it('prices a count increase at the largest price paid the store has, and the step holds that largest price and the new count', async () => {
    store(held({ largestPaid: 4500, largestCount: 100 }));
    const r = await checked();
    await feed(r, counted(200, { yesPrice: 4200 }));
    const maxFee = bound(MULT, 'bid', 4500, 200);
    expect(maxFee).not.toBe(bound(MULT, 'bid', 4200, 200));
    expect(recorded).toEqual([[amended('found-key', 4500, 200, 900_000, maxFee)]]);
  });

  it('prices a price increase at the largest count the store has, and the step holds the new price and that largest count', async () => {
    store(held({ largestPaid: 4000, largestCount: 300 }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    const maxFee = bound(MULT, 'bid', 4500, 300);
    expect(maxFee).not.toBe(bound(MULT, 'bid', 4500, 100));
    expect(recorded).toEqual([[amended('found-key', 4500, 300, 1_350_000, maxFee)]]);
  });

  it('prices an ask over the largest paid price and count, as a yes price', async () => {
    store(held({ bookSide: 'ask', yesPrice: 6000, largestPaid: 4500, largestCount: 100 }));
    const r = await checked();
    await feed(r, counted(200, { bookSide: 'ask', yesPrice: 5800 })); // paid 4200, below the store's 4500
    expect(maxOrderCost('ask', 5500, 200)).toBe(900_000);
    const maxFee = bound(MULT, 'ask', 5500, 200);
    expect(maxFee).not.toBe(bound(MULT, 'ask', 5800, 200));
    expect(recorded).toEqual([[amended('found-key', 5500, 200, 900_000, maxFee)]]);
  });

  it('prices at the store largest when the update has a bid price of 0 or a count below 1 (nothing there is unrecordable)', async () => {
    store(held(), 'k1', OID);
    store(held(), 'k2', OID2);
    const r = await checked();
    await feed(r, counted(200, { yesPrice: 0 })); // a count raise at the store's 4000
    await feed(r, update({ orderId: OID2, yesPrice: 5000, initialCount: 0, fillCount: 0, remainingCount: 0 })); // a price raise at the store's 100
    expect(recorded).toEqual([
      [amended('k1', 4000, 200, 800_000, bound(MULT, 'bid', 4000, 200))],
      [amended('k2', 5000, 100, 500_000, bound(MULT, 'bid', 5000, 100))],
    ]);
    expect(lines).toEqual([AMENDED]);
  });

  it('uses the multiplier from the order commit on, and the fee of the order market', async () => {
    store(held({ committedAtMs: NOW - 99_999, ticker: 'TICK-9' }));
    feeOf.mockImplementation(async () => marketFee(MULT2, 'EVT-9'));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(feeOf.mock.calls).toEqual([['TICK-9']]);
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT2, 'bid', 4500, 100))]]);
    expect(bound(MULT2, 'bid', 4500, 100)).not.toBe(bound(MULT, 'bid', 4500, 100));
  });

  it('stamps the step with the time it is written at', async () => {
    store(held());
    const r = await checked();
    clock = NOW + 4321;
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded[0]?.[0]?.atMs).toBe(NOW + 4321);
  });

  it('remembers the order at its new largest, so a second equal update is not compared', async () => {
    store(held());
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toHaveLength(1);
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, update({ yesPrice: 4500 }));
    await feed(r, update({ yesPrice: 4200 })); // lower than remembered, though above the (unchanged) store
    await feed(r, counted(100, { yesPrice: 4500 }));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    await feed(r, update({ yesPrice: 4600 })); // a new largest
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toEqual([amended('found-key', 4600, 100, 460_000, bound(MULT, 'bid', 4600, 100))]);
  });

  it('remembers the new largest count too', async () => {
    store(held());
    const r = await checked();
    await feed(r, counted(200));
    await feed(r, counted(150));
    await feed(r, counted(200));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, counted(201));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
  });

  it('says the line once every 10 minutes, however many orders change', async () => {
    store(held(), 'k1', OID);
    store(held(), 'k2', OID2);
    store(held(), 'k3', OID3);
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(lines).toEqual([AMENDED]);
    clock = NOW + TEN_MIN - 1;
    await feed(r, update({ orderId: OID2, yesPrice: 4500 }));
    expect(recorded).toHaveLength(2);
    expect(lines).toEqual([AMENDED]);
    clock = NOW + TEN_MIN;
    await feed(r, update({ orderId: OID3, yesPrice: 4500 }));
    expect(recorded).toHaveLength(3);
    expect(lines).toEqual([AMENDED, AMENDED]);
  });

  it('writes a bid at $0.9999, an ask at $0.0001 and a count of 1,000,000, the edges the store takes', async () => {
    store(held(), 'k1', OID);
    store(held({ bookSide: 'ask', yesPrice: 6000 }), 'k2', OID2);
    store(held(), 'k3', OID3);
    const r = await checked();
    await feed(r, update({ yesPrice: 9999 }));
    await feed(r, update({ orderId: OID2, bookSide: 'ask', yesPrice: 1 }));
    await feed(r, counted(1_000_000, { orderId: OID3 }));
    expect(recorded).toEqual([
      [amended('k1', 9999, 100, 999_900, bound(MULT, 'bid', 9999, 100))],
      [amended('k2', 1, 100, 999_900, bound(MULT, 'ask', 1, 100))],
      [amended('k3', 4000, 1_000_000, 4_000_000_000, bound(MULT, 'bid', 4000, 1_000_000))],
    ]);
    expect(lines).toEqual([AMENDED]);
  });
});

describe('an order that can not be priced', () => {
  const FIXED: Array<[string, () => void]> = [
    ['feeOf answers undefined', () => feeOf.mockImplementation(async () => undefined)],
    ['feeOf rejects', () => feeOf.mockImplementation(async () => Promise.reject(new Error('read failed')))],
    [
      'feeOf throws',
      () =>
        feeOf.mockImplementation(() => {
          throw new Error('thrown');
        }),
    ],
    ['largestSince answers undefined', () => fee.largestSince.mockImplementation(() => undefined)],
    [
      'largestSince throws',
      () =>
        fee.largestSince.mockImplementation(() => {
          throw new Error('thrown');
        }),
    ],
    ['the fee is beyond a safe integer', () => fee.largestSince.mockImplementation(() => HUGE)],
  ];

  it('has a fee that really is beyond a safe integer for the huge multiplier', () => {
    expect(maxOrderFee(HUGE, 'bid', 4500, 100)).toBeUndefined();
  });

  it.each(FIXED)('keeps the change with its line and a retry timer, and prices it in the next round once the fee reads (%s)', async (_n, breakIt) => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    breakIt();
    await feed(r, update({ yesPrice: 4500 }));
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([AMEND_UNPRICED]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(4999);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(1); // the timer is at retryMs
    feeOf.mockImplementation(async () => fee);
    fee.largestSince.mockImplementation(() => MULT);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(2);
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(lines).toEqual([AMEND_UNPRICED, AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tries again every retryMs while the fee is unknown, with the line said once', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    for (let i = 2; i <= 4; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(i);
      expect(r.ready()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
    }
    expect(lines).toEqual([AMEND_UNPRICED]);
    expect(recorded).toEqual([]);
  });

  it('keeps one change for an order when two come, with the higher paid price and the larger count', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, counted(300, { yesPrice: 4100 }));
    await feed(r, counted(200, { yesPrice: 4200 }));
    expect(recorded).toEqual([]);
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 4200, 300, 1_260_000, bound(MULT, 'bid', 4200, 300))]]);
    expect(r.ready()).toBe(true);
  });

  it('keeps the higher paid price when it came first, and the larger count when it came second', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, counted(200, { yesPrice: 4200 }));
    await feed(r, counted(300, { yesPrice: 4100 }));
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 4200, 300, 1_260_000, bound(MULT, 'bid', 4200, 300))]]);
  });

  it('keeps an ask change with the lower yes price (the higher paid)', async () => {
    store(held({ bookSide: 'ask', yesPrice: 6000 }));
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, counted(100, { bookSide: 'ask', yesPrice: 5800 }));
    await feed(r, counted(200, { bookSide: 'ask', yesPrice: 5600 }));
    await feed(r, counted(150, { bookSide: 'ask', yesPrice: 5700 }));
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 5600, 200, 880_000, bound(MULT, 'ask', 5600, 200))]]);
  });

  it('drops a kept change whose order the store no longer holds', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    expect(r.ready()).toBe(false);
    ledger.keys.clear();
    ledger.held.clear();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(1); // dropped before pricing
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('prices a kept change again from the store as it is then (a larger count the store has meanwhile)', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    store(held({ largestCount: 400 }));
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 4500, 400, 1_800_000, bound(MULT, 'bid', 4500, 400))]]);
  });

  it('finds a kept change in the retry round by the client order ID it was seen with, when no row names its Kalshi order ID yet', async () => {
    ledger.held.set(UUID1, held({ orderKey: UUID1, orderId: OID })); // held under its client order ID; orderKeyFor answers undefined
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID]]);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([AMEND_UNPRICED]);
    expect(r.ready()).toBe(false);
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(ledger.getOrder.mock.calls.map((c) => c[0])).not.toContain(`kalshi:${OID}`);
    expect(recorded).toEqual([[amended(UUID1, 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(lines).toEqual([AMEND_UNPRICED, AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes nothing for a kept change the store has caught up with meanwhile (and drops it)', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    store(held({ largestPaid: 4500 }));
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('an order that can not be recorded', () => {
  it.each([
    ['an ask at a yes price of 0 (paid $1)', counted(200, { bookSide: 'ask', yesPrice: 0 }), { bookSide: 'ask', yesPrice: 6000 }],
    ['a yes price of 10000', update({ yesPrice: 10_000 }), {}],
    ['a non-integer yes price', update({ yesPrice: 4000.5 }), {}],
    ['a count above 1,000,000', counted(1_000_001), {}],
    ['a filled plus remaining count above 1,000,000', update({ initialCount: 100, fillCount: 600_000, remainingCount: 400_001 }), {}],
    ['a non-integer count', counted(100.5, { yesPrice: 5000 }), {}],
  ] as Array<[string, PrivateOrderUpdate, Partial<CommittedOrder>]>)('keeps the change with %s, with its line, and never reads a fee', async (_n, u, storeOver) => {
    store(held(storeOver));
    const r = await checked({ retryMs: 5000 });
    await feed(r, u);
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([AMEND_UNRECORDABLE]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    expect(ledger.getOrder).toHaveBeenCalledTimes(2); // found, then read again for the comparison
    // tried again at retryMs: still unrecordable, the line limited
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(ledger.getOrder).toHaveBeenCalledTimes(4);
    expect(lines).toEqual([AMEND_UNRECORDABLE]);
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('keeps a change whose fee is above $1,000,000 (10^12 in $0.000001) as unrecordable, with its line, after reading the fee', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    const over = dec('57142856.5658');
    expect(bound(over, 'bid', 5000, 100)).toBe(MAX_MONEY + 2);
    fee.largestSince.mockImplementation(() => over);
    await feed(r, update({ yesPrice: 5000 }));
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([AMEND_UNRECORDABLE]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('writes a change whose fee is exactly 10^12 (the most the store takes)', async () => {
    store(held());
    const r = await checked();
    const at = dec('57142856.5657');
    expect(bound(at, 'bid', 5000, 100)).toBe(MAX_MONEY);
    fee.largestSince.mockImplementation(() => at);
    await feed(r, update({ yesPrice: 5000 }));
    expect(recorded).toEqual([[amended('found-key', 5000, 100, 500_000, MAX_MONEY)]]);
    expect(lines).toEqual([AMENDED]);
    expect(r.ready()).toBe(true);
  });

  it('says the unrecordable line again after 10 minutes', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    await feed(r, update({ yesPrice: 10_000 }));
    clock = NOW + TEN_MIN;
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(lines).toEqual([AMEND_UNRECORDABLE, AMEND_UNRECORDABLE]);
  });
});

describe('a comparison that throws', () => {
  it.each([
    ['the order key read rejects', () => ledger.orderKeyFor.mockImplementation(async () => Promise.reject(new Error('read failed')))],
    ['the order read rejects', () => ledger.getOrder.mockImplementation(async () => Promise.reject(new Error('read failed')))],
  ])('keeps the change with the could-not-be-counted line, retries it and amends once the read works (%s)', async (_n, breakIt) => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    breakIt();
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toEqual([]);
    expect(lines).toEqual([AMEND_FAILED]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    // the retry fails again: the line is limited, the change stays, another retry is set
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(lines).toEqual([AMEND_FAILED]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    ledger.heal();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(lines).toEqual([AMEND_FAILED, AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the change when the second read of the order (for the comparison itself) rejects, and amends in the next round', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    ledger.getOrder
      .mockImplementationOnce(async (k: string) => ledger.held.get(k))
      .mockImplementationOnce(async () => Promise.reject(new Error('read failed')));
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes nothing and keeps nothing when the order is found but the comparison read no longer has it (the add compares it)', async () => {
    store(held());
    const r = await checked();
    ledger.getOrder.mockImplementationOnce(async (k: string) => ledger.held.get(k)).mockImplementationOnce(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says the could-not-be-counted line again after 10 minutes', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    ledger.orderKeyFor.mockImplementation(async () => Promise.reject(new Error('read failed')));
    await feed(r, update({ yesPrice: 4500 }));
    clock = NOW + TEN_MIN;
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(lines).toEqual([AMEND_FAILED, AMEND_FAILED]);
  });
});

describe('stop() and amended steps', () => {
  it('writes no amended step when stop() comes while the order is being looked up', async () => {
    store(held());
    const r = await checked();
    const pending = deferred<string | undefined>();
    ledger.orderKeyFor.mockImplementation(() => pending.promise);
    r.onUpdate(update({ yesPrice: 4500 }));
    await flush();
    r.stop();
    pending.resolve('found-key');
    await flush();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
  });

  it('writes no amended step when stop() comes while the fee is being read', async () => {
    store(held());
    const r = await checked();
    const pending = deferred<MarketFee | undefined>();
    feeOf.mockImplementation(() => pending.promise);
    r.onUpdate(update({ yesPrice: 4500 }));
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(1);
    r.stop();
    pending.resolve(fee);
    await flush();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the retry timer of a kept change, and writes nothing later', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    expect(vi.getTimerCount()).toBe(1);
    r.stop();
    expect(vi.getTimerCount()).toBe(0);
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(recorded).toEqual([]);
  });

  it('writes no amended step in a round that runs after stop()', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    r.stop();
    feeOf.mockImplementation(async () => fee);
    await r.runNow();
    await flush();
    expect(recorded).toEqual([]);
  });
});

describe('the held orders remembered (MAX_KNOWN_IDS)', () => {
  /** `n` listed orders the store holds, all as Kalshi reports them: the check remembers each. */
  function listHeld(n: number): KalshiOrder[] {
    const same = held();
    const listed: KalshiOrder[] = [];
    for (let i = 0; i < n; i++) {
      listed.push(kalshiOrder({ orderId: `K-${i}`, clientOrderId: `c-${i}` }));
      ledger.keys.set(`K-${i}`, `key-${i}`);
      ledger.held.set(`key-${i}`, same);
    }
    orders.getOrders.mockResolvedValue(page(listed));
    return listed;
  }

  /** The update of listed order `i`, as the store has it. */
  const sameUpdate = (i: number, over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate => update({ orderId: `K-${i}`, clientOrderId: `c-${i}`, ...over });

  it('remembers MAX_KNOWN_IDS orders: their updates are not compared', async () => {
    listHeld(MAX_KNOWN_IDS);
    const r = make();
    await run(r);
    expect(lines).toEqual([CHECKED_0_0]);
    expect(recorded).toHaveLength(MAX_KNOWN_IDS); // each order's step from the read
    ledger.orderKeyFor.mockClear();
    await feed(r, sameUpdate(0));
    await feed(r, sameUpdate(MAX_KNOWN_IDS - 1));
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
  });

  it('starts over when it is full: only the order after the last one fitting is remembered', async () => {
    listHeld(MAX_KNOWN_IDS + 1);
    const r = make();
    await run(r);
    expect(lines).toEqual([CHECKED_0_0]);
    ledger.orderKeyFor.mockClear();
    await feed(r, sameUpdate(MAX_KNOWN_IDS));
    expect(ledger.orderKeyFor).not.toHaveBeenCalled(); // remembered
    await feed(r, sameUpdate(0));
    expect(ledger.orderKeyFor.mock.calls).toEqual([['K-0']]); // forgotten
    await feed(r, sameUpdate(MAX_KNOWN_IDS - 1));
    expect(ledger.orderKeyFor.mock.calls).toEqual([['K-0'], [`K-${MAX_KNOWN_IDS - 1}`]]); // forgotten
  });

  it('does not start over when an order already remembered is remembered again while the map is full', async () => {
    listHeld(MAX_KNOWN_IDS);
    const r = make();
    await run(r);
    ledger.held.set('key-0', held({ orderKey: 'key-0', largestCount: 500 }));
    ledger.orderKeyFor.mockClear();
    await feed(r, sameUpdate(0, { initialCount: 200, remainingCount: 200 })); // compared (above the remembered count), the store counts more
    expect(ledger.orderKeyFor.mock.calls).toEqual([['K-0']]);
    expect(recorded).toHaveLength(MAX_KNOWN_IDS);
    await feed(r, sameUpdate(1));
    await feed(r, sameUpdate(MAX_KNOWN_IDS - 1));
    expect(ledger.orderKeyFor.mock.calls).toEqual([['K-0']]); // the others are still remembered
  });
});

describe('what is seen of an order is kept at once, so every comparison works from all of it', () => {
  it('prices a second change at the largest price of a first one the store does not hold yet (paid 50 for 10, then 70 for 10, then 60 for 20: 70 for 20)', async () => {
    store(held({ yesPrice: 5000, count: 1000, maxCost: 5_000_000, largestPaid: 5000, largestCount: 1000 }));
    const r = await checked();
    await feed(r, counted(1000, { yesPrice: 7000 }));
    expect(recorded).toEqual([[amended('found-key', 7000, 1000, 7_000_000, bound(MULT, 'bid', 7000, 1000))]]); // queued: the store is not told here
    await feed(r, counted(2000, { yesPrice: 6000 }));
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toEqual([amended('found-key', 7000, 2000, 14_000_000, bound(MULT, 'bid', 7000, 2000))]);
    expect(maxOrderCost('bid', 7000, 2000)).not.toBe(maxOrderCost('bid', 6000, 2000)); // the cost tells the largest price (the fee peaks at 50 cents)
  });

  it('prices a first change at the largest price and count of the updates that arrived while it waited to be compared', async () => {
    store(held());
    const r = await checked();
    r.onUpdate(update({ yesPrice: 4500 }));
    r.onUpdate(update({ yesPrice: 4600 }));
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([[amended('found-key', 4600, 100, 460_000, bound(MULT, 'bid', 4600, 100))]]);
    expect(r.ready()).toBe(true);
  });

  it('compares two updates of one order one after the other: the second waits for the first (the store read), and finds it counted', async () => {
    store(held());
    const r = await checked();
    const pending = deferred<string | undefined>();
    ledger.orderKeyFor.mockImplementation(() => pending.promise);
    r.onUpdate(update({ yesPrice: 4500 }));
    await flush();
    r.onUpdate(update({ yesPrice: 4700 }));
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // the second has not started
    expect(r.ready()).toBe(false);
    pending.resolve('found-key');
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // and never reads: the first counted all it had seen
    expect(recorded).toEqual([[amended('found-key', 4700, 100, 470_000, bound(MULT, 'bid', 4700, 100))]]);
    expect(r.ready()).toBe(true);
  });

  it.each([
    ['a count raise', counted(200, { yesPrice: 4500 }), 4500, 200, 900_000],
    ['a price raise', update({ yesPrice: 4600 }), 4600, 100, 460_000],
  ] as Array<[string, PrivateOrderUpdate, number, number, number]>)(
    'compares two updates of one order one after the other: the second (%s) comes during the first fee read, so the first comparison starts over with it and the second finds it counted',
    async (_n, second, yesPrice, count, maxCost) => {
      store(held());
      const r = await checked();
      const pending = deferred<MarketFee | undefined>();
      feeOf.mockImplementationOnce(() => pending.promise);
      r.onUpdate(update({ yesPrice: 4500 }));
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(1);
      r.onUpdate(second);
      await flush();
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // the second comparison has not started
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([]);
      expect(r.ready()).toBe(false);
      pending.resolve(fee);
      await flush();
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // the second comparison finds it counted: no read
      expect(ledger.getOrder.mock.calls).toEqual([['found-key'], ['found-key'], ['found-key']]); // found, pass 1, pass 2
      expect(feeOf).toHaveBeenCalledTimes(2); // each pass reads its fee fresh
      expect(recorded).toEqual([
        [amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))],
        [amended('found-key', yesPrice, count, maxCost, bound(MULT, 'bid', yesPrice, count))],
      ]);
      expect(lines).toEqual([AMENDED]);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('does not start over for an update during the fee read that raises nothing', async () => {
    store(held());
    const r = await checked();
    const pending = deferred<MarketFee | undefined>();
    feeOf.mockImplementationOnce(() => pending.promise);
    r.onUpdate(update({ yesPrice: 4500 }));
    await flush();
    r.onUpdate(counted(50, { yesPrice: 4000 })); // lower on both
    r.onUpdate(update({ yesPrice: 4500 })); // the same
    await flush();
    pending.resolve(fee);
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(ledger.getOrder.mock.calls).toEqual([['found-key'], ['found-key']]);
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(lines).toEqual([AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['a count raise', counted(200, { yesPrice: 4500 })],
    ['a price raise to $0.46', update({ yesPrice: 4600 })],
  ] as Array<[string, PrivateOrderUpdate]>)(
    'starts over when %s comes during the store read of a pass that finds nothing more to count (the store has caught up), and counts it',
    async (_n, second) => {
      store(held({ largestPaid: 4500, largestCount: 100 })); // the store counts 4500 for 100 already
      const r = await checked();
      const pending = deferred<CommittedOrder | undefined>();
      ledger.getOrder.mockImplementationOnce(async (k: string) => ledger.held.get(k)).mockImplementationOnce(() => pending.promise);
      r.onUpdate(update({ yesPrice: 4500 }));
      await flush();
      expect(ledger.getOrder).toHaveBeenCalledTimes(2);
      r.onUpdate(second);
      await flush();
      pending.resolve(ledger.held.get('found-key'));
      await flush();
      const yes = second.yesPrice;
      const count = second.initialCount;
      expect(ledger.getOrder).toHaveBeenCalledTimes(3); // found, pass 1 (same), pass 2
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([[amended('found-key', yes, count, yes * count, bound(MULT, 'bid', yes, count))]]);
      expect(lines).toEqual([AMENDED]);
      expect(r.ready()).toBe(true);
    },
  );

  it('does not hold one order back for another: the comparisons of two orders run side by side', async () => {
    store(held(), 'k1', OID);
    store(held(), 'k2', OID2);
    const r = await checked();
    const pending = deferred<string | undefined>();
    ledger.orderKeyFor.mockImplementationOnce(() => pending.promise);
    r.onUpdate(update({ yesPrice: 4500 }));
    await flush();
    r.onUpdate(update({ orderId: OID2, yesPrice: 4500 }));
    await flush();
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID], [OID2]]);
    expect(recorded).toEqual([[amended('k2', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    pending.resolve('k1');
    await flush();
    expect(recorded).toHaveLength(2);
  });

  it('compares with the store as read for the comparison itself, not as it was found', async () => {
    store(held());
    const r = await checked();
    ledger.getOrder
      .mockImplementationOnce(async (k: string) => ledger.held.get(k)) // found
      .mockImplementationOnce(async (k: string) => held({ orderKey: k, largestPaid: 4500 })); // the store has caught up since
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(r.ready()).toBe(true);
  });
});

describe('a comparison that keeps starting over (MAX_PASSES)', () => {
  it('has the documented number of passes', () => {
    expect(MAX_PASSES).toBe(10);
  });

  /** Each of the first `times` fee reads raises what is seen of the order, by a feed update that lifts its count by one (101, 102, ...). */
  function raisingFeeReads(r: OrderReconciler, times: number): void {
    let reads = 0;
    feeOf.mockImplementation(async () => {
      reads += 1;
      if (reads <= times) r.onUpdate(counted(100 + reads, { yesPrice: 4500 }));
      return fee;
    });
  }

  /** The amended steps of passes that counted `from` to `to` contracts at $0.45 (the fake store never changes, so each pass amends). */
  function passes(from: number, to: number): OrderStepInput[] {
    return Array.from({ length: to - from + 1 }, (_, i) => amended('found-key', 4500, from + i, 4500 * (from + i), bound(MULT, 'bid', 4500, from + i)));
  }

  it('counts the order in the comparison when the 9th pass still raises it (9 raises: the 10th pass finds nothing more)', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    raisingFeeReads(r, 9);
    r.onUpdate(counted(100, { yesPrice: 4500 }));
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(10);
    expect(amendedSteps()).toEqual(passes(100, 109));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // the queued comparisons find it counted
    expect(lines).toEqual([AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the order for the next round when each of 10 passes is raised meanwhile, and the next round counts it', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    // The comparisons the 10 updates queue find nothing in the store (only the first read of the order's key answers).
    let answered = false;
    ledger.orderKeyFor.mockImplementation(async (id: string) => {
      const key = answered ? undefined : ledger.keys.get(id);
      answered = true;
      return key;
    });
    raisingFeeReads(r, 10);
    r.onUpdate(counted(100, { yesPrice: 4500 }));
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(10); // 10 passes, no 11th
    expect(amendedSteps()).toEqual(passes(100, 109)); // the 10th pass counted 109, and 110 was seen during it
    expect(lines).toEqual([AMENDED]);
    expect(r.ready()).toBe(false); // kept
    expect(vi.getTimerCount()).toBe(1); // the retry
    ledger.heal();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(11); // the round's fee read
    expect(amendedSteps()).toEqual([...passes(100, 109), ...passes(110, 110)]);
    expect(lines).toEqual([AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a store read that fails inside the comparison', () => {
  it('keeps the change with the could-not-be-compared line (never the priced line), reads no fee, and counts it at the retry', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    ledger.getOrder.mockImplementationOnce(async (k: string) => ledger.held.get(k)).mockImplementationOnce(async () => Promise.reject(new Error('read failed')));
    await feed(r, update({ yesPrice: 4500 }));
    expect(lines).toEqual([AMEND_FAILED]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(lines).toEqual([AMEND_FAILED, AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the change when the read fails in a round (a listed order), says the line before the check line, and counts it at the end of the same round', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    ledger.getOrder.mockImplementationOnce(async (k: string) => ledger.held.get(k)).mockImplementationOnce(async () => Promise.reject(new Error('read failed')));
    await roundListing(r, [kalshiOrder({ yesPrice: 4500 })]);
    expect(lines).toEqual([AMEND_FAILED, CHECKED_0_0, AMENDED]); // the round's own retry of what is kept counts it
    expect(feeOf).toHaveBeenCalledTimes(1); // no fee read for the failed pass
    expect(amendedSteps()).toEqual([amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100), NOW + 3000)]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the change when the read fails in a round and again at the round retry, with a retry timer, and counts it once the read works', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    ledger.getOrder
      .mockImplementationOnce(async (k: string) => ledger.held.get(k)) // found (the check)
      .mockImplementationOnce(async () => Promise.reject(new Error('read failed'))) // the check's comparison
      .mockImplementationOnce(async (k: string) => ledger.held.get(k)) // found (the round's retry)
      .mockImplementationOnce(async () => Promise.reject(new Error('read failed'))); // the retry's comparison
    await roundListing(r, [kalshiOrder({ yesPrice: 4500 })]);
    expect(lines).toEqual([AMEND_FAILED, CHECKED_0_0]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(amendedSteps()).toEqual([]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(amendedSteps()).toEqual([amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100), NOW + 3000)]);
    expect(lines).toEqual([AMEND_FAILED, CHECKED_0_0, AMENDED]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says the could-not-be-compared line, not the priced line again, when the read fails at the retry of a change that waited to be priced', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    expect(lines).toEqual([AMEND_UNPRICED]);
    feeOf.mockImplementation(async () => fee);
    ledger.getOrder.mockImplementationOnce(async (k: string) => ledger.held.get(k)).mockImplementationOnce(async () => Promise.reject(new Error('read failed')));
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(lines).toEqual([AMEND_UNPRICED, AMEND_FAILED]);
    expect(feeOf).toHaveBeenCalledTimes(1); // no fee read for the failed pass
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(2);
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(lines).toEqual([AMEND_UNPRICED, AMEND_FAILED, AMENDED]);
    expect(r.ready()).toBe(true);
  });
});

describe('what is seen of an order is kept, when the map of what is seen is full, only for the orders still in work', () => {
  /** `n` listed orders the store holds as Kalshi reports them: the check that reads them notes each. */
  function listFillers(n: number): void {
    const same = held();
    const listed: KalshiOrder[] = [];
    for (let i = 0; i < n; i++) {
      listed.push(kalshiOrder({ orderId: `K-${i}`, clientOrderId: `c-${i}` }));
      ledger.keys.set(`K-${i}`, `key-${i}`);
      ledger.held.set(`key-${i}`, same);
    }
    orders.getOrders.mockResolvedValue(page(listed));
  }

  /** The store takes an order as committed, and holds it from then on. */
  function commitsAreHeld(): void {
    ledger.commitOrder.mockImplementation(async (input: OrderCommitInput): Promise<OrderCommitResult> => {
      ledger.held.set(
        input.orderKey,
        held({
          orderKey: input.orderKey,
          source: 'kalshi',
          bookSide: input.bookSide,
          yesPrice: input.yesPrice,
          count: input.count,
          maxCost: input.maxCost,
          maxFee: input.maxFee,
          localDate: input.localDate,
          committedAtMs: input.atMs,
          largestPaid: input.yesPrice,
          largestCount: input.count,
          countedCost: input.maxCost,
        }),
      );
      return 'committed';
    });
  }

  /** An update that raises the order to $0.50 for 3 contracts (more than the read of it says). */
  const raised = (orderId: string, clientOrderId = UUID1): PrivateOrderUpdate => counted(300, { orderId, clientOrderId, yesPrice: 5000 });
  const PLAIN = { orderId: OID2, clientOrderId: 'c-x' }; // an order the store doesn't hold, and Kalshi lists in the later round
  const PLAIN_KEY = `kalshi:${OID2}`;
  const raisedStep = (key: string): OrderStepInput => amended(key, 5000, 300, 1_500_000, bound(MULT, 'bid', 5000, 300), NOW + 3000);

  /** An order known to lack, an order the store doesn't hold, and one more are updated after `fillers` orders were seen; then a round adds the first two. */
  async function lackedScenario(fillers: number): Promise<OrderStepInput[]> {
    commitsAreHeld();
    listFillers(fillers);
    const r = make();
    r.onLacked({ orderKey: 'feed-key', kind: 'executed', atMs: NOW, orderId: OID });
    await r.runNow(); // the check; the order known to lack is not found yet
    await flush();
    expect(r.ready()).toBe(false);
    await feed(r, raised(OID)); // noted only: it lacks
    await feed(r, raised(PLAIN.orderId, PLAIN.clientOrderId)); // noted only: not held
    await feed(r, update({ orderId: OID3, clientOrderId: 'c-z' })); // a new order is seen
    orders.reads.set(OID, { kind: 'ok', order: kalshiOrder() });
    await roundListing(r, [kalshiOrder(PLAIN)]);
    expect(r.ready()).toBe(true);
    return amendedSteps();
  }

  it('keeps an order known to lack, and drops the orders that are not in work (MAX_KNOWN_IDS orders seen)', async () => {
    expect(await lackedScenario(MAX_KNOWN_IDS - 2)).toEqual([raisedStep(UUID1)]);
  });

  it('drops nothing while one order short of MAX_KNOWN_IDS are seen', async () => {
    expect(await lackedScenario(MAX_KNOWN_IDS - 3)).toEqual([raisedStep(PLAIN_KEY), raisedStep(UUID1)]);
  });

  it('keeps an order whose change waits to be priced', async () => {
    store(held());
    listFillers(MAX_KNOWN_IDS - 2);
    const r = make({ retryMs: 5000 });
    await run(r);
    feeOf.mockImplementation(async () => undefined);
    await feed(r, raised(OID)); // unpriced: kept
    expect(lines).toEqual([CHECKED_0_0, AMEND_UNPRICED]);
    await feed(r, raised(PLAIN.orderId, PLAIN.clientOrderId));
    await feed(r, update({ orderId: OID3, clientOrderId: 'c-z' })); // a new order is seen with the map full
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(amendedSteps()).toEqual([amended('found-key', 5000, 300, 1_500_000, bound(MULT, 'bid', 5000, 300))]);
    expect(r.ready()).toBe(true);
  });

  it('keeps an order whose comparison is in flight', async () => {
    store(held());
    listFillers(MAX_KNOWN_IDS - 2);
    const r = make();
    await run(r);
    const pending = deferred<string | undefined>();
    ledger.orderKeyFor.mockImplementation((id: string) => (id === OID ? pending.promise : Promise.resolve(ledger.keys.get(id))));
    r.onUpdate(raised(OID)); // its comparison waits for the store
    await flush();
    await feed(r, raised(PLAIN.orderId, PLAIN.clientOrderId));
    await feed(r, update({ orderId: OID3, clientOrderId: 'c-z' })); // a new order is seen with the map full
    pending.resolve('found-key');
    await flush();
    expect(amendedSteps()).toEqual([amended('found-key', 5000, 300, 1_500_000, bound(MULT, 'bid', 5000, 300))]);
    expect(r.ready()).toBe(true);
  });
});

describe('a change waiting to be priced', () => {
  it('is not cleared by lower updates, and the retry prices the largest', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, counted(200, { yesPrice: 4500 }));
    expect(lines).toEqual([AMEND_UNPRICED]);
    await feed(r, update({ yesPrice: 4000 })); // a read of Kalshi that lags
    await feed(r, counted(50, { yesPrice: 3000 }));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // not compared while its change waits
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(false);
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 4500, 200, 900_000, bound(MULT, 'bid', 4500, 200))]]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is not cleared by a round that reads the order lower, and the retry prices the largest', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, counted(200, { yesPrice: 4500 }));
    expect(r.ready()).toBe(false);
    await roundListing(r, [kalshiOrder({ yesPrice: 4000, initialCount: 100, remainingCount: 100 })]);
    expect(amendedSteps()).toEqual([]);
    expect(r.ready()).toBe(false);
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(amendedSteps()).toEqual([amended('found-key', 4500, 200, 900_000, bound(MULT, 'bid', 4500, 200), NOW + 3000)]);
    expect(r.ready()).toBe(true);
  });

  it('notes an update that comes meanwhile, without comparing it, and the retry prices all that was seen', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, counted(200, { yesPrice: 4500 }));
    await feed(r, counted(300, { yesPrice: 4000 })); // a larger count
    await feed(r, counted(150, { yesPrice: 4700 })); // a higher price
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(feeOf).toHaveBeenCalledTimes(1);
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(recorded).toEqual([[amended('found-key', 4700, 300, 1_410_000, bound(MULT, 'bid', 4700, 300))]]);
  });
});

describe('an order the store counts for less than its largest price paid times its largest count', () => {
  it('is re-priced when a round reads it, with no new update, at that largest price and count', async () => {
    store(held({ largestPaid: 4500, largestCount: 200, countedCost: 899_999 }));
    const r = await checked();
    await roundListing(r, [kalshiOrder()]); // Kalshi's read: $0.40 for 1 contract, nothing raised
    expect(amendedSteps()).toEqual([amended('found-key', 4500, 200, 900_000, bound(MULT, 'bid', 4500, 200), NOW + 3000)]);
    expect(lines).toContain(AMENDED);
  });

  it('is left when the store counts exactly that', async () => {
    store(held({ largestPaid: 4500, largestCount: 200, countedCost: 900_000 }));
    const r = await checked();
    await roundListing(r, [kalshiOrder()]);
    expect(amendedSteps()).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
    expect(lines).not.toContain(AMENDED);
    expect(r.ready()).toBe(true);
  });

  it('is left when the store counts more', async () => {
    store(held({ largestPaid: 4500, largestCount: 200, countedCost: 900_001 }));
    const r = await checked();
    await roundListing(r, [kalshiOrder()]);
    expect(amendedSteps()).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
  });

  it('is re-priced by an update that raises nothing', async () => {
    store(held({ largestPaid: 4500, largestCount: 200, countedCost: 899_999 }));
    const r = await checked();
    await feed(r, counted(200, { yesPrice: 4500 }));
    expect(recorded).toEqual([[amended('found-key', 4500, 200, 900_000, bound(MULT, 'bid', 4500, 200))]]);
  });

  it('is left by an update that raises nothing when the store counts exactly that', async () => {
    store(held({ largestPaid: 4500, largestCount: 200, countedCost: 900_000 }));
    const r = await checked();
    await feed(r, counted(200, { yesPrice: 4500 }));
    expect(recorded).toEqual([]);
    expect(feeOf).not.toHaveBeenCalled();
  });

  it('is re-priced as an ask at the yes price of its largest price paid', async () => {
    store(held({ bookSide: 'ask', yesPrice: 5500, largestPaid: 4500, largestCount: 200, countedCost: 800_000 }));
    const r = await checked();
    await feed(r, counted(200, { bookSide: 'ask', yesPrice: 5500 }));
    expect(recorded).toEqual([[amended('found-key', 5500, 200, 900_000, bound(MULT, 'ask', 5500, 200))]]);
  });
});

describe('the fee read for a comparison', () => {
  it('is read again for each feed comparison between rounds, not kept from the one before', async () => {
    store(held());
    const r = await checked();
    feeOf.mockImplementationOnce(async () => marketFee(MULT)).mockImplementationOnce(async () => marketFee(MULT2));
    await feed(r, update({ yesPrice: 4500 }));
    await feed(r, update({ yesPrice: 4600 }));
    expect(feeOf.mock.calls).toEqual([[TICKER], [TICKER]]);
    expect(recorded).toEqual([
      [amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))],
      [amended('found-key', 4600, 100, 460_000, bound(MULT2, 'bid', 4600, 100))],
    ]);
    expect(bound(MULT2, 'bid', 4600, 100)).not.toBe(bound(MULT, 'bid', 4600, 100));
  });

  it('is read once for a round, whatever the number of orders of that market it re-prices', async () => {
    store(held(), 'k1', OID);
    store(held(), 'k2', OID2);
    const r = await checked({ retryMs: 5000 });
    feeOf.mockImplementation(async () => undefined);
    await feed(r, update({ yesPrice: 4500 }));
    await feed(r, update({ orderId: OID2, yesPrice: 4600 }));
    expect(feeOf).toHaveBeenCalledTimes(2); // one fresh read each
    feeOf.mockImplementation(async () => fee);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(3); // one read for the round
    expect(recorded).toEqual([
      [amended('k1', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))],
      [amended('k2', 4600, 100, 460_000, bound(MULT, 'bid', 4600, 100))],
    ]);
    expect(r.ready()).toBe(true);
  });
});

describe("the amended row's local date", () => {
  const dateOf = (ms: number): string => (ms >= NOW ? '2026-11-18' : '2026-11-16');

  it.each([
    ['a day after the commit: the day the raise is seen', '2026-11-17', NOW, '2026-11-18'],
    ['the same day as the commit', '2026-11-18', NOW, '2026-11-18'],
    ['a clock behind the commit: the commit date, never before the order own day', '2026-11-17', NOW - 1, '2026-11-17'],
  ])('is %s', async (_n, commitDate, at, expected) => {
    store(held({ localDate: commitDate }));
    const r = await checked({ localDate: dateOf });
    clock = at;
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100), at, expected)]]);
  });
});

describe('an order still to add', () => {
  /** The store takes the order as committed, and holds it from then on. */
  function takesCommits(gate?: Promise<void>): void {
    ledger.commitOrder.mockImplementation(async (input: OrderCommitInput): Promise<OrderCommitResult> => {
      if (gate !== undefined) await gate;
      ledger.held.set(
        input.orderKey,
        held({
          orderKey: input.orderKey,
          source: 'kalshi',
          bookSide: input.bookSide,
          yesPrice: input.yesPrice,
          count: input.count,
          maxCost: input.maxCost,
          maxFee: input.maxFee,
          localDate: input.localDate,
          committedAtMs: input.atMs,
          largestPaid: input.yesPrice,
          largestCount: input.count,
          countedCost: input.maxCost,
        }),
      );
      return 'committed';
    });
  }

  it('has its update noted, not compared, and the add compares it right after the commit with what was seen', async () => {
    takesCommits();
    orders.reads.set(OID, { kind: 'ok', order: kalshiOrder() });
    const r = make();
    r.onLacked({ orderKey: 'feed-key', kind: 'executed', atMs: NOW, orderId: OID });
    r.onUpdate(counted(300, { yesPrice: 5000 }));
    await flush();
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID]]); // the add's find only: the update was not compared
    expect(ledger.commitOrder).toHaveBeenCalledTimes(1);
    expect(ledger.commitOrder.mock.calls[0]?.[0]).toMatchObject({ orderKey: UUID1, yesPrice: 4000, count: 100, maxCost: 400_000 });
    expect(amendedSteps()).toEqual([amended(UUID1, 5000, 300, 1_500_000, bound(MULT, 'bid', 5000, 300))]);
    expect(lines).toContain(AMENDED);
    expect(r.ready()).toBe(true);
  });

  it('has an update that comes while the commit is in flight compared right after it', async () => {
    const gate = deferred();
    takesCommits(gate.promise);
    orders.reads.set(OID, { kind: 'ok', order: kalshiOrder() });
    const r = make();
    r.onLacked({ orderKey: 'feed-key', kind: 'executed', atMs: NOW, orderId: OID });
    await flush();
    expect(ledger.commitOrder).toHaveBeenCalledTimes(1);
    r.onUpdate(counted(300, { yesPrice: 5000 }));
    await flush();
    expect(ledger.orderKeyFor.mock.calls).toEqual([[OID]]); // noted only
    expect(amendedSteps()).toEqual([]);
    gate.resolve();
    await flush();
    expect(amendedSteps()).toEqual([amended(UUID1, 5000, 300, 1_500_000, bound(MULT, 'bid', 5000, 300))]);
    expect(r.ready()).toBe(true);
  });

  it('has an update of an order the store did not hold noted, and a later round that adds the order compares it', async () => {
    takesCommits();
    const r = await checked();
    await feed(r, counted(300, { yesPrice: 5000 })); // not held, not lacking: nothing to compare
    expect(amendedSteps()).toEqual([]);
    await roundListing(r, [kalshiOrder()]);
    expect(ledger.commitOrder).toHaveBeenCalledTimes(1);
    expect(amendedSteps()).toEqual([amended(UUID1, 5000, 300, 1_500_000, bound(MULT, 'bid', 5000, 300), NOW + 3000)]);
  });

  it('adds an order no update raised without an amended row', async () => {
    takesCommits();
    orders.reads.set(OID, { kind: 'ok', order: kalshiOrder() });
    const r = make();
    r.onLacked({ orderKey: 'feed-key', kind: 'executed', atMs: NOW, orderId: OID });
    r.onUpdate(update());
    await flush();
    expect(ledger.commitOrder).toHaveBeenCalledTimes(1);
    expect(amendedSteps()).toEqual([]);
    expect(r.ready()).toBe(true);
  });
});

describe('onUpdate: a comparison is counted (comparing) only for an update that is compared', () => {
  const UUID2 = 'a1b2c3d4-0000-4000-8000-000000000002';

  it('counts no comparison for an update after stop(): ready() stays true', async () => {
    store(held());
    const r = await checked();
    r.stop();
    r.onUpdate(update({ yesPrice: 4500 })); // it would be compared (nothing is remembered yet) if it were not ignored
    expect(r.ready()).toBe(true); // at once: a comparison counted for it would make this false until it ended
    await flush();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(true);
  });

  it.each([
    ['the remembered paid price and count', {}],
    ['the remembered paid price, with the count below the remembered one', { largestCount: 300 }],
    ['the remembered count, with the paid price below the remembered one', { largestPaid: 4500 }],
  ] as Array<[string, Partial<CommittedOrder>]>)('counts no comparison for an update at %s: ready() stays true', async (_n, storeOver) => {
    store(held(storeOver));
    const r = await checked();
    await feed(r, update()); // compared, the same: remembered at the store's largest
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    r.onUpdate(update()); // raises neither: left, with no comparison counted
    expect(r.ready()).toBe(true); // at once
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(true);
  });

  it('counts a comparison for an update that raises what is remembered (ready() is false until it ends)', async () => {
    store(held());
    const r = await checked();
    await feed(r, update());
    r.onUpdate(update({ yesPrice: 4001 }));
    expect(r.ready()).toBe(false);
    await flush();
    expect(r.ready()).toBe(true);
    expect(recorded).toHaveLength(1);
  });

  it('keeps the client order ID first seen, so a later update that names another does not lose the order', async () => {
    ledger.held.set(UUID1, held({ orderKey: UUID1, orderId: OID }));
    const r = await checked();
    await feed(r, update()); // noted with UUID1; compared, the same
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [UUID1]]);
    await feed(r, update({ clientOrderId: UUID2, yesPrice: 4500 })); // found under the first one noted
    expect(recorded).toEqual([[amended(UUID1, 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });

  it('fills in a client order ID that was empty when the order was first seen', async () => {
    ledger.held.set(UUID1, held({ orderKey: UUID1, orderId: OID }));
    const r = await checked();
    await feed(r, update({ clientOrderId: '' })); // keyed kalshi:<order ID>: not held, nothing to count
    expect(recorded).toEqual([]);
    expect(ledger.getOrder.mock.calls).toEqual([[`kalshi:${OID}`]]);
    await feed(r, update({ clientOrderId: UUID1, yesPrice: 4500 })); // now found under its client order ID
    expect(recorded).toEqual([[amended(UUID1, 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });
});

describe('amendIfGrown: what is remembered, the same rule and the bounds, each on its own', () => {
  it('remembers an amended order at the largest price and count (the store may hold more than is seen), so a later update below it is not compared', async () => {
    store(held({ largestPaid: 4500, largestCount: 100 }));
    const r = await checked();
    await feed(r, counted(200, { yesPrice: 4000 })); // the count rises; the price paid stays at the store's 4500
    expect(recorded).toEqual([[amended('found-key', 4500, 200, 900_000, bound(MULT, 'bid', 4500, 200))]]);
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    await feed(r, counted(200, { yesPrice: 4200 })); // above what was seen, below what was counted
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    expect(r.ready()).toBe(true);
  });

  it('writes the amended row for a count raise even when the store counts the order above its new maximum cost', async () => {
    store(held({ countedCost: 10_000_000 }));
    const r = await checked();
    await feed(r, counted(200)); // the count rises
    expect(recorded).toEqual([[amended('found-key', 4000, 200, 800_000, bound(MULT, 'bid', 4000, 200))]]);
    expect(lines).toEqual([AMENDED]);
  });

  it('writes the amended row for a price raise even when the store counts the order above its new maximum cost', async () => {
    store(held({ countedCost: 10_000_000 }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 })); // the price paid rises
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
    expect(lines).toEqual([AMENDED]);
  });

  it('keeps a change as unrecordable when the store already holds a count above the most, though what is seen is small', async () => {
    store(held({ largestCount: 1_000_001 }));
    const r = await checked({ retryMs: 5000 });
    await feed(r, update({ yesPrice: 4500 })); // the price rises; the count at its largest is the store's
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([AMEND_UNRECORDABLE]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('keeps a change whose fee is exactly one above 10^12 as unrecordable, with its line, after reading the fee', async () => {
    store(held());
    const r = await checked({ retryMs: 5000 });
    const over = dec('57142856.56576');
    expect(bound(over, 'bid', 5000, 100)).toBe(MAX_MONEY + 1);
    fee.largestSince.mockImplementation(() => over);
    await feed(r, update({ yesPrice: 5000 }));
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([AMEND_UNRECORDABLE]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('keys the amended step by the key the order was found under, not by the key the store reports for it', async () => {
    ledger.keys.set(OID, 'found-key');
    ledger.held.set('found-key', held({ orderKey: 'reported-key' }));
    const r = await checked();
    await feed(r, update({ yesPrice: 4500 }));
    expect(recorded).toEqual([[amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))]]);
  });
});

describe("one order's comparisons run one at a time (serially)", () => {
  it('holds a comparison behind one that waits its turn, though the one before that has finished', async () => {
    store(held());
    const r = await checked();
    // chain 1: a feed update's comparison, waiting for the store
    const first = deferred<string | undefined>();
    ledger.orderKeyFor.mockImplementationOnce(() => first.promise);
    r.onUpdate(update({ yesPrice: 4500 }));
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    // chain 2: a round's comparison of the same order, queued behind it; its fee read will wait
    const secondFee = deferred<MarketFee | undefined>();
    feeOf.mockImplementationOnce(async () => fee).mockImplementationOnce(() => secondFee.promise);
    await roundListing(r, [kalshiOrder()]);
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2); // the round's find
    expect(feeOf).not.toHaveBeenCalled(); // neither comparison has reached its fee
    // chain 1 ends, chain 2 starts and waits for its fee
    first.resolve('found-key');
    await flush();
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(2);
    expect(amendedSteps()).toHaveLength(1);
    // chain 3: another update comes while chain 2 runs: it waits for chain 2 (and does not even look the order up)
    r.onUpdate(update({ yesPrice: 4700 }));
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
    expect(feeOf).toHaveBeenCalledTimes(2);
    expect(r.ready()).toBe(false);
    secondFee.resolve(fee);
    await flush();
    await flush();
    expect(amendedSteps().map((s) => s.yesPrice)).toEqual([4500, 4500, 4700]);
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2); // chain 3 finds all counted
    expect(r.ready()).toBe(true);
  });
});

describe('the map of what is seen, when full, starts over only for a new order', () => {
  it('keeps what is seen of the other orders when an order already in the full map is noted again', async () => {
    const same = held();
    const listed: KalshiOrder[] = [];
    for (let i = 0; i < MAX_KNOWN_IDS; i++) {
      // order 1 is read at 3 contracts; the store counts 1
      listed.push(kalshiOrder({ orderId: `K-${i}`, clientOrderId: `c-${i}`, ...(i === 1 ? { initialCount: 300, remainingCount: 300 } : {}) }));
      ledger.keys.set(`K-${i}`, `key-${i}`);
      ledger.held.set(`key-${i}`, same);
    }
    orders.getOrders.mockResolvedValue(page(listed));
    const r = make();
    await run(r);
    expect(r.ready()).toBe(true);
    expect(amendedSteps()).toEqual([amended('key-1', 4000, 300, 1_200_000, bound(MULT, 'bid', 4000, 300))]);
    await feed(r, update({ orderId: 'K-0', clientOrderId: 'c-0' })); // an order already in the map, which is full
    await feed(r, update({ orderId: 'K-1', clientOrderId: 'c-1', yesPrice: 4500 })); // its 3 contracts are still known
    expect(amendedSteps()).toEqual([
      amended('key-1', 4000, 300, 1_200_000, bound(MULT, 'bid', 4000, 300)),
      amended('key-1', 4500, 300, 1_350_000, bound(MULT, 'bid', 4500, 300)),
    ]);
  });
});

// What an order's fills have cost (step 7b-iv, KaDesk's decision 28 point 3): the order is counted at least at its fills' cost plus its remaining
// count at its limit, and its fee at least at the fees charged so far plus the most fee the remaining count can still pay.
describe("an order is counted at least at what its fills have cost (step 7b-iv)", () => {
  const B100 = bound(MULT, 'bid', 4000, 100);
  const B50 = bound(MULT, 'bid', 4000, 50);
  const B40 = bound(MULT, 'bid', 4000, 40);

  /** A bid at $0.40 for 1 contract, half filled (50 filled, 50 remaining), with these changes. */
  function halfFilled(over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate {
    return update({ fillCount: 50, remainingCount: 50, ...over });
  }

  it("counts 50 filled at 60 cents (a price improvedbroccoli never saw) and 50 left at 40 cents at 500,000, not 400,000", async () => {
    store(held());
    const r = await checked();
    await feed(r, halfFilled({ takerFillCost: 300_000 }));
    expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, B100)]]);
    expect(lines).toEqual([AMENDED]);
    expect(r.ready()).toBe(true);
  });

  it.each([
    ['the taker part alone', { takerFillCost: 250_000 }, 450_000],
    ['the maker part alone', { makerFillCost: 300_000 }, 500_000],
    ['the maker part alone, another amount', { makerFillCost: 250_000 }, 450_000],
    ['both parts (added)', { takerFillCost: 120_000, makerFillCost: 180_000 }, 500_000],
    ['both parts, other amounts', { takerFillCost: 100_000, makerFillCost: 250_000 }, 550_000],
    ['a part given as 0 and the other', { takerFillCost: 0, makerFillCost: 300_000 }, 500_000],
  ] as Array<[string, Partial<PrivateOrderUpdate>, number]>)('sums the fill cost parts given: %s', async (_n, over, maxCost) => {
    store(held());
    const r = await checked();
    await feed(r, halfFilled(over));
    expect(recorded).toEqual([[amended('found-key', 4000, 100, maxCost, B100)]]);
  });

  it('has no floor when neither fill cost part is given (0): nothing is written, though 50 filled and fees were charged', async () => {
    store(held());
    const r = await checked();
    await feed(r, halfFilled());
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // compared
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(r.ready()).toBe(true);
  });

  it('does not by itself write a row for fees charged, with no fill cost given or one the store already counts', async () => {
    store(held());
    const r = await checked();
    await feed(r, halfFilled({ takerFees: 500_000 }));
    await feed(r, halfFilled({ takerFillCost: 100_000, takerFees: 600_000 }));
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
  });

  it.each([
    ['the floor is below what the store counts', 100_000, false],
    ['the floor equals what the store counts (400,000)', 200_000, false],
    ['the floor is one above what the store counts', 200_001, true],
  ])('writes a row only when the floor is above what the store counts: %s', async (_n, takerFillCost, written) => {
    store(held());
    const r = await checked();
    await feed(r, halfFilled({ takerFillCost }));
    expect(recorded).toEqual(written ? [[amended('found-key', 4000, 100, 400_001, B100)]] : []);
  });

  it.each([
    ['a floor equal to it (500,000)', 300_000, false],
    ['a floor one above it (500,001)', 300_001, true],
  ])('leaves an order the store counts at 500,000 (amended before) alone only for %s', async (_n, takerFillCost, written) => {
    store(held({ countedCost: 500_000 }));
    const r = await checked();
    await feed(r, halfFilled({ takerFillCost }));
    expect(recorded).toEqual(written ? [[amended('found-key', 4000, 100, 500_001, B100)]] : []);
  });

  it('never lowers the maximum: a floor below the price-times-count maximum counts that maximum', async () => {
    store(held({ countedCost: 10_000 })); // the store counts too little: re-priced at 4000 x 100
    const r = await checked();
    await feed(r, halfFilled({ takerFillCost: 100_000 })); // the floor is 300,000
    expect(recorded).toEqual([[amended('found-key', 4000, 100, 400_000, B100)]]);
  });

  it('counts an order whose fills are all done at the cost alone (remaining 0), and not below it for a negative remaining count', async () => {
    store(held());
    const r = await checked();
    await feed(r, update({ fillCount: 100, remainingCount: 0, takerFillCost: 500_000 }));
    expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, B100)]]);
    // a remaining count below 0 is counted as 0: the floor is the cost alone (500,001), not 40,000 less
    await feed(r, update({ fillCount: 100, remainingCount: -10, takerFillCost: 500_001 }));
    expect(recorded.at(-1)).toEqual([amended('found-key', 4000, 100, 500_001, B100)]);
    expect(recorded).toHaveLength(2);
  });

  describe('for an ask (the price paid is $1 less the yes price): no cost floor, the fee floor still counts', () => {
    it('gets no cost floor: fill costs alone write nothing (the bound 400,000 is what the store counts)', async () => {
      store(held({ bookSide: 'ask', yesPrice: 6000, largestPaid: 4000 }));
      const r = await checked();
      // a YES buy's floor would be 300,000 + 50 x 4,000 = 500,000
      await feed(r, update({ bookSide: 'ask', yesPrice: 6000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000 }));
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // compared
      expect(feeOf).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
      expect(lines).toEqual([]);
      expect(r.ready()).toBe(true);
    });

    it('is counted at the bound only when it grows, whatever its fill costs (a price raise: yes 5500 is paid 4500)', async () => {
      store(held({ bookSide: 'ask', yesPrice: 6000, largestPaid: 4000 }));
      const r = await checked();
      await feed(r, update({ bookSide: 'ask', yesPrice: 5500, fillCount: 50, remainingCount: 50, takerFillCost: 300_000 }));
      // 4,500 x 100, not 300,000 + 50 x 4,500 = 525,000; no fee given, so the bound alone
      expect(recorded).toEqual([[amended('found-key', 5500, 100, 450_000, bound(MULT, 'ask', 5500, 100))]]);
      expect(lines).toEqual([AMENDED]);
    });

    it('counts the fee floor at the ask (the fees plus the most the remaining count can pay at its limit), with the cost at the bound', async () => {
      store(held({ bookSide: 'ask', yesPrice: 6000, largestPaid: 4000 }));
      const r = await checked();
      await feed(r, update({ bookSide: 'ask', yesPrice: 5500, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      const rest = bound(MULT, 'ask', 5500, 50);
      expect(100_000 + rest).toBeGreaterThan(bound(MULT, 'ask', 5500, 100));
      expect(recorded).toEqual([[amended('found-key', 5500, 100, 450_000, 100_000 + rest)]]);
    });

    it('works from the update own limit for the fee floor, though the row is at the largest the store has (yes 6500 is paid 3500; the store 4000)', async () => {
      store(held({ bookSide: 'ask', yesPrice: 6000, largestPaid: 4000 }));
      const r = await checked();
      // a count raise, so the row is written
      await feed(r, update({ bookSide: 'ask', yesPrice: 6500, initialCount: 120, fillCount: 50, remainingCount: 50, takerFillCost: 400_000, takerFees: 100_000 }));
      const rest = bound(MULT, 'ask', 6500, 50);
      expect(rest).not.toBe(bound(MULT, 'ask', 6000, 50));
      expect(100_000 + rest).toBeGreaterThan(bound(MULT, 'ask', 6000, 120));
      // cost: 4,000 x 120 at the row's price (yes 6000, paid 4000, the store's largest); not 400,000 + 50 x 3,500 = 575,000
      expect(recorded).toEqual([[amended('found-key', 6000, 120, 480_000, 100_000 + rest)]]);
    });
  });

  describe('the fill cost read as unreadable above $1 a contract filled (a YES buy)', () => {
    // 50 filled is half a contract: its fill cost is read up to 500,000 ($0.50)
    it.each([
      ['50 filled', 50, 50, 500_000],
      ['80 filled', 80, 20, 800_000],
      ['1 filled', 1, 99, 10_000],
    ])('is a floor when it is exactly $1 a contract filled (%s): the cost plus the rest at the limit', async (_n, filled, remaining, paidSoFar) => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: filled, remainingCount: remaining, takerFillCost: paidSoFar }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, paidSoFar + remaining * 4000, B100)]]);
    });

    it.each([
      ['50 filled', 50, 50, 500_001],
      ['80 filled', 80, 20, 800_001],
      ['1 filled', 1, 99, 10_001],
    ])('is no floor one above that (%s): compared, nothing written', async (_n, filled, remaining, paidSoFar) => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: filled, remainingCount: remaining, takerFillCost: paidSoFar }));
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([]);
      expect(lines).toEqual([]);
      expect(r.ready()).toBe(true);
    });

    it('takes the sum of the two parts against that limit', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: 50, remainingCount: 50, takerFillCost: 250_000, makerFillCost: 250_000 }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 700_000, B100)]]);
      await feed(r, update({ fillCount: 50, remainingCount: 50, takerFillCost: 250_000, makerFillCost: 250_001 }));
      expect(recorded).toHaveLength(1); // unreadable: no floor above the 700,000 already counted
    });

    it('is no floor with a fill cost and nothing filled (above $1 a contract filled)', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: 0, remainingCount: 100, takerFillCost: 1 }));
      expect(recorded).toEqual([]);
    });
  });

  describe('the fee floor', () => {
    it('is the fees so far plus the most fee the remaining count can pay at its limit', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: 100_000 }));
      expect(100_000 + B50).toBeGreaterThan(B100);
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, 100_000 + B50)]]);
    });

    it.each([
      ['the taker part alone', { takerFees: 100_000 }],
      ['the maker part alone', { makerFees: 100_000 }],
      ['both parts (added)', { takerFees: 60_000, makerFees: 40_000 }],
      ['a part given as 0 and the other', { takerFees: 0, makerFees: 100_000 }],
    ] as Array<[string, Partial<PrivateOrderUpdate>]>)('sums the fee parts given: %s', async (_n, over) => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000, ...over }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, 100_000 + B50)]]);
    });

    it('is the fees alone when nothing remains', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: 100, remainingCount: 0, takerFillCost: 500_000, takerFees: 70_000 }));
      expect(70_000).toBeGreaterThan(B100);
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, 70_000)]]);
    });

    it('is the fees alone for a remaining count below 0', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: 100, remainingCount: -10, takerFillCost: 500_000, takerFees: 70_000 }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, 70_000)]]);
    });

    it.each([
      ['one below the bound', -1, 0],
      ['equal to the bound', 0, 0],
      ['one above the bound', 1, 1],
    ])('is used only when it is larger than the bound (the most fee for the whole count at the largest price): the floor is %s', async (_n, offset, over) => {
      const d = B100 - B50; // the fees at which the floor equals the bound
      expect(d).toBeGreaterThan(1);
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: d + offset }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, B100 + over)]]);
    });

    it('is not used when no fee is given: the bound alone', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000 }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, B100)]]);
    });

    it('leaves the order unpriced when the multiplier is unknown, whatever the fees charged', async () => {
      store(held());
      const r = await checked({ retryMs: 5000 });
      fee.largestSince.mockImplementation(() => undefined);
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: 100_000 }));
      expect(recorded).toEqual([]);
      expect(lines).toEqual([AMEND_UNPRICED]);
      expect(r.ready()).toBe(false);
    });

    it('is unrecordable when it is one above 10^12 (the store takes up to 10^12)', async () => {
      store(held());
      const r = await checked({ retryMs: 5000 });
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: MAX_MONEY - B50 + 1 }));
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([]);
      expect(lines).toEqual([AMEND_UNRECORDABLE]);
      expect(r.ready()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
    });

    it('is recorded when it is exactly 10^12', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: MAX_MONEY - B50 }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, MAX_MONEY)]]);
      expect(lines).toEqual([AMENDED]);
    });

    it('keeps the larger fees seen: a later, smaller one does not replace an earlier, larger one', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: 200_000 }));
      await feed(r, halfFilled({ takerFillCost: 300_001, takerFees: 20_000 }));
      expect(20_000 + B50).toBeGreaterThan(B100);
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 500_000, 200_000 + B50),
        amended('found-key', 4000, 100, 500_001, 200_000 + B50),
      ]);
    });

    it('keeps the larger fees seen: a later, larger one replaces an earlier, smaller one', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: 20_000 }));
      await feed(r, halfFilled({ takerFillCost: 300_001, takerFees: 200_000 }));
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 500_000, 20_000 + B50),
        amended('found-key', 4000, 100, 500_001, 200_000 + B50),
      ]);
    });

    it('keeps the fees when a later update gives none', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000, takerFees: 200_000 }));
      await feed(r, halfFilled({ takerFillCost: 300_001 }));
      await feed(r, halfFilled({ takerFillCost: 300_002, takerFees: 0 }));
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 500_000, 200_000 + B50),
        amended('found-key', 4000, 100, 500_001, 200_000 + B50),
        amended('found-key', 4000, 100, 500_002, 200_000 + B50),
      ]);
    });

    it('keeps the fees of an earlier update when the first gave none and a later one does', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000 }));
      await feed(r, halfFilled({ takerFillCost: 300_001, takerFees: 200_000 }));
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 500_000, B100),
        amended('found-key', 4000, 100, 500_001, 200_000 + B50),
      ]);
    });

    it('keeps the larger remaining count seen: a later, smaller one does not replace it', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      // more filled, less remaining, a higher cost floor (400,000 + 40 x 4,000 = 560,000) so the update is compared
      await feed(r, update({ fillCount: 60, remainingCount: 40, takerFillCost: 400_000, takerFees: 100_000 }));
      expect(B40).not.toBe(B50);
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 500_000, 100_000 + B50),
        amended('found-key', 4000, 100, 560_000, 100_000 + B50),
      ]);
    });

    it('keeps the larger remaining count seen: a later, larger one replaces a smaller one', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: 60, remainingCount: 40, takerFillCost: 300_000, takerFees: 100_000 }));
      await feed(r, update({ fillCount: 50, remainingCount: 50, takerFillCost: 300_001, takerFees: 100_000 }));
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 460_000, 100_000 + B40),
        amended('found-key', 4000, 100, 500_001, 100_000 + B50),
      ]);
    });

    it('keeps the limit whose worst fee price is the larger: a bid at 4000 (worst 4000) then 6000 (worst 5000, the peak) counts at 6000', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      await feed(r, update({ yesPrice: 6000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      const rest4 = bound(MULT, 'bid', 4000, 50);
      const rest6 = bound(MULT, 'bid', 6000, 50);
      expect(rest6).toBeGreaterThan(rest4);
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 500_000, 100_000 + rest4),
        amended('found-key', 6000, 100, 600_000, 100_000 + rest6),
      ]);
    });

    it('keeps the limit whose worst fee price is the larger: a bid at 6000 then 4000 stays at 6000', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ yesPrice: 6000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      // a higher cost floor (400,001 + 50 x 4,000 = 600,001) so the update is compared
      await feed(r, update({ yesPrice: 4000, fillCount: 50, remainingCount: 50, takerFillCost: 400_001, takerFees: 100_000 }));
      const rest6 = bound(MULT, 'bid', 6000, 50);
      expect(rest6).not.toBe(bound(MULT, 'bid', 4000, 50));
      expect(amendedSteps()).toEqual([
        amended('found-key', 6000, 100, 600_000, 100_000 + rest6),
        amended('found-key', 6000, 100, 600_001, 100_000 + rest6),
      ]);
    });

    it('keeps the earlier limit when two have the same worst fee price (bids at 5000 and 7000, both at the peak): the same fee either way', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ yesPrice: 5000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      await feed(r, update({ yesPrice: 7000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      const rest = bound(MULT, 'bid', 5000, 50);
      expect(bound(MULT, 'bid', 7000, 50)).toBe(rest);
      expect(amendedSteps()).toEqual([
        amended('found-key', 5000, 100, 550_000, 100_000 + rest), // 300,000 + 50 x 5,000
        amended('found-key', 7000, 100, 700_000, 100_000 + rest),
      ]);
    });

    it('takes the larger fees, the larger remaining count and the limit of the larger worst fee price from different updates', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ yesPrice: 6000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 20_000 }));
      // a higher cost floor (440,001 + 40 x 4,000 = 600,001) so the update is compared
      await feed(r, update({ yesPrice: 4000, fillCount: 60, remainingCount: 40, takerFillCost: 440_001, takerFees: 200_000 }));
      const rest = bound(MULT, 'bid', 6000, 50);
      expect(amendedSteps().at(-1)).toEqual(amended('found-key', 6000, 100, 600_001, 200_000 + rest));
    });

    it('is the fees plus the fee of the remaining count when one remains (0.01 contract), not the fees alone', async () => {
      store(held());
      const r = await checked();
      const rest1 = bound(MULT, 'bid', 4000, 1);
      expect(rest1).toBeGreaterThan(0);
      expect(200_000 + rest1).toBeGreaterThan(B100);
      // 99 filled for $0.045 each, 1 remaining: the cost floor is 450,000 + 4,000 = 454,000
      await feed(r, update({ fillCount: 99, remainingCount: 1, takerFillCost: 450_000, takerFees: 200_000 }));
      expect(amendedSteps()).toEqual([amended('found-key', 4000, 100, 454_000, 200_000 + rest1)]);
    });

    // The limit kept with the larger worst fee price is met again only by a third update: the worst fee price kept by the first two
    // decides which of them the third is weighed against. The worst fee price is the paid price capped at 5000.
    it('keeps the worst fee price of the limit it keeps, so a third update is weighed against it: bids at 2000, 6000 (worst 5000), then 3000 stay at 6000', async () => {
      store(held());
      const r = await checked();
      const rest6 = bound(MULT, 'bid', 6000, 50);
      expect(rest6).not.toBe(bound(MULT, 'bid', 3000, 50));
      expect(rest6).not.toBe(bound(MULT, 'bid', 2000, 50));
      await feed(r, update({ yesPrice: 2000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      await feed(r, update({ yesPrice: 6000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      // a higher cost floor (490,000 + 50 x 3,000 = 640,000) so the update is compared
      await feed(r, update({ yesPrice: 3000, fillCount: 50, remainingCount: 50, takerFillCost: 490_000, takerFees: 100_000 }));
      expect(100_000 + rest6).toBeGreaterThan(bound(MULT, 'bid', 6000, 100));
      expect(amendedSteps().at(-1)).toEqual(amended('found-key', 6000, 100, 640_000, 100_000 + rest6));
    });

    it('keeps the worst fee price of the earlier limit when the later one has a smaller worst fee price: bids at 6000, 2000, then 3000 stay at 6000', async () => {
      store(held());
      const r = await checked();
      const rest6 = bound(MULT, 'bid', 6000, 50);
      expect(rest6).not.toBe(bound(MULT, 'bid', 3000, 50));
      await feed(r, update({ yesPrice: 6000, fillCount: 50, remainingCount: 50, takerFillCost: 300_000, takerFees: 100_000 }));
      await feed(r, update({ yesPrice: 2000, fillCount: 50, remainingCount: 50, takerFillCost: 400_000, takerFees: 100_000 }));
      // a higher cost floor (490,000 + 50 x 3,000 = 640,000) so the update is compared
      await feed(r, update({ yesPrice: 3000, fillCount: 50, remainingCount: 50, takerFillCost: 490_000, takerFees: 100_000 }));
      expect(100_000 + rest6).toBeGreaterThan(bound(MULT, 'bid', 6000, 100));
      expect(amendedSteps().at(-1)).toEqual(amended('found-key', 6000, 100, 640_000, 100_000 + rest6));
    });
  });

  describe('the cost floor kept', () => {
    it('is the largest seen: a later update with a lower floor (and a raised price) is counted at the earlier floor', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000 }));
      // 150,000 + 50 x 4,500 = 375,000 is below 500,000; the price raise alone would count 450,000
      await feed(r, halfFilled({ yesPrice: 4500, takerFillCost: 150_000 }));
      expect(amendedSteps()).toEqual([
        amended('found-key', 4000, 100, 500_000, B100),
        amended('found-key', 4500, 100, 500_000, bound(MULT, 'bid', 4500, 100)),
      ]);
    });

    it('is compared when an update raises only the floor (same price, same count), and not when it does not', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 100_000 })); // floor 300,000: compared, below what the store counts
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      await feed(r, halfFilled({ takerFillCost: 100_000 })); // the same
      await feed(r, halfFilled({ takerFillCost: 50_000 })); // lower
      await feed(r, halfFilled()); // none given
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      await feed(r, halfFilled({ takerFillCost: 100_001 })); // one higher
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
      expect(recorded).toEqual([]);
    });

    it('is remembered when an order is amended: the same floor is not compared again, one more is', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000 }));
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, B100)]]);
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      await feed(r, halfFilled({ takerFillCost: 300_000 }));
      await feed(r, halfFilled({ takerFillCost: 299_999 }));
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      expect(recorded).toHaveLength(1);
      await feed(r, halfFilled({ takerFillCost: 300_001 }));
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(2);
      expect(recorded).toEqual([[amended('found-key', 4000, 100, 500_000, B100)], [amended('found-key', 4000, 100, 500_001, B100)]]);
    });

    it('is remembered when the store already counts it ("same"): the same floor is not compared again', async () => {
      store(held({ countedCost: 500_000 }));
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: 300_000 }));
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      await feed(r, halfFilled({ takerFillCost: 300_000 }));
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([]);
    });

    it('starts the comparison over when it grew meanwhile (during the fee read): the second pass counts it, and the update is found counted', async () => {
      store(held());
      const r = await checked();
      const pending = deferred<MarketFee | undefined>();
      feeOf.mockImplementationOnce(() => pending.promise);
      r.onUpdate(update({ yesPrice: 4500 }));
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(1);
      r.onUpdate(halfFilled({ takerFillCost: 300_000 })); // raises only the floor (paid 4000 is below the 4500 seen)
      await flush();
      expect(recorded).toEqual([]);
      pending.resolve(fee);
      await flush();
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      expect(ledger.getOrder.mock.calls).toEqual([['found-key'], ['found-key'], ['found-key']]); // found, pass 1, pass 2
      expect(feeOf).toHaveBeenCalledTimes(2);
      expect(recorded).toEqual([
        [amended('found-key', 4500, 100, 450_000, bound(MULT, 'bid', 4500, 100))],
        [amended('found-key', 4500, 100, 500_000, bound(MULT, 'bid', 4500, 100))],
      ]);
      expect(r.ready()).toBe(true);
    });

    it('does not start the comparison over for a lower floor that comes meanwhile', async () => {
      store(held());
      const r = await checked();
      const pending = deferred<MarketFee | undefined>();
      feeOf.mockImplementationOnce(() => pending.promise);
      r.onUpdate(halfFilled({ yesPrice: 4500, takerFillCost: 300_000 })); // floor 300,000 + 50 x 4,500 = 525,000
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(1);
      r.onUpdate(halfFilled({ yesPrice: 4500, takerFillCost: 200_000 })); // lower (425,000)
      r.onUpdate(halfFilled({ yesPrice: 4500, takerFillCost: 300_000 })); // the same
      await flush();
      pending.resolve(fee);
      await flush();
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      expect(ledger.getOrder.mock.calls).toEqual([['found-key'], ['found-key']]);
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([[amended('found-key', 4500, 100, 525_000, bound(MULT, 'bid', 4500, 100))]]);
      expect(r.ready()).toBe(true);
    });
  });

  // A fill cost is read only up to $1 a contract filled, and a count up to 1,000,000 (10,000 contracts), so a floor is at most 10^10:
  // the store's limit of 10^12 on a cost is never reached through one.
  describe('the floor size (a fill cost up to $1 a contract filled)', () => {
    it('writes the largest floor a count of 1,000,000 gives: all filled at $1 a contract, 10^10', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ initialCount: 1_000_000, fillCount: 1_000_000, remainingCount: 0, takerFillCost: 10_000_000_000 }));
      expect(recorded).toEqual([[amended('found-key', 4000, 1_000_000, 10_000_000_000, bound(MULT, 'bid', 4000, 1_000_000))]]);
      expect(lines).toEqual([AMENDED]);
      expect(r.ready()).toBe(true);
    });

    it('takes a fill cost one above that as unreadable: counted at the bound for the count alone, 4,000 x 1,000,000', async () => {
      store(held());
      const r = await checked();
      await feed(r, update({ initialCount: 1_000_000, fillCount: 1_000_000, remainingCount: 0, takerFillCost: 10_000_000_001 }));
      expect(recorded).toEqual([[amended('found-key', 4000, 1_000_000, 4_000_000_000, bound(MULT, 'bid', 4000, 1_000_000))]]);
      expect(lines).toEqual([AMENDED]);
    });

    it('takes a fill cost beyond a safe integer as unreadable: no floor, nothing written, nothing unrecordable', async () => {
      store(held());
      const r = await checked();
      await feed(r, halfFilled({ takerFillCost: Number.MAX_SAFE_INTEGER }));
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      expect(feeOf).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
      expect(lines).toEqual([]);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
