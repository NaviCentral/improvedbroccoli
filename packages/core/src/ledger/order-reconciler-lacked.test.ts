import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { KalshiOrder, OrderClient, OrderRead, OrdersRead } from '../kalshi/orders';
import { maxOrderCost, maxOrderFee } from './order-cost';
import type { PrivateOrderUpdate } from '../live/private-messages';
import { BAD_ORDER } from './order-events';
import type { MarketFee } from './order-fee';
import { MAX_KEPT_STEPS, MAX_KNOWN_IDS, MAX_OLD_IDS, MIN_ROUND_GAP_MS, OrderReconciler, type OrderReconcilerOptions } from './order-reconciler';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from './types';

// How the order reconciler settles one order (found, held, added, old, unpriced, unrecordable), the feed's steps kept for an order
// that lacks, ready(), the limited lines and the fee cache. Everything here is synthetic.

const NOW = 1_800_000_000_000;
/** Not a whole second. */
const MIDNIGHT = 1_799_990_000_123;
const OID = 'ORD-1';
const OID2 = 'ORD-2';
const OID3 = 'ORD-3';
const TICKER = 'TICK-1';
const TICKER2 = 'TICK-2';
const UUID1 = 'a1b2c3d4-0000-4000-8000-000000000001';

/** The checked line: orders added from elsewhere, orders known to lack after the check. */
const checkedLine = (added: number, left: number): string =>
  `ledger: today's orders on Kalshi are checked (${added} added from elsewhere, ${left} still to add)`;
const CHECKED_0_0 = checkedLine(0, 0);
const CHECKED_0_1 = checkedLine(0, 1);
const CHECKED_0_2 = checkedLine(0, 2);
const CHECKED_0_5 = checkedLine(0, 5);
const CHECKED_1_0 = checkedLine(1, 0);
const CHECKED_2_0 = checkedLine(2, 0);
const CHECK_FAILED = "ledger: today's orders on Kalshi could not be checked yet; trying again";
const UNPRICED = 'ledger: an order placed elsewhere could not be priced (its fee is unknown); no new order goes until it is';
const UNRECORDABLE = "ledger: an order placed elsewhere could not be recorded (improvedbroccoli can't take its price or count); no new order goes until it is";
const UNREAD = 'ledger: an order placed elsewhere could not be read from Kalshi yet; trying again';
const NOT_ADDED = 'ledger: an order placed elsewhere could not be added yet; trying again';
const ADDED = 'ledger: an order placed elsewhere is added to the day';
const TEN_MIN = 600_000;

function dec(text: string): ExactDecimal {
  const d = parseExactDecimal(text);
  if (d === null) throw new Error(`bad decimal ${text}`);
  return d;
}
const MULT = dec('0.07');
const MULT2 = dec('0.035');
/** So large that the fee bound is beyond a safe integer. */
const HUGE = dec('1' + '0'.repeat(40));

type FakeFee = { eventTicker: string; largestSince: ReturnType<typeof vi.fn<(fromMs: number) => ExactDecimal | undefined>> };
function marketFee(mult: ExactDecimal | undefined = MULT, eventTicker = 'EVT-1'): FakeFee {
  return { eventTicker, largestSince: vi.fn<(fromMs: number) => ExactDecimal | undefined>(() => mult) };
}

function order(over: Partial<KalshiOrder> = {}): KalshiOrder {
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

/** An order Kalshi gave no creation time for. */
function orderWithoutTime(over: Partial<KalshiOrder> = {}): KalshiOrder {
  const o = order(over);
  delete o.createdTimeMs;
  return o;
}

/** A committed order; what the store counts for it (KaDesk's decision 28) is its commit's unless said, so a read of the same price and count is the same. */
function committed(over: Partial<CommittedOrder> = {}): CommittedOrder {
  const c: Omit<CommittedOrder, 'countedCost' | 'countedFee' | 'largestPaid' | 'largestCount'> = {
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
    committedAtMs: NOW - 5000,
    state: 'accepted',
    stateAtMs: NOW - 4000,
    orderId: OID,
    ...over,
  };
  return {
    ...c,
    countedCost: over.countedCost ?? c.maxCost,
    countedFee: over.countedFee ?? c.maxFee,
    largestPaid: over.largestPaid ?? (c.bookSide === 'bid' ? c.yesPrice : 10_000 - c.yesPrice),
    largestCount: over.largestCount ?? c.count,
  };
}

function page(orders: KalshiOrder[], cursor = '', skipped = 0): OrdersRead {
  return { kind: 'ok', orders, cursor, skipped };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

let events: string[];

class FakeLedger {
  ready = true;
  held = new Map<string, CommittedOrder>();
  keys = new Map<string, string>();
  open: CommittedOrder[] = [];
  commits: OrderCommitInput[] = [];
  isReady = vi.fn((): boolean => this.ready);
  /** The store's order for a key: one set in `held`, else (a key `keys` names for a Kalshi order ID) a plain committed order the same price and count as the fixtures' orders. */
  getOrder = vi.fn(async (key: string): Promise<CommittedOrder | undefined> => {
    const set = this.held.get(key);
    if (set !== undefined) return set;
    for (const [orderId, k] of this.keys) if (k === key) return committed({ orderKey: key, orderId });
    return undefined;
  });
  orderKeyFor = vi.fn(async (orderId: string): Promise<string | undefined> => this.keys.get(orderId));
  commitOrder = vi.fn(async (input: OrderCommitInput): Promise<OrderCommitResult> => {
    events.push('commit');
    this.commits.push(input);
    return 'committed';
  });
  openOrders = vi.fn(async (): Promise<CommittedOrder[]> => this.open);
}

class FakeOrders {
  reads = new Map<string, OrderRead>();
  getOrders = vi.fn(async (_q: Parameters<OrderClient['getOrders']>[0]): Promise<OrdersRead> => page([]));
  getHistoricalOrders = vi.fn(async (_q: Parameters<OrderClient['getHistoricalOrders']>[0]): Promise<OrdersRead> => page([]));
  historicalCutoff = vi.fn(async (): Promise<Awaited<ReturnType<OrderClient['historicalCutoff']>>> => ({ kind: 'ok', ordersUpdatedMs: MIDNIGHT }));
  getOrder = vi.fn(async (id: string): Promise<OrderRead> => this.reads.get(id) ?? { kind: 'not-found' });
  /** Kalshi answers a read of this order by its order ID with it. */
  serve(o: KalshiOrder): void {
    this.reads.set(o.orderId, { kind: 'ok', order: o });
  }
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
let localDate: ReturnType<typeof vi.fn<(ms: number) => string>>;
let localMidnight: ReturnType<typeof vi.fn<(ms: number) => number>>;
let rec: OrderReconciler | undefined;

function make(over: Partial<OrderReconcilerOptions> = {}): OrderReconciler {
  rec = new OrderReconciler({
    ledger,
    orders,
    steps: {
      record: (s) => {
        events.push('record');
        recorded.push([...s]);
      },
      pending: () => pendingSteps(),
    },
    feeOf,
    feedLive: () => feedLive(),
    log: (l) => void lines.push(l),
    now: () => clock,
    localDate,
    localMidnight,
    ...over,
  });
  return rec;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0);
}

/** Lets the gap between asked-for rounds pass (the clock and the timers), so the next `onLacked` or `recheck` starts a round at once. */
async function passGap(ms: number = MIN_ROUND_GAP_MS): Promise<void> {
  clock += ms;
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
}

/** The feed's step for an order the store doesn't hold, under the key the tracker guessed. */
function feedStep(n: number, orderId: string = OID): OrderStepInput {
  return { orderKey: 'feed-key', kind: 'executed', atMs: NOW - 500 + n, orderId };
}

/** The step the read of `o` writes under `key`. */
function readStep(key: string, o: KalshiOrder = order()): OrderStepInput {
  return { orderKey: key, kind: 'accepted', atMs: NOW, orderId: o.orderId };
}

/** Hands steps over as the tracker does, with the round held back (the ledger not ready), so the next `run` is the first round. */
async function queue(r: OrderReconciler, ...steps: OrderStepInput[]): Promise<void> {
  ledger.ready = false;
  for (const s of steps) r.onLacked(s);
  await flush();
}

/** One round, to its end. */
async function run(r: OrderReconciler): Promise<void> {
  ledger.ready = true;
  await r.runNow();
  await flush();
}

async function lack(r: OrderReconciler, ...steps: OrderStepInput[]): Promise<void> {
  await queue(r, ...steps);
  await run(r);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  clock = NOW;
  events = [];
  ledger = new FakeLedger();
  orders = new FakeOrders();
  recorded = [];
  lines = [];
  pendingSteps = () => 0;
  feedLive = () => true;
  fee = marketFee();
  feeOf = vi.fn<(ticker: string) => Promise<MarketFee | undefined>>(async () => fee);
  localDate = vi.fn((ms: number) => `D${ms}`);
  localMidnight = vi.fn((_ms: number) => MIDNIGHT);
});

afterEach(() => {
  rec?.stop();
  rec = undefined;
  vi.useRealTimers();
});

describe('how one order is settled: the key', () => {
  it.each([
    ['a UUID client order ID', UUID1],
    ['a client order ID that is no UUID', 'client-1'],
  ])('asks for the key by Kalshi order ID first (%s) and writes the steps under the key it finds', async (_n, clientOrderId) => {
    const o = order({ clientOrderId });
    orders.serve(o);
    ledger.keys.set(OID, 'found-key');
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    expect(ledger.orderKeyFor).toHaveBeenCalledWith(OID);
    // the store's order under that key, then again to compare with the read (KaDesk's decision 28)
    expect(ledger.getOrder.mock.calls).toEqual([['found-key'], ['found-key']]);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([[readStep('found-key')], [{ ...feedStep(1), orderKey: 'found-key' }]]);
    expect(lines).toEqual([CHECKED_0_1]);
    expect(r.ready()).toBe(true);
  });

  it.each([
    ['a UUID client order ID: the client order ID', UUID1, UUID1],
    ['a client order ID that is no UUID: kalshi:<order ID>', 'client-1', `kalshi:${OID}`],
  ])('else reads the key from the order (%s) and writes the steps under it when held', async (_n, clientOrderId, key) => {
    const o = order({ clientOrderId });
    orders.serve(o);
    ledger.held.set(key, committed({ orderKey: key, orderId: OID }));
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.orderKeyFor.mock.invocationCallOrder[0]).toBeLessThan(ledger.getOrder.mock.invocationCallOrder[0] as number);
    expect(ledger.getOrder.mock.calls).toEqual([[key], [key]]); // the second to compare with the read (KaDesk's decision 28)
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[readStep(key)], [{ ...feedStep(1), orderKey: key }]]);
    expect(lines).toEqual([CHECKED_0_1]);
  });

  it('counts a held order with no Kalshi order ID yet as the same order', async () => {
    const o = order();
    orders.serve(o);
    ledger.held.set(UUID1, committed({ orderKey: UUID1, orderId: undefined, state: 'committed' }));
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [UUID1]]);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
  });

  it('keeps a held order whose order ID is another Kalshi order apart under kalshi:<order ID> (held there: steps under it)', async () => {
    const o = order();
    orders.serve(o);
    ledger.held.set(UUID1, committed({ orderKey: UUID1, orderId: 'OTHER-ORDER' }));
    ledger.held.set(`kalshi:${OID}`, committed({ orderKey: `kalshi:${OID}`, orderId: OID, source: 'kalshi' }));
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [`kalshi:${OID}`], [`kalshi:${OID}`]]); // the last to compare with the read
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[readStep(`kalshi:${OID}`)], [{ ...feedStep(1), orderKey: `kalshi:${OID}` }]]);
    expect(lines).toEqual([CHECKED_0_1]);
  });

  it('keeps a held order whose order ID is another Kalshi order apart under kalshi:<order ID> (not held there: committed under it)', async () => {
    const o = order();
    orders.serve(o);
    ledger.held.set(UUID1, committed({ orderKey: UUID1, orderId: 'OTHER-ORDER' }));
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.getOrder.mock.calls).toEqual([[UUID1], [`kalshi:${OID}`], [`kalshi:${OID}`]]); // the last compares the added order right after its commit
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.orderKey).toBe(`kalshi:${OID}`);
    expect(recorded).toEqual([[readStep(`kalshi:${OID}`)], [{ ...feedStep(1), orderKey: `kalshi:${OID}` }]]);
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
  });

  it('gives a held old order its steps: held comes before old', async () => {
    const o = order({ createdTimeMs: MIDNIGHT - 5000 });
    orders.serve(o);
    ledger.held.set(UUID1, committed({ orderKey: UUID1, orderId: OID }));
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
  });

  it('settles an order a check lists the same way (the key found by Kalshi order ID)', async () => {
    const o = order();
    orders.getOrders.mockResolvedValue(page([o]));
    ledger.keys.set(OID, 'found-key');
    const r = make();
    await run(r);
    expect(ledger.orderKeyFor).toHaveBeenCalledWith(OID);
    expect(ledger.getOrder.mock.calls).toEqual([['found-key'], ['found-key']]);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[readStep('found-key')]]);
    expect(lines).toEqual([CHECKED_0_0]);
    expect(r.ready()).toBe(true);
  });
});

describe('how one order is settled: adding an order the store lacks', () => {
  it('commits it with the exact input, then writes its steps, then the feed steps kept (a bid, no subaccount)', async () => {
    const o = order();
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(feeOf).toHaveBeenCalledWith(TICKER);
    expect(fee.largestSince).toHaveBeenCalledTimes(1);
    expect(fee.largestSince).toHaveBeenCalledWith(NOW - 1000);
    const maxFee = maxOrderFee(MULT, 'bid', 4000, 100);
    expect(maxFee).toBeGreaterThan(0);
    expect(maxOrderCost('bid', 4000, 100)).toBe(400_000);
    expect(ledger.commits).toEqual([
      {
        orderKey: UUID1,
        source: 'kalshi',
        subaccount: 0,
        ticker: TICKER,
        eventTicker: 'EVT-1',
        bookSide: 'bid',
        yesPrice: 4000,
        count: 100,
        immediateClose: false,
        maxCost: 400_000,
        maxFee,
        localDate: `D${NOW - 1000}`,
        atMs: NOW - 1000,
      },
    ]);
    expect(events).toEqual(['commit', 'record', 'record']);
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
    expect(r.ready()).toBe(true);
  });

  it('commits an ask in subaccount 3 at its own cost, fee and count', async () => {
    const o = order({ bookSide: 'ask', yesPrice: 3000, initialCount: 250, subaccount: 3, ticker: TICKER2, createdTimeMs: NOW - 60_000, status: 'canceled' });
    orders.serve(o);
    feeOf.mockImplementation(async () => marketFee(MULT2, 'EVT-9'));
    const r = make();
    await lack(r, feedStep(1));
    const maxFee = maxOrderFee(MULT2, 'ask', 3000, 250);
    expect(maxFee).toBeGreaterThan(0);
    expect(maxFee).not.toBe(maxOrderFee(MULT, 'ask', 3000, 250));
    expect(maxOrderCost('ask', 3000, 250)).toBe(1_750_000);
    expect(feeOf).toHaveBeenCalledWith(TICKER2);
    expect(ledger.commits).toEqual([
      {
        orderKey: UUID1,
        source: 'kalshi',
        subaccount: 3,
        ticker: TICKER2,
        eventTicker: 'EVT-9',
        bookSide: 'ask',
        yesPrice: 3000,
        count: 250,
        immediateClose: false,
        maxCost: 1_750_000,
        maxFee,
        localDate: `D${NOW - 60_000}`,
        atMs: NOW - 60_000,
      },
    ]);
    expect(recorded[0]).toEqual([{ orderKey: UUID1, kind: 'canceled', atMs: NOW, count: 250, orderId: OID }]);
  });

  it.each([
    ['fills plus remaining exceed the initial count (an order amended before improvedbroccoli saw it)', 60, 80, 140],
    ['fills plus remaining are below the initial count', 60, 20, 100],
  ])('commits it at the larger of its initial count and its filled plus remaining count, with its cost and fee at that count (%s)', async (_n, fillCount, remainingCount, count) => {
    const o = order({ initialCount: 100, fillCount, remainingCount });
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    const maxFee = maxOrderFee(MULT, 'bid', 4000, count);
    expect(maxFee).toBeGreaterThan(0);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]!.count).toBe(count);
    expect(ledger.commits[0]!.maxCost).toBe(maxOrderCost('bid', 4000, count));
    expect(ledger.commits[0]!.maxCost).toBe(4000 * count);
    expect(ledger.commits[0]!.maxFee).toBe(maxFee);
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
  });

  it('dates an order by its creation time, no later than now', async () => {
    const o = order({ createdTimeMs: NOW - 1000 });
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(fee.largestSince).toHaveBeenCalledWith(NOW - 1000);
    expect(localDate).toHaveBeenCalledWith(NOW - 1000);
    expect(ledger.commits[0]?.atMs).toBe(NOW - 1000);
    expect(ledger.commits[0]?.localDate).toBe(`D${NOW - 1000}`);
  });

  it('uses now when Kalshi gave no creation time, and asks the fee from local midnight', async () => {
    const o = orderWithoutTime();
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(localMidnight).toHaveBeenCalledWith(NOW);
    expect(fee.largestSince).toHaveBeenCalledTimes(1);
    expect(fee.largestSince).toHaveBeenCalledWith(MIDNIGHT);
    expect(localDate).toHaveBeenCalledWith(NOW);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.atMs).toBe(NOW);
    expect(ledger.commits[0]?.localDate).toBe(`D${NOW}`);
  });

  it('clamps a creation time in the future to now (the date, the time and the fee read)', async () => {
    const o = order({ createdTimeMs: NOW + 5000 });
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(fee.largestSince).toHaveBeenCalledTimes(1);
    expect(fee.largestSince).toHaveBeenCalledWith(NOW);
    expect(localDate).toHaveBeenCalledWith(NOW);
    expect(ledger.commits[0]?.atMs).toBe(NOW);
    expect(ledger.commits[0]?.localDate).toBe(`D${NOW}`);
  });

  it('keeps a creation time of exactly now as it is', async () => {
    const o = order({ createdTimeMs: NOW });
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(fee.largestSince).toHaveBeenCalledWith(NOW);
    expect(ledger.commits[0]?.atMs).toBe(NOW);
  });

  it('adds an order created at local midnight exactly (the day starts there)', async () => {
    const o = order({ createdTimeMs: MIDNIGHT });
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.atMs).toBe(MIDNIGHT);
    expect(fee.largestSince).toHaveBeenCalledWith(MIDNIGHT);
  });

  it('leaves an order created before local midnight: no commit, no steps, no fee read, and forgets it', async () => {
    const o = order({ createdTimeMs: MIDNIGHT - 1 });
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1), feedStep(2));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1]);
    expect(r.ready()).toBe(true);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    // remembered as old: its updates are not read again
    r.onLacked(feedStep(3));
    await flush();
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(true);
  });

  it('takes a commit answering repeat as held: the steps written, the feed steps re-keyed, no added line', async () => {
    const o = order();
    orders.serve(o);
    ledger.commitOrder.mockImplementation(async (input) => {
      events.push('commit');
      ledger.commits.push(input);
      return 'repeat';
    });
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
    expect(lines).toEqual([CHECKED_0_1]);
    expect(r.ready()).toBe(true);
  });

  it('adds a listed order through a check (the order stays out of the added line, the check counts it)', async () => {
    const o = order();
    orders.getOrders.mockResolvedValue(page([o]));
    const r = make();
    await run(r);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ orderKey: UUID1, source: 'kalshi', subaccount: 0, count: 100, atMs: NOW - 1000 });
    expect(events).toEqual(['commit', 'record']);
    expect(recorded).toEqual([[readStep(UUID1)]]);
    expect(lines).toEqual([CHECKED_1_0]);
    expect(r.ready()).toBe(true);
  });

  it('leaves a listed old order alone and still passes the check', async () => {
    const o = order({ createdTimeMs: MIDNIGHT - 1 });
    orders.getOrders.mockResolvedValue(page([o]));
    const r = make();
    await run(r);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_0]);
    expect(r.ready()).toBe(true);
  });

  it('does not commit after stop() while the fee read is pending', async () => {
    const o = order();
    orders.serve(o);
    const pendingFee = deferred<MarketFee | undefined>();
    feeOf.mockImplementation(() => pendingFee.promise);
    const r = make();
    await queue(r, feedStep(1));
    const running = run(r);
    await flush();
    expect(feeOf).toHaveBeenCalledTimes(1);
    r.stop();
    pendingFee.resolve(fee);
    await running;
    await flush();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1]);
    expect(r.ready()).toBe(false);
  });

  it('writes nothing after stop() while the order read is pending', async () => {
    const o = order();
    const pendingRead = deferred<OrderRead>();
    orders.getOrder.mockImplementation(() => pendingRead.promise);
    const r = make();
    await queue(r, feedStep(1));
    const running = run(r);
    await flush();
    expect(orders.getOrder).toHaveBeenCalledWith(OID);
    r.stop();
    pendingRead.resolve({ kind: 'ok', order: o });
    await running;
    await flush();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });
});

describe('an order is settled with the time it is settled at', () => {
  /** The local midnight that falls after the check began and before its orders are settled. */
  const NEW_MIDNIGHT = NOW + 10_000;
  const SETTLED_AT = NEW_MIDNIGHT + 5000;
  const MIN_TS = Math.floor(MIDNIGHT / 1000) - 60;

  /** The clock passes local midnight while the list is read: the check began on the old day. */
  function crossMidnightWhileListing(...listed: KalshiOrder[]): void {
    localMidnight.mockImplementation((ms: number) => (ms >= NEW_MIDNIGHT ? NEW_MIDNIGHT : MIDNIGHT));
    orders.getOrders.mockImplementation(async () => {
      clock = SETTLED_AT;
      return page(listed);
    });
  }

  it('dates an order by its creation after the new midnight, with the day it is settled in', async () => {
    const o = order({ createdTimeMs: NEW_MIDNIGHT + 1000 }); // after the check's now: only the settle-time now doesn't clamp it
    crossMidnightWhileListing(o);
    const r = make();
    await run(r);
    expect(orders.getOrders.mock.calls[0]?.[0]).toMatchObject({ minTs: MIN_TS }); // the list is still from the check's day
    expect(localMidnight.mock.calls).toEqual([[NOW], [SETTLED_AT]]);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.atMs).toBe(NEW_MIDNIGHT + 1000);
    expect(ledger.commits[0]?.localDate).toBe(`D${NEW_MIDNIGHT + 1000}`);
    expect(fee.largestSince.mock.calls).toEqual([[NEW_MIDNIGHT + 1000]]);
    expect(lines).toEqual([CHECKED_1_0]);
    expect(r.ready()).toBe(true);
  });

  it('adds an order created at the new midnight exactly', async () => {
    crossMidnightWhileListing(order({ createdTimeMs: NEW_MIDNIGHT }));
    const r = make();
    await run(r);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.atMs).toBe(NEW_MIDNIGHT);
    expect(ledger.commits[0]?.localDate).toBe(`D${NEW_MIDNIGHT}`);
    expect(lines).toEqual([CHECKED_1_0]);
  });

  it('counts an order as old only by the new midnight: one created 1 ms before it is old, though the check began before it', async () => {
    crossMidnightWhileListing(order({ createdTimeMs: NEW_MIDNIGHT - 1 }));
    const r = make();
    await run(r);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_0]);
    expect(r.ready()).toBe(true);
    // remembered as old: its updates are not read again
    await passGap();
    r.onLacked(feedStep(1));
    await flush();
    expect(orders.getOrder).not.toHaveBeenCalled();
  });

  it('counts an order created in the check-time day but before the new midnight as old when it is read for a missing step too', async () => {
    const o = order({ createdTimeMs: NOW - 1000 });
    localMidnight.mockImplementation((ms: number) => (ms >= NEW_MIDNIGHT ? NEW_MIDNIGHT : MIDNIGHT));
    orders.getOrder.mockImplementation(async () => {
      clock = SETTLED_AT;
      return { kind: 'ok', order: o };
    });
    const r = make();
    await lack(r, feedStep(1));
    expect(localMidnight.mock.calls).toEqual([[NOW], [SETTLED_AT]]);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1]);
    expect(r.ready()).toBe(true);
  });

  it('dates an order with no creation time by the settle-time now, and asks its fee from the new midnight', async () => {
    crossMidnightWhileListing(orderWithoutTime());
    const r = make();
    await run(r);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.atMs).toBe(SETTLED_AT);
    expect(ledger.commits[0]?.localDate).toBe(`D${SETTLED_AT}`);
    expect(fee.largestSince.mock.calls).toEqual([[NEW_MIDNIGHT]]);
    expect(localDate.mock.calls).toEqual([[SETTLED_AT]]);
  });

  it('clamps the creation time to the settle-time now, not the check-time now', async () => {
    // created 5 s after the check began, settled 20 s after it, on the same day
    const o = order({ createdTimeMs: NOW + 5000 });
    orders.getOrders.mockImplementation(async () => {
      clock = NOW + 20_000;
      return page([o]);
    });
    const r = make();
    await run(r);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.atMs).toBe(NOW + 5000);
    expect(ledger.commits[0]?.localDate).toBe(`D${NOW + 5000}`);
    expect(fee.largestSince.mock.calls).toEqual([[NOW + 5000]]);
  });

  it('still clamps a creation time after the settle-time now to it', async () => {
    const o = order({ createdTimeMs: NOW + 30_000 });
    orders.getOrders.mockImplementation(async () => {
      clock = NOW + 20_000;
      return page([o]);
    });
    const r = make();
    await run(r);
    expect(ledger.commits[0]?.atMs).toBe(NOW + 20_000);
    expect(ledger.commits[0]?.localDate).toBe(`D${NOW + 20_000}`);
    expect(fee.largestSince.mock.calls).toEqual([[NOW + 20_000]]);
  });

  it('reads the time again for each order: the second is clamped to its own now', async () => {
    const a = order({ createdTimeMs: NOW + 10_000 });
    const b = order({ orderId: OID2, clientOrderId: 'c2', ticker: TICKER2, createdTimeMs: NOW + 10_000 });
    orders.getOrders.mockResolvedValue(page([a, b]));
    feeOf.mockImplementation(async (ticker) => {
      if (ticker === TICKER) clock = NOW + 20_000; // the first order's fee read takes 20 s
      return fee;
    });
    const r = make();
    await run(r);
    expect(ledger.commits.map((c) => c.atMs)).toEqual([NOW, NOW + 10_000]);
    expect(ledger.commits.map((c) => c.localDate)).toEqual([`D${NOW}`, `D${NOW + 10_000}`]);
    expect(lines).toEqual([CHECKED_2_0]);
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
    ['maxOrderFee answers undefined (a multiplier beyond a safe fee)', () => fee.largestSince.mockImplementation(() => HUGE)],
  ];

  it.each(FIXED)('keeps the order as lacking with its line, tries again and adds it once priced (%s)', async (_n, breakIt) => {
    const o = order();
    orders.serve(o);
    breakIt();
    const r = make();
    await lack(r, feedStep(1));
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(feeOf).toHaveBeenCalledWith(TICKER);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED]);
    expect(r.ready()).toBe(false);
    // priced at last: the next round adds it, with the feed's step kept all along
    feeOf.mockImplementation(async () => fee);
    fee.largestSince.mockImplementation(() => MULT);
    await run(r);
    expect(feeOf).toHaveBeenCalledTimes(2);
    expect(ledger.commits).toHaveLength(1);
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED, ADDED]);
    expect(r.ready()).toBe(true);
  });

  it('has a fee that really is beyond a safe integer for the huge multiplier', () => {
    expect(maxOrderFee(HUGE, 'bid', 4000, 100)).toBeUndefined();
  });

  it('keeps an order listed by a check as lacking, with its line', async () => {
    const o = order();
    orders.getOrders.mockResolvedValue(page([o]));
    orders.serve(o);
    feeOf.mockImplementation(async () => undefined);
    const r = make();
    await run(r);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([UNPRICED, CHECKED_0_1]); // the check settles the order before it says it is done
    expect(r.ready()).toBe(false);
  });

  it('keeps the feed steps that come meanwhile, and writes all of them once the order is added', async () => {
    const o = order();
    orders.serve(o);
    feeOf.mockImplementation(async () => undefined);
    const r = make();
    await lack(r, feedStep(1));
    r.onLacked(feedStep(2));
    await flush();
    expect(recorded).toEqual([]);
    feeOf.mockImplementation(async () => fee);
    await run(r);
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }, { ...feedStep(2), orderKey: UUID1 }]]);
  });
});

describe('an order that can not be recorded', () => {
  it.each([
    ['a yes price of 0', { yesPrice: 0 }],
    ['a yes price of 10000', { yesPrice: 10_000 }],
    ['a count of 0 (no initial, filled or remaining count)', { initialCount: 0, fillCount: 0, remainingCount: 0 }],
  ] as Array<[string, Partial<KalshiOrder>]>)('keeps an order with %s as lacking, with its line, and never reads a fee for it', async (_n, over) => {
    const o = order(over);
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, UNRECORDABLE]);
    expect(r.ready()).toBe(false);
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNRECORDABLE]); // limited
    expect(orders.getOrder).toHaveBeenCalledTimes(2); // but tried again
    expect(r.ready()).toBe(false);
  });

  it('keeps an order whose commit is rejected with exactly BAD_ORDER as lacking, with the unrecordable line', async () => {
    const o = order();
    orders.serve(o);
    ledger.commitOrder.mockImplementation(async (input) => {
      ledger.commits.push(input);
      throw new Error(BAD_ORDER);
    });
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, UNRECORDABLE]);
    expect(r.ready()).toBe(false);
  });

  it.each([
    ['another error', () => new Error('commit failed')],
    ['an error with BAD_ORDER and more', () => new Error(`${BAD_ORDER}.`)],
    ['a thrown string equal to BAD_ORDER', () => BAD_ORDER],
    ['a thrown object with BAD_ORDER as its message', () => ({ message: BAD_ORDER })],
  ] as Array<[string, () => unknown]>)('answers %s with the not-added line, and keeps the order for another try', async (_n, make_) => {
    const o = order();
    orders.serve(o);
    ledger.commitOrder.mockImplementation(async (input) => {
      ledger.commits.push(input);
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw make_();
    });
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, NOT_ADDED]);
    expect(r.ready()).toBe(false);
    // the next round tries again and adds it
    ledger.commitOrder.mockImplementation(async (input) => {
      events.push('commit');
      ledger.commits.push(input);
      return 'committed';
    });
    await run(r);
    expect(ledger.commits).toHaveLength(2);
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
    expect(lines).toEqual([CHECKED_0_1, NOT_ADDED, ADDED]);
    expect(r.ready()).toBe(true);
  });

  it('fails the check, not the not-added line, when the commit of a listed order is rejected', async () => {
    const o = order();
    orders.getOrders.mockResolvedValue(page([o]));
    ledger.commitOrder.mockImplementation(async (input) => {
      ledger.commits.push(input);
      throw new Error('commit failed');
    });
    const r = make();
    await run(r);
    expect(lines).toEqual([CHECK_FAILED]);
    expect(r.ready()).toBe(false);
    // the next round: the commit answers, and the check counts the order
    ledger.commitOrder.mockImplementation(async (input) => {
      events.push('commit');
      ledger.commits.push(input);
      return 'committed';
    });
    await run(r);
    expect(lines).toEqual([CHECK_FAILED, CHECKED_1_0]);
    expect(r.ready()).toBe(true);
  });

  it('fails the check, and still settles the others, when a listed order throws', async () => {
    const bad = order({ orderId: OID, clientOrderId: UUID1 });
    const good = order({ orderId: OID2, clientOrderId: 'c2' });
    orders.getOrders.mockResolvedValue(page([bad, good]));
    ledger.commitOrder.mockImplementation(async (input) => {
      ledger.commits.push(input);
      if (input.orderKey === UUID1) throw new Error('commit failed');
      return 'committed';
    });
    const r = make();
    await run(r);
    expect(ledger.commits.map((c) => c.orderKey)).toEqual([UUID1, `kalshi:${OID2}`]);
    expect(recorded).toEqual([[readStep(`kalshi:${OID2}`, good)]]);
    expect(lines).toEqual([CHECK_FAILED]);
    expect(r.ready()).toBe(false);
  });
});

describe('onLacked', () => {
  it('is ignored after stop()', async () => {
    const r = make();
    r.stop();
    r.onLacked(feedStep(1));
    await flush();
    expect(ledger.isReady).not.toHaveBeenCalled();
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(r.ready()).toBe(false);
  });

  it.each([
    ['no order ID', { orderKey: 'feed-key', kind: 'executed', atMs: NOW } as OrderStepInput],
    ['an empty order ID', { orderKey: 'feed-key', kind: 'executed', atMs: NOW, orderId: '' } as OrderStepInput],
    ['a non-string order ID', { orderKey: 'feed-key', kind: 'executed', atMs: NOW, orderId: 5 as unknown as string } as OrderStepInput],
  ])('is ignored for a step with %s', async (_n, step) => {
    const r = make();
    r.onLacked(step);
    await flush();
    expect(ledger.isReady).not.toHaveBeenCalled();
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await run(r);
    expect(r.ready()).toBe(true);
    expect(orders.getOrder).not.toHaveBeenCalled();
  });

  it('starts a round at once and reads the order by its Kalshi order ID', async () => {
    const r = make();
    r.onLacked(feedStep(1));
    await flush();
    expect(ledger.isReady).toHaveBeenCalled();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledWith(OID);
  });

  describe('the gap between asked-for rounds', () => {
    function serveHeld(...ids: Array<[string, string]>): KalshiOrder[] {
      return ids.map(([id, key], i) => {
        const o = order({ orderId: id, clientOrderId: `c${i}` });
        orders.serve(o);
        ledger.keys.set(id, key);
        return o;
      });
    }

    it('has the documented size', () => {
      expect(MIN_ROUND_GAP_MS).toBe(2000);
    });

    it('gives one more round, after the gap, for two orders that came within it, settling both', async () => {
      const [a, b, c] = serveHeld([OID, 'k1'], [OID2, 'k2'], [OID3, 'k3']) as [KalshiOrder, KalshiOrder, KalshiOrder];
      const r = make();
      r.onLacked(feedStep(1, OID));
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(orders.getOrder.mock.calls).toEqual([[OID]]);
      expect(vi.getTimerCount()).toBe(0);
      // 500 ms after the round started: two orders come, and wait for the rest of the gap
      clock += 500;
      await vi.advanceTimersByTimeAsync(500);
      r.onLacked(feedStep(2, OID2));
      r.onLacked(feedStep(3, OID3));
      await flush();
      expect(orders.getOrder.mock.calls).toEqual([[OID]]);
      expect(r.ready()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      clock += 1499;
      await vi.advanceTimersByTimeAsync(1499);
      expect(orders.getOrder.mock.calls).toEqual([[OID]]);
      expect(r.ready()).toBe(false);
      // the gap has passed: one round for both
      clock += 1;
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1); // the check was done in the first round
      expect(orders.getOrder.mock.calls).toEqual([[OID], [OID2], [OID3]]);
      expect(recorded).toEqual([
        [readStep('k1', a)],
        [{ ...feedStep(1, OID), orderKey: 'k1' }],
        [{ ...readStep('k2', b), atMs: NOW + 2000 }], // read steps are stamped with the clock of the second round
        [{ ...feedStep(2, OID2), orderKey: 'k2' }],
        [{ ...readStep('k3', c), atMs: NOW + 2000 }],
        [{ ...feedStep(3, OID3), orderKey: 'k3' }],
      ]);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('runs a round at once for an order that comes exactly one gap after the last round started', async () => {
      serveHeld([OID, 'k1'], [OID2, 'k2']);
      const r = make();
      r.onLacked(feedStep(1, OID));
      await flush();
      await passGap(MIN_ROUND_GAP_MS);
      r.onLacked(feedStep(2, OID2));
      await flush();
      expect(orders.getOrder.mock.calls).toEqual([[OID], [OID2]]);
      expect(vi.getTimerCount()).toBe(0);
      expect(r.ready()).toBe(true);
    });

    it('waits for the last millisecond of the gap when the order comes 1 ms short of it', async () => {
      serveHeld([OID, 'k1'], [OID2, 'k2']);
      const r = make();
      r.onLacked(feedStep(1, OID));
      await flush();
      await passGap(MIN_ROUND_GAP_MS - 1);
      r.onLacked(feedStep(2, OID2));
      await flush();
      expect(orders.getOrder.mock.calls).toEqual([[OID]]);
      expect(vi.getTimerCount()).toBe(1);
      clock += 1;
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(orders.getOrder.mock.calls).toEqual([[OID], [OID2]]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('runs a round at once when the clock went back since the last round started', async () => {
      serveHeld([OID, 'k1'], [OID2, 'k2']);
      const r = make();
      r.onLacked(feedStep(1, OID));
      await flush();
      clock -= 1;
      r.onLacked(feedStep(2, OID2));
      await flush();
      expect(orders.getOrder.mock.calls).toEqual([[OID], [OID2]]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('makes a recheck wait for the rest of the gap too, and runs it once the gap has passed', async () => {
      const r = make();
      await run(r);
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      r.recheck();
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1); // 0 ms after the last start: waits
      expect(vi.getTimerCount()).toBe(1);
      clock += MIN_ROUND_GAP_MS - 1;
      await vi.advanceTimersByTimeAsync(MIN_ROUND_GAP_MS - 1);
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      clock += 1;
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
    });
  });

  it('keeps the newest MAX_KEPT_STEPS steps of an order, and writes them after the read, re-keyed', async () => {
    expect(MAX_KEPT_STEPS).toBe(20);
    const o = order();
    orders.serve(o);
    ledger.keys.set(OID, 'found-key');
    const r = make();
    const many = Array.from({ length: 21 }, (_v, i) => feedStep(i + 1));
    await lack(r, ...many);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toEqual([readStep('found-key')]);
    expect(recorded[1]).toHaveLength(20);
    expect(recorded[1]).toEqual(many.slice(1).map((s) => ({ ...s, orderKey: 'found-key' })));
  });

  it('keeps exactly MAX_KEPT_STEPS steps whole', async () => {
    const o = order();
    orders.serve(o);
    ledger.keys.set(OID, 'found-key');
    const r = make();
    const many = Array.from({ length: 20 }, (_v, i) => feedStep(i + 1));
    await lack(r, ...many);
    expect(recorded[1]).toEqual(many.map((s) => ({ ...s, orderKey: 'found-key' })));
  });

  it('keeps each order its own steps and re-keys them to its own key', async () => {
    const a = order();
    const b = order({ orderId: OID2, clientOrderId: 'c2' });
    orders.serve(a);
    orders.serve(b);
    ledger.keys.set(OID, 'key-a');
    const r = make();
    await lack(r, feedStep(1, OID), feedStep(2, OID2), feedStep(3, OID));
    expect(ledger.commits.map((c) => c.orderKey)).toEqual([`kalshi:${OID2}`]);
    expect(recorded).toEqual([
      [readStep('key-a', a)],
      [{ ...feedStep(1, OID), orderKey: 'key-a' }, { ...feedStep(3, OID), orderKey: 'key-a' }],
      [readStep(`kalshi:${OID2}`, b)],
      [{ ...feedStep(2, OID2), orderKey: `kalshi:${OID2}` }],
    ]);
  });

  it('writes no steps of the feed when none was kept (a listed order the store holds)', async () => {
    orders.getOrders.mockResolvedValue(page([order()]));
    ledger.keys.set(OID, 'found-key');
    const r = make();
    await run(r);
    expect(recorded).toEqual([[readStep('found-key')]]);
  });

  it.each([
    ['not found', { kind: 'not-found' } as OrderRead],
    ['failed', { kind: 'failed', code: 'unreadable' } as OrderRead],
  ])('keeps an order whose read is %s, with the unread line, and settles it once the read answers', async (_n, answer) => {
    const o = order();
    orders.reads.set(OID, answer);
    const r = make();
    await lack(r, feedStep(1));
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    expect(r.ready()).toBe(false);
    orders.serve(o);
    await run(r);
    expect(orders.getOrder).toHaveBeenCalledTimes(2);
    expect(ledger.commits).toHaveLength(1);
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
    expect(lines).toEqual([CHECKED_0_1, UNREAD, ADDED]);
    expect(r.ready()).toBe(true);
  });

  it('keeps an order whose read throws, with the not-added line', async () => {
    orders.getOrder.mockImplementation(async () => Promise.reject(new Error('read failed')));
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, NOT_ADDED]);
    expect(r.ready()).toBe(false);
  });

  it('says the added line only when the order is added, not when it is held', async () => {
    const o = order();
    orders.serve(o);
    ledger.keys.set(OID, 'found-key');
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1]);
  });

  it('forgets an old order only after its read, and keeps it in the set while it is old', async () => {
    const o = order({ createdTimeMs: MIDNIGHT - 1 });
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(r.ready()).toBe(true);
    await passGap();
    r.onLacked(feedStep(2, OID));
    r.onLacked(feedStep(3, OID2)); // another order is not ignored
    await flush();
    expect(orders.getOrder.mock.calls).toEqual([[OID], [OID2]]);
  });

  describe('the old orders remembered', () => {
    function listOld(n: number): KalshiOrder[] {
      return Array.from({ length: n }, (_v, i) => order({ orderId: `OLD-${i}`, clientOrderId: `c-${i}`, createdTimeMs: MIDNIGHT - 1 }));
    }

    it('has the documented size', () => {
      expect(MAX_OLD_IDS).toBe(10_000);
    });

    it('remembers MAX_OLD_IDS old orders', async () => {
      orders.getOrders.mockResolvedValue(page(listOld(MAX_OLD_IDS)));
      const r = make();
      await run(r);
      expect(lines).toEqual([CHECKED_0_0]);
      expect(ledger.commitOrder).not.toHaveBeenCalled();
      expect(r.ready()).toBe(true);
      r.onLacked(feedStep(1, 'OLD-0'));
      r.onLacked(feedStep(2, `OLD-${MAX_OLD_IDS - 1}`));
      await flush();
      expect(orders.getOrder).not.toHaveBeenCalled();
      expect(r.ready()).toBe(true);
    });

    it('starts the set over when it is full: only the last order after it is remembered', async () => {
      orders.getOrders.mockResolvedValue(page(listOld(MAX_OLD_IDS + 1)));
      const r = make();
      await run(r);
      expect(lines).toEqual([CHECKED_0_0]);
      expect(r.ready()).toBe(true);
      r.onLacked(feedStep(1, `OLD-${MAX_OLD_IDS}`));
      await flush();
      expect(orders.getOrder).not.toHaveBeenCalled(); // remembered
      await passGap();
      r.onLacked(feedStep(2, 'OLD-0'));
      await flush();
      expect(orders.getOrder).toHaveBeenCalledWith('OLD-0'); // forgotten
      await passGap();
      r.onLacked(feedStep(3, `OLD-${MAX_OLD_IDS - 1}`));
      await flush();
      expect(orders.getOrder).toHaveBeenCalledWith(`OLD-${MAX_OLD_IDS - 1}`); // forgotten
    });
  });
});

/** The private feed's update of an order. */
function feedUpdate(over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate {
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

describe('an order changed on Kalshi while it is added, or found old (KaDesk\'s decision 28)', () => {
  it('compares an order right after its commit with the largest count a feed update said meanwhile: an amended step at the larger count follows', async () => {
    orders.serve(order()); // the read says 100
    const r = make();
    const gate = deferred();
    ledger.commitOrder.mockImplementationOnce(async (input) => {
      events.push('commit');
      ledger.commits.push(input);
      await gate.promise;
      ledger.held.set(input.orderKey, committed({ orderKey: input.orderKey, orderId: OID, source: 'kalshi', maxCost: input.maxCost, maxFee: input.maxFee }));
      return 'committed';
    });
    await queue(r, feedStep(1));
    ledger.ready = true;
    const done = r.runNow();
    await flush();
    expect(ledger.commits).toHaveLength(1); // the commit is waiting
    r.onUpdate(feedUpdate({ remainingCount: 150, initialCount: 150 })); // the order is not in the store yet: noted, compared once added
    await flush();
    expect(ledger.getOrder).toHaveBeenCalledTimes(1); // only the add's own look for the order: nothing is compared before the commit
    expect(recorded).toEqual([]);
    gate.resolve();
    await done;
    await flush();
    expect(ledger.commits[0]?.count).toBe(100); // added at the read's count
    const maxFee = maxOrderFee(MULT, 'bid', 4000, 150);
    expect(maxFee).toBeGreaterThan(0);
    expect(recorded).toEqual([
      [readStep(UUID1)],
      [{ orderKey: UUID1, kind: 'amended', atMs: NOW, yesPrice: 4000, count: 150, maxCost: maxOrderCost('bid', 4000, 150), maxFee, localDate: `D${NOW}` }],
      [{ ...feedStep(1), orderKey: UUID1 }],
    ]);
    expect(recorded[1]![0]!.maxCost).toBe(600_000);
    expect(r.ready()).toBe(true);
  });

  it('forgets an order found old: a later update of it is not compared (no call to the store)', async () => {
    const o = order({ createdTimeMs: MIDNIGHT - 1 });
    orders.getOrders.mockResolvedValue(page([o]));
    const r = make();
    r.onUpdate(feedUpdate({ yesPrice: 5000 })); // seen before the check finds it old; the store has nothing, so nothing is written
    await flush();
    await run(r);
    expect(lines).toEqual([CHECKED_0_0]);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(true);
    ledger.orderKeyFor.mockClear();
    ledger.getOrder.mockClear();
    orders.getOrder.mockClear();
    feeOf.mockClear();
    r.onUpdate(feedUpdate({ yesPrice: 6000, remainingCount: 200, initialCount: 200 }));
    await flush();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(r.ready()).toBe(true);
  });
});

describe('ready()', () => {
  it('is false until the check has succeeded, then true', async () => {
    const r = make();
    expect(r.ready()).toBe(false);
    await run(r);
    expect(r.ready()).toBe(true);
  });

  it('stays false while the check fails', async () => {
    orders.getOrders.mockImplementation(async () => ({ kind: 'failed', code: 'unreadable' }) as OrdersRead);
    const r = make();
    await run(r);
    expect(r.ready()).toBe(false);
  });

  it('is false while any order lacks', async () => {
    orders.reads.set(OID, { kind: 'not-found' });
    const r = make();
    await lack(r, feedStep(1));
    expect(r.ready()).toBe(false);
    orders.serve(order({ createdTimeMs: MIDNIGHT - 1 }));
    await run(r);
    expect(r.ready()).toBe(true);
  });

  it('is false while the tracker has a step to write', async () => {
    const r = make();
    await run(r);
    pendingSteps = () => 1;
    expect(r.ready()).toBe(false);
    pendingSteps = () => 0;
    expect(r.ready()).toBe(true);
  });

  it('is false while the private feed is not live', async () => {
    const r = make();
    await run(r);
    feedLive = () => false;
    expect(r.ready()).toBe(false);
    feedLive = () => true;
    expect(r.ready()).toBe(true);
  });

  it('is false, and does not throw, when the tracker or the feed throws', async () => {
    const r = make();
    await run(r);
    pendingSteps = () => {
      throw new Error('pending');
    };
    expect(r.ready()).toBe(false);
    pendingSteps = () => 0;
    feedLive = () => {
      throw new Error('live');
    };
    expect(r.ready()).toBe(false);
  });
});

describe('the lines', () => {
  /** Orders that lack in one round for each of the five lines. */
  async function fiveLines(r: OrderReconciler): Promise<void> {
    const unpriced = order({ orderId: 'A', clientOrderId: 'ca', ticker: 'T-A' });
    const unrecordable = order({ orderId: 'B', clientOrderId: 'cb', yesPrice: 0 });
    const unread = order({ orderId: 'C', clientOrderId: 'cc' });
    const notAdded = order({ orderId: 'D', clientOrderId: 'cd' });
    const added = order({ orderId: 'E', clientOrderId: 'ce' });
    orders.serve(unpriced);
    orders.serve(unrecordable);
    orders.reads.set('C', { kind: 'not-found' });
    orders.reads.set('D', { kind: 'failed', code: 'unreadable' });
    orders.getOrder.mockImplementation(async (id) => {
      if (id === 'D') throw new Error('read failed');
      return orders.reads.get(id) ?? { kind: 'not-found' };
    });
    orders.serve(added);
    feeOf.mockImplementation(async (t) => (t === 'T-A' ? undefined : fee));
    await queue(
      r,
      feedStep(1, 'A'),
      feedStep(2, 'B'),
      feedStep(3, 'C'),
      feedStep(4, 'D'),
      feedStep(5, 'E'),
    );
    await run(r);
  }

  it('says each of the lines once, each on its own', async () => {
    const r = make();
    await fiveLines(r);
    expect(lines).toEqual([CHECKED_0_5, UNPRICED, UNRECORDABLE, UNREAD, NOT_ADDED, ADDED]);
    expect(r.ready()).toBe(false);
  });

  it('says none of them again within 10 minutes, and each again after', async () => {
    const r = make();
    await fiveLines(r);
    const first = lines.length;
    clock += 1;
    await run(r);
    clock += TEN_MIN - 2;
    await run(r);
    expect(lines).toHaveLength(first);
    clock += 1; // 10 minutes since the lines
    await run(r);
    expect(lines.slice(first)).toEqual([UNPRICED, UNRECORDABLE, UNREAD, NOT_ADDED]); // E was added and is gone
  });

  it('says the added line again after 10 minutes, and not before', async () => {
    const r = make();
    orders.serve(order());
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
    const b = order({ orderId: OID2, clientOrderId: 'c2' });
    orders.serve(b);
    clock += TEN_MIN - 1;
    await lack(r, feedStep(2, OID2));
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
    const c = order({ orderId: OID3, clientOrderId: 'c3' });
    orders.serve(c);
    clock += 1;
    await lack(r, feedStep(3, OID3));
    expect(lines).toEqual([CHECKED_0_1, ADDED, ADDED]);
  });

  it('says the unpriced line once every 10 minutes, to the millisecond', async () => {
    orders.serve(order());
    feeOf.mockImplementation(async () => undefined);
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, UNPRICED]);
    clock += TEN_MIN - 1;
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED]);
    clock += 1;
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED, UNPRICED]);
    clock += TEN_MIN - 1;
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED, UNPRICED]);
  });

  it('says a line again when the clock has gone back, and limits from there', async () => {
    orders.serve(order());
    feeOf.mockImplementation(async () => undefined);
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, UNPRICED]);
    clock -= 1000;
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED, UNPRICED]);
    clock += 1000; // 1 s after the line said last
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED, UNPRICED]);
  });

  it('does not let the check line hold back the others, nor the others the check line', async () => {
    orders.getOrders.mockImplementation(async () => ({ kind: 'failed', code: 'unreadable' }) as OrdersRead);
    const r = make();
    await queue(r, feedStep(1));
    await run(r);
    expect(lines).toEqual([CHECK_FAILED]);
    await run(r);
    expect(lines).toEqual([CHECK_FAILED]);
    clock += TEN_MIN - 1;
    await run(r);
    expect(lines).toEqual([CHECK_FAILED]);
    clock += 1;
    await run(r);
    expect(lines).toEqual([CHECK_FAILED, CHECK_FAILED]);
  });

  it('survives a log that throws', async () => {
    orders.serve(order());
    feeOf.mockImplementation(async () => undefined);
    const r = make({
      log: () => {
        throw new Error('log failed');
      },
    });
    await lack(r, feedStep(1));
    expect(r.ready()).toBe(false);
    expect(feeOf).toHaveBeenCalledTimes(1);
  });
});

describe('the fee cache', () => {
  it('reads the fee of a market once in a round for two orders on it, and again in a new round', async () => {
    const a = order();
    const b = order({ orderId: OID2, clientOrderId: 'c2', createdTimeMs: NOW - 2000 });
    const c = order({ orderId: OID3, clientOrderId: 'c3', ticker: TICKER2 });
    orders.serve(a);
    orders.serve(b);
    orders.serve(c);
    const r = make();
    await lack(r, feedStep(1, OID), feedStep(2, OID2), feedStep(3, OID3));
    expect(ledger.commits).toHaveLength(3);
    expect(feeOf.mock.calls).toEqual([[TICKER], [TICKER2]]);
    // each order asks the fee for its own time
    expect(fee.largestSince.mock.calls).toEqual([[NOW - 1000], [NOW - 2000], [NOW - 1000]]);
    const d = order({ orderId: 'ORD-4', clientOrderId: 'c4' });
    orders.serve(d);
    await lack(r, feedStep(4, 'ORD-4'));
    expect(ledger.commits).toHaveLength(4);
    expect(feeOf.mock.calls).toEqual([[TICKER], [TICKER2], [TICKER]]);
  });

  it('reads a failed fee once in a round too, and again in the next', async () => {
    const a = order();
    const b = order({ orderId: OID2, clientOrderId: 'c2' });
    orders.serve(a);
    orders.serve(b);
    feeOf.mockImplementation(async () => Promise.reject(new Error('read failed')));
    const r = make();
    await lack(r, feedStep(1, OID), feedStep(2, OID2));
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(lines).toEqual([checkedLine(0, 2), UNPRICED]);
    await run(r);
    expect(feeOf).toHaveBeenCalledTimes(2);
  });

  it('reads the fee once for two listed orders on one market', async () => {
    const a = order();
    const b = order({ orderId: OID2, clientOrderId: 'c2' });
    orders.getOrders.mockResolvedValue(page([a, b]));
    const r = make();
    await run(r);
    expect(feeOf).toHaveBeenCalledTimes(1);
    expect(ledger.commits).toHaveLength(2);
    expect(lines).toEqual([CHECKED_2_0]);
  });
});

describe('stopping, shared limits and the injected clock', () => {
  /** Orders that lack in one round for each of the five lines (as in 'the lines'). */
  async function fiveLines(r: OrderReconciler): Promise<void> {
    orders.serve(order({ orderId: 'A', clientOrderId: 'ca', ticker: 'T-A' }));
    orders.serve(order({ orderId: 'B', clientOrderId: 'cb', yesPrice: 0 }));
    orders.reads.set('C', { kind: 'not-found' });
    orders.getOrder.mockImplementation(async (id) => {
      if (id === 'D') throw new Error('read failed');
      return orders.reads.get(id) ?? { kind: 'not-found' };
    });
    orders.serve(order({ orderId: 'E', clientOrderId: 'ce' }));
    feeOf.mockImplementation(async (t) => (t === 'T-A' ? undefined : fee));
    await queue(r, feedStep(1, 'A'), feedStep(2, 'B'), feedStep(3, 'C'), feedStep(4, 'D'), feedStep(5, 'E'));
    await run(r);
  }

  it('says no not-added line for a read that throws after stop()', async () => {
    let reject!: (e: unknown) => void;
    const pendingRead = new Promise<OrderRead>((_res, rej) => (reject = rej));
    orders.getOrder.mockImplementation(() => pendingRead);
    const r = make();
    await queue(r, feedStep(1));
    const running = run(r);
    await flush();
    expect(orders.getOrder).toHaveBeenCalledWith(OID);
    r.stop();
    reject(new Error('read failed'));
    await running;
    await flush();
    expect(lines).toEqual([CHECKED_0_1]);
  });

  it('reads no further order of the orders known to lack once stopped between two orders', async () => {
    orders.serve(order());
    orders.serve(order({ orderId: OID2, clientOrderId: 'c2' }));
    const r = make();
    ledger.commitOrder.mockImplementation(async (input) => {
      ledger.commits.push(input);
      r.stop(); // the first order is added, then the reconciler is stopped
      return 'committed';
    });
    await lack(r, feedStep(1, OID), feedStep(2, OID2));
    expect(ledger.commits).toHaveLength(1);
    expect(orders.getOrder.mock.calls).toEqual([[OID]]);
  });

  it('writes no empty list of steps for an order the store lacked from a check, when it is added later', async () => {
    const o = order();
    orders.getOrders.mockResolvedValue(page([o]));
    orders.serve(o);
    feeOf.mockImplementation(async () => undefined);
    const r = make();
    await run(r);
    expect(lines).toEqual([UNPRICED, CHECKED_0_1]);
    expect(recorded).toEqual([]);
    feeOf.mockImplementation(async () => fee);
    await run(r);
    expect(ledger.commits).toHaveLength(1);
    expect(recorded).toEqual([[readStep(UUID1)]]); // no empty list after it
    expect(r.ready()).toBe(true);
  });

  it('keeps no step handed to onLacked after stop(): a stopped reconciler that was ready stays so', async () => {
    const r = make();
    await run(r);
    expect(r.ready()).toBe(true);
    r.stop();
    r.onLacked(feedStep(1));
    await flush();
    expect(r.ready()).toBe(true);
  });

  it('limits each line on its own after the check-failed line (none shares its limit with it)', async () => {
    orders.getOrders.mockImplementation(async () => ({ kind: 'failed', code: 'unreadable' }) as OrdersRead);
    const r = make();
    await fiveLines(r);
    expect(lines).toEqual([CHECK_FAILED]);
    orders.getOrders.mockImplementation(async () => page([]));
    await run(r);
    expect(lines).toEqual([CHECK_FAILED, CHECKED_0_5, UNPRICED, UNRECORDABLE, UNREAD, NOT_ADDED, ADDED]);
  });

  it('says the check-failed line within 10 minutes of the added line, and the added line within 10 minutes of the check-failed one', async () => {
    orders.serve(order());
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
    orders.getOrders.mockImplementation(async () => ({ kind: 'failed', code: 'unreadable' }) as OrdersRead);
    clock += 1000;
    r.recheck();
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, ADDED, CHECK_FAILED]);
  });

  it('says the check-failed line within 10 minutes of the unpriced line', async () => {
    orders.serve(order());
    feeOf.mockImplementation(async () => undefined);
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, UNPRICED]);
    orders.getOrders.mockImplementation(async () => ({ kind: 'failed', code: 'unreadable' }) as OrdersRead);
    clock += 1000;
    r.recheck();
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNPRICED, CHECK_FAILED]);
  });

  it('says the check-failed line within 10 minutes of the unread line', async () => {
    orders.reads.set(OID, { kind: 'not-found' });
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    orders.getOrders.mockImplementation(async () => ({ kind: 'failed', code: 'unreadable' }) as OrdersRead);
    clock += 1000;
    r.recheck();
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNREAD, CHECK_FAILED]);
  });

  it('says the check-failed line within 10 minutes of the unrecordable line', async () => {
    orders.serve(order({ yesPrice: 0 }));
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, UNRECORDABLE]);
    orders.getOrders.mockImplementation(async () => ({ kind: 'failed', code: 'unreadable' }) as OrdersRead);
    clock += 1000;
    r.recheck();
    await run(r);
    expect(lines).toEqual([CHECKED_0_1, UNRECORDABLE, CHECK_FAILED]);
  });

  describe('the steps of a read are stamped with the injected clock, not the real one', () => {
    const LATER = NOW + 50_000;

    it('for a held order', async () => {
      orders.serve(order());
      ledger.keys.set(OID, 'found-key');
      clock = LATER; // the fake timers' Date.now() stays at NOW
      expect(Date.now()).toBe(NOW);
      const r = make();
      await lack(r, feedStep(1));
      expect(recorded[0]).toEqual([{ ...readStep('found-key'), atMs: LATER }]);
    });

    it('for an added order', async () => {
      orders.serve(order());
      clock = LATER;
      expect(Date.now()).toBe(NOW);
      const r = make();
      await lack(r, feedStep(1));
      expect(ledger.commits).toHaveLength(1);
      expect(recorded[0]).toEqual([{ ...readStep(UUID1), atMs: LATER }]);
    });
  });

  it('holds an order whose commit answers repeat under the key it was kept apart under, not its client order ID', async () => {
    orders.serve(order());
    ledger.held.set(UUID1, committed({ orderKey: UUID1, orderId: 'OTHER-ORDER' }));
    ledger.commitOrder.mockImplementation(async (input) => {
      ledger.commits.push(input);
      return 'repeat';
    });
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]?.orderKey).toBe(`kalshi:${OID}`);
    expect(recorded).toEqual([[readStep(`kalshi:${OID}`)], [{ ...feedStep(1), orderKey: `kalshi:${OID}` }]]);
  });
});

const AMEND_UNPRICED = 'ledger: an order changed on Kalshi could not be priced (its fee is unknown); no new order goes until it is';
const AMEND_UNRECORDABLE = "ledger: an order changed on Kalshi could not be recorded (improvedbroccoli can't take its price or count); no new order goes until it is";
const AMEND_FAILED = 'ledger: an order update could not be compared with the store yet; trying again';

describe('an order changed on Kalshi: settling a repeat, the round, the lines and stopping (KaDesk\'s decision 28)', () => {
  /** The store holds a bid at $0.40 for 100 under `key`, found by its Kalshi order ID. */
  function stored(key: string, orderId: string): void {
    ledger.keys.set(orderId, key);
    ledger.held.set(key, committed({ orderKey: key, orderId }));
  }

  /** A reconciler whose check has succeeded (nothing listed), with the records, lines and calls of that cleared. */
  async function checkedReconciler(): Promise<OrderReconciler> {
    const r = make();
    await run(r);
    expect(r.ready()).toBe(true);
    lines = [];
    recorded = [];
    events = [];
    ledger.getOrder.mockClear();
    ledger.orderKeyFor.mockClear();
    orders.getOrders.mockClear();
    orders.getOrder.mockClear();
    feeOf.mockClear();
    return r;
  }

  async function feed(r: OrderReconciler, u: PrivateOrderUpdate): Promise<void> {
    r.onUpdate(u);
    await flush();
  }

  const update2 = (over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate =>
    feedUpdate({ orderId: OID2, clientOrderId: 'client-2', yesPrice: 4500, ...over });

  /** Two held orders, each with a change that waits to be priced (the fee is unknown), the fee known again now. */
  async function grownTwo(): Promise<OrderReconciler> {
    stored('found-key', OID);
    stored('found-key-2', OID2);
    const r = await checkedReconciler();
    feeOf.mockImplementation(async () => undefined);
    await feed(r, feedUpdate({ yesPrice: 4500 }));
    await feed(r, update2());
    expect(lines).toEqual([AMEND_UNPRICED]);
    expect(r.ready()).toBe(false);
    feeOf.mockImplementation(async () => fee);
    lines = [];
    feeOf.mockClear();
    ledger.getOrder.mockClear();
    ledger.orderKeyFor.mockClear();
    return r;
  }

  const amendedSteps = (): OrderStepInput[] => recorded.flat().filter((s) => s.kind === 'amended');

  /**
   * An update of OID is being compared (its fee read waits on `gate`) and a check round, in which the store no longer holds the order
   * and Kalshi lists it as created before local midnight, forgets all that was seen of it. Resolving `gate` with no fee then keeps a change
   * for an order nothing is known of. `between` runs after the comparison has started, before the round.
   */
  async function forgottenWhileCompared(gate: ReturnType<typeof deferred<MarketFee | undefined>>, between: (r: OrderReconciler) => Promise<void>): Promise<OrderReconciler> {
    stored('found-key', OID);
    const r = await checkedReconciler();
    feeOf.mockImplementationOnce(() => gate.promise);
    await feed(r, feedUpdate({ yesPrice: 4500 }));
    expect(feeOf).toHaveBeenCalledTimes(1);
    await between(r);
    ledger.keys.clear();
    ledger.held.clear();
    orders.getOrders.mockResolvedValue(page([order({ createdTimeMs: MIDNIGHT - 1 })]));
    clock += MIN_ROUND_GAP_MS;
    r.recheck();
    await flush();
    expect(lines).toEqual([CHECKED_0_0]);
    expect(r.ready()).toBe(false); // the comparison is still waiting
    lines = [];
    return r;
  }

  describe('a repeat', () => {
    it('is compared with the order the store holds under the key it was added under (not under its client order ID)', async () => {
      const o = order({ clientOrderId: 'client-1', yesPrice: 4500 });
      orders.getOrders.mockResolvedValue(page([o]));
      ledger.commitOrder.mockImplementationOnce(async (input) => {
        ledger.commits.push(input);
        ledger.held.set(input.orderKey, committed({ orderKey: input.orderKey, orderId: OID }));
        return 'repeat';
      });
      const r = make();
      await run(r);
      expect(ledger.commits[0]?.orderKey).toBe(`kalshi:${OID}`);
      const maxFee = maxOrderFee(MULT, 'bid', 4500, 100);
      expect(amendedSteps()).toEqual([
        { orderKey: `kalshi:${OID}`, kind: 'amended', atMs: NOW, yesPrice: 4500, count: 100, maxCost: maxOrderCost('bid', 4500, 100), maxFee, localDate: `D${NOW}` },
      ]);
      expect(r.ready()).toBe(true);
    });

    it('is not compared when the store does not hold the order (no second read of it)', async () => {
      orders.getOrders.mockResolvedValue(page([order({ yesPrice: 4500 })]));
      let reads = 0;
      ledger.getOrder.mockImplementation(async (key: string) => (++reads <= 2 ? undefined : committed({ orderKey: key, orderId: OID })));
      ledger.commitOrder.mockResolvedValueOnce('repeat');
      const r = make();
      await run(r);
      expect(ledger.getOrder).toHaveBeenCalledTimes(2); // the look for the order, then the read after the repeat
      expect(amendedSteps()).toEqual([]);
      expect(r.ready()).toBe(true);
    });
  });

  describe('a round', () => {
    it('re-prices the changes waiting after it adds the orders known to lack', async () => {
      const r = await grownTwo();
      orders.serve(order({ orderId: OID3, clientOrderId: 'client-3' }));
      clock += MIN_ROUND_GAP_MS;
      r.onLacked(feedStep(1, OID3));
      await flush();
      expect(ledger.commits).toHaveLength(1);
      const kinds = recorded.flat().map((s) => s.kind);
      expect(kinds.filter((k) => k === 'amended')).toHaveLength(2);
      expect(kinds.slice(0, 2)).not.toContain('amended'); // the added order's read step, then the feed's step kept for it
      expect(kinds.slice(2)).toEqual(['amended', 'amended']);
      expect(r.ready()).toBe(true);
    });

    it('drops the change of an order the store does not hold and goes on to the next', async () => {
      const r = await grownTwo();
      ledger.keys.delete(OID);
      ledger.held.delete('found-key');
      await run(r);
      expect(amendedSteps().map((s) => s.orderKey)).toEqual(['found-key-2']);
      expect(r.ready()).toBe(true);
    });

    it('drops the change of an order nothing is seen of any more and goes on to the next', async () => {
      const gate = deferred<MarketFee | undefined>();
      const r = await forgottenWhileCompared(gate, async () => undefined);
      feeOf.mockImplementation(async () => undefined);
      gate.resolve(undefined); // the comparison keeps the change of an order that was forgotten meanwhile
      await flush();
      expect(lines).toEqual([AMEND_UNPRICED]);
      expect(r.ready()).toBe(false);
      stored('found-key-2', OID2);
      await feed(r, update2());
      expect(r.ready()).toBe(false);
      feeOf.mockImplementation(async () => fee);
      await run(r);
      expect(amendedSteps().map((s) => s.orderKey)).toEqual(['found-key-2']);
      expect(r.ready()).toBe(true);
    });

    it('does not re-price a second change when stop() comes while the first is priced', async () => {
      const r = await grownTwo();
      const gate = deferred<MarketFee | undefined>();
      feeOf.mockImplementation(() => gate.promise);
      const done = r.runNow();
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      r.stop();
      gate.resolve(fee);
      await done;
      await flush();
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1); // the second order is not even looked for
      expect(recorded).toEqual([]);
      expect(lines).toEqual([]);
    });

    it('does not re-price an order it found when stop() came while it was looked for', async () => {
      const r = await grownTwo();
      const gate = deferred<string | undefined>();
      ledger.orderKeyFor.mockImplementationOnce(() => gate.promise);
      const done = r.runNow();
      await flush();
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      r.stop();
      gate.resolve('found-key');
      await done;
      await flush();
      expect(feeOf).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
    });

    it('says no line for a change it fails to re-price when stop() came meanwhile', async () => {
      const r = await grownTwo();
      const gate = deferred();
      ledger.orderKeyFor.mockImplementationOnce(async () => {
        await gate.promise;
        throw new Error('read failed');
      });
      const done = r.runNow();
      await flush();
      expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
      r.stop();
      gate.resolve();
      await done;
      await flush();
      expect(lines).toEqual([]);
      expect(recorded).toEqual([]);
    });

    it('compares an order with the store only after the feed update being compared for it is done', async () => {
      stored('found-key', OID);
      const r = await checkedReconciler();
      const gate = deferred<MarketFee | undefined>();
      feeOf.mockImplementationOnce(() => gate.promise);
      await feed(r, feedUpdate({ yesPrice: 4500 }));
      expect(feeOf).toHaveBeenCalledTimes(1);
      orders.getOrders.mockResolvedValue(page([order()])); // the check lists the order at the price the store has
      clock += MIN_ROUND_GAP_MS;
      r.recheck();
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(1); // the round's comparison waits for the update's
      expect(amendedSteps()).toEqual([]);
      ledger.held.set('found-key', committed({ orderKey: 'found-key', orderId: OID, largestPaid: 4500, maxCost: 450_000, countedCost: 450_000 })); // as the update's row leaves it
      gate.resolve(fee);
      await flush();
      expect(amendedSteps()).toHaveLength(1); // the update's; the round finds it counted
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(r.ready()).toBe(true);
    });
  });

  describe('a comparison of a feed update', () => {
    it('is not made when stop() came before it ran (one queued behind another)', async () => {
      stored('found-key', OID);
      const r = await checkedReconciler();
      const gate = deferred<MarketFee | undefined>();
      feeOf.mockImplementationOnce(() => gate.promise);
      await feed(r, feedUpdate({ yesPrice: 4500 }));
      await feed(r, feedUpdate({ yesPrice: 4600 })); // waits for the first
      ledger.orderKeyFor.mockClear();
      r.stop();
      gate.resolve(fee);
      await flush();
      expect(ledger.orderKeyFor).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
    });

    it('is not made for an order nothing is seen of any more, and says no line', async () => {
      const gate = deferred<MarketFee | undefined>();
      const r = await forgottenWhileCompared(gate, async (rr) => feed(rr, feedUpdate({ yesPrice: 4600 }))); // a second comparison waits for the first
      gate.resolve(undefined);
      await flush();
      expect(lines).toEqual([AMEND_UNPRICED]);
      expect(r.ready()).toBe(false);
    });

    it('keeps nothing and says no line when it fails after stop()', async () => {
      stored('found-key', OID);
      const r = await checkedReconciler();
      const gate = deferred();
      ledger.orderKeyFor.mockImplementationOnce(async () => {
        await gate.promise;
        throw new Error('read failed');
      });
      await feed(r, feedUpdate({ yesPrice: 4500 }));
      r.stop();
      gate.resolve();
      await flush();
      expect(lines).toEqual([]);
      expect(r.ready()).toBe(true);
    });
  });

  describe('the lines of a change that can not be counted', () => {
    it('says the unpriced and the unrecordable line each, within 10 minutes, for two orders', async () => {
      stored('found-key', OID);
      stored('found-key-2', OID2);
      const r = await checkedReconciler();
      feeOf.mockImplementation(async () => undefined);
      await feed(r, feedUpdate({ yesPrice: 4500 }));
      await feed(r, update2({ yesPrice: 10_000 }));
      expect(lines).toEqual([AMEND_UNPRICED, AMEND_UNRECORDABLE]);
      expect(r.ready()).toBe(false);
    });
  });
});

describe('an order added from a read that carries what its fills have cost (step 7b-iv, KaDesk\'s decision 28 point 3)', () => {
  /** A bid at $0.40 for 1 contract (100), half of it filled. */
  const half = (over: Partial<KalshiOrder> = {}): KalshiOrder => order({ fillCount: 50, remainingCount: 50, initialCount: 100, ...over });
  const bound100 = maxOrderFee(MULT, 'bid', 4000, 100) as number;
  const rest50 = maxOrderFee(MULT, 'bid', 4000, 50) as number;

  async function added(o: KalshiOrder): Promise<OrderCommitInput> {
    orders.serve(o);
    const r = make();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
    return ledger.commits[0]!;
  }

  it('has fee figures the tests below rely on', () => {
    expect(bound100).toBe(11_276);
    expect(rest50).toBe(10_638);
    expect(rest50).toBeLessThan(bound100);
    expect(500 + rest50).toBeLessThan(bound100);
    expect(bound100 - rest50).toBe(638);
    expect(() => maxOrderFee(MULT, 'bid', 4000, 0)).toThrow(); // so nothing remaining must not ask for it
  });

  it('commits the cost at the floor when fills cost more than the order\'s limit would say: 50 filled for $0.30 plus 50 remaining at $0.40', async () => {
    const c = await added(half({ takerFillCost: 300_000 }));
    expect(c.count).toBe(100);
    expect(c.yesPrice).toBe(4000);
    expect(c.maxCost).toBe(500_000); // 300000 + 50 * 4000; the bound is 400000
  });

  it('sums the taker and the maker fill cost', async () => {
    const c = await added(half({ takerFillCost: 100_000, makerFillCost: 200_000 }));
    expect(c.maxCost).toBe(500_000);
  });

  it('counts the one part Kalshi gave (a maker fill cost alone, a taker fill cost alone)', async () => {
    expect((await added(half({ makerFillCost: 300_000 }))).maxCost).toBe(500_000);
  });

  it('counts a taker fill cost alone', async () => {
    expect((await added(half({ takerFillCost: 250_000 }))).maxCost).toBe(450_000);
  });

  it('keeps the bound when the floor is below it (fills that cost $0.10 plus the rest at the limit: 300000 against 400000)', async () => {
    const c = await added(half({ takerFillCost: 100_000 }));
    expect(c.maxCost).toBe(400_000);
  });

  it('keeps the bound when the floor equals it', async () => {
    const c = await added(half({ takerFillCost: 200_000 }));
    expect(c.maxCost).toBe(400_000);
  });

  it('counts a fill cost of exactly 0 as given (the floor is the rest at the limit, below the bound)', async () => {
    const c = await added(half({ takerFillCost: 0 }));
    expect(c.maxCost).toBe(400_000);
  });

  it('commits at the floor when nothing remains: fills that cost $4.50 for 1 contract', async () => {
    const c = await added(order({ fillCount: 100, remainingCount: 0, initialCount: 100, status: 'executed', takerFillCost: 450_000 }));
    expect(c.maxCost).toBe(450_000);
    expect(c.count).toBe(100);
  });

  it('gives an ask no cost floor (its fill cost may be in YES terms): the bound alone, 100 * 7000, whatever its fill cost', async () => {
    const c = await added(half({ bookSide: 'ask', yesPrice: 3000, takerFillCost: 400_000 }));
    expect(maxOrderCost('ask', 3000, 100)).toBe(700_000);
    expect(c.maxCost).toBe(700_000); // a floor of 400000 + 50 * 7000 = 750000 is not counted
  });

  it('gives an ask no cost floor even when its fill cost is as large as a readable one can be: 500000 for 50 filled', async () => {
    const c = await added(half({ bookSide: 'ask', yesPrice: 3000, takerFillCost: 500_000, makerFillCost: 0 }));
    expect(c.maxCost).toBe(700_000); // a floor would be 500000 + 50 * 7000 = 850000
  });

  it('does not take away the count the floor is made with: remaining is the read\'s, not the count', async () => {
    // fills 30, remaining 30, initial 100: the count is 100, the floor is 300000 + 30 * 4000 = 420000
    const c = await added(order({ fillCount: 30, remainingCount: 30, initialCount: 100, takerFillCost: 300_000 }));
    expect(c.count).toBe(100);
    expect(c.maxCost).toBe(420_000);
  });

  describe('a fill cost above $1 a contract filled is unreadable: the bound alone', () => {
    // 50 contracts filled: $1 each is 500000 ($0.000001 units)
    it('counts the floor at exactly $1 a contract filled: 500000 + 50 * 4000', async () => {
      const c = await added(half({ takerFillCost: 500_000 }));
      expect(c.maxCost).toBe(700_000);
    });

    it('counts the bound alone one more than that: 500001', async () => {
      const c = await added(half({ takerFillCost: 500_001 }));
      expect(c.maxCost).toBe(400_000);
    });

    it('counts the floor at exactly $1 a contract filled when the two parts sum to it', async () => {
      const c = await added(half({ takerFillCost: 250_000, makerFillCost: 250_000 }));
      expect(c.maxCost).toBe(700_000);
    });

    it('counts the bound alone when the two parts sum to one more', async () => {
      const c = await added(half({ takerFillCost: 250_000, makerFillCost: 250_001 }));
      expect(c.maxCost).toBe(400_000);
    });

    it('counts the bound alone for any fill cost when nothing is filled', async () => {
      const c = await added(order({ takerFillCost: 1 }));
      expect(c.maxCost).toBe(400_000);
    });

    it('counts a fill cost of $1 a contract with nothing remaining: 100 filled, 1000000', async () => {
      const c = await added(order({ fillCount: 100, remainingCount: 0, initialCount: 100, status: 'executed', takerFillCost: 1_000_000 }));
      expect(c.maxCost).toBe(1_000_000);
    });

    it('counts the bound alone with nothing remaining when it is one more: 1000001', async () => {
      const c = await added(order({ fillCount: 100, remainingCount: 0, initialCount: 100, status: 'executed', takerFillCost: 1_000_001 }));
      expect(c.maxCost).toBe(400_000);
    });
  });

  it('commits the cost at the bound when no fill cost is given (the parts not given)', async () => {
    const c = await added(half());
    expect(c.maxCost).toBe(400_000);
    expect(c.maxFee).toBe(bound100);
  });

  it('does not use the fees as a fill cost', async () => {
    const a = await added(half({ takerFees: 900_000 }));
    expect(a.maxCost).toBe(400_000);
    expect(a.maxFee).toBe(910_638);
  });

  describe('the fee floor: the fees so far plus the most fee the remaining count can still pay', () => {
    it('commits the floor when it is larger than the bound: $0.06 charged so far, 50 remaining', async () => {
      const c = await added(half({ takerFees: 50_000, makerFees: 10_000 }));
      expect(c.maxFee).toBe(70_638); // the bound is 11276
      expect(c.maxCost).toBe(400_000);
    });

    it('commits the bound when the floor is smaller: $0.0005 charged so far', async () => {
      const c = await added(half({ takerFees: 500 }));
      expect(c.maxFee).toBe(11_276); // the floor is 11138
    });

    it('commits the bound when the floor equals it', async () => {
      const c = await added(half({ takerFees: 638 }));
      expect(c.maxFee).toBe(11_276);
    });

    it('commits one more than the bound when the floor is one more', async () => {
      const c = await added(half({ takerFees: 639 }));
      expect(c.maxFee).toBe(11_277);
    });

    it('counts a fee of exactly 0 as given (the floor is the fee of the remaining count alone, below the bound)', async () => {
      const c = await added(half({ takerFees: 0 }));
      expect(c.maxFee).toBe(11_276); // the floor is 10638
    });

    it('counts a maker fee alone', async () => {
      const c = await added(half({ makerFees: 60_000 }));
      expect(c.maxFee).toBe(70_638);
    });

    it('is the fees alone when nothing remains', async () => {
      const c = await added(order({ fillCount: 100, remainingCount: 0, initialCount: 100, status: 'executed', takerFees: 40_000, makerFees: 5000 }));
      expect(c.maxFee).toBe(45_000); // the bound is 11276
    });

    it('is the bound when nothing remains and the fees are below it', async () => {
      const c = await added(order({ fillCount: 100, remainingCount: 0, initialCount: 100, status: 'executed', takerFees: 1000 }));
      expect(c.maxFee).toBe(11_276);
    });

    it('is worked out with the order\'s own limit and side (an ask at $0.30)', async () => {
      const ask100 = maxOrderFee(MULT, 'ask', 3000, 100) as number;
      const ask50 = maxOrderFee(MULT, 'ask', 3000, 50) as number;
      const c = await added(half({ bookSide: 'ask', yesPrice: 3000, takerFees: 80_000 }));
      expect(80_000 + ask50).toBeGreaterThan(ask100);
      expect(c.maxFee).toBe(80_000 + ask50);
    });

    it('keeps the order lacking and unpriced when the fee is unknown, floor or not', async () => {
      orders.serve(half({ takerFees: 60_000 }));
      feeOf.mockImplementation(async () => undefined);
      const r = make();
      await lack(r, feedStep(1));
      expect(ledger.commitOrder).not.toHaveBeenCalled();
      expect(lines).toEqual([CHECKED_0_1, UNPRICED]);
    });

    it('keeps the order lacking and unpriced when the remaining count\'s fee is beyond a safe integer, though the fees so far are given', async () => {
      orders.serve(half({ takerFees: 60_000 }));
      fee.largestSince.mockImplementation(() => HUGE);
      const r = make();
      await lack(r, feedStep(1));
      expect(ledger.commitOrder).not.toHaveBeenCalled();
      expect(lines).toEqual([CHECKED_0_1, UNPRICED]);
    });

    it('commits the bound alone when no fee is given even for a floor in the cost', async () => {
      const c = await added(half({ takerFillCost: 300_000 }));
      expect(c.maxFee).toBe(11_276);
    });
  });
});

describe('an order Kalshi\'s read can not find yet is added from the private feed\'s update of it (KaDesk\'s decision 29)', () => {
  /** What a feed update of an order carries, all of it. */
  const full = (over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate =>
    feedUpdate({
      ticker: TICKER2,
      bookSide: 'ask',
      yesPrice: 3000,
      fillCount: 50,
      remainingCount: 50,
      initialCount: 100,
      takerFillCost: 400_000,
      takerFees: 60_000,
      createdTsMs: NOW - 2000,
      subaccount: 2,
      ...over,
    });

  /** A bid update with a creation time (without one an update isn't used to add the order). */
  const timed = (over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate => feedUpdate({ createdTsMs: NOW - 1000, ...over });

  const fee100 = maxOrderFee(MULT, 'ask', 3000, 100) as number;
  const fee50 = maxOrderFee(MULT, 'ask', 3000, 50) as number;

  /** The feed reports the order, then the tracker hands over its step; the round reads it from Kalshi. */
  async function feedThenLack(r: OrderReconciler, u: PrivateOrderUpdate, step: OrderStepInput = feedStep(1)): Promise<void> {
    r.onUpdate(u);
    await flush();
    await lack(r, step);
  }

  it('has fee figures the test below relies on', () => {
    expect(60_000 + fee50).toBeGreaterThan(fee100);
  });

  it.each([
    ['not found', { kind: 'not-found' } as OrderRead],
    ['failed', { kind: 'failed', code: 'unreadable' } as OrderRead],
  ])('commits the order from the update\'s facts when Kalshi\'s read is %s, with no unread line, and is ready', async (_n, answer) => {
    orders.reads.set(OID, answer);
    const r = make();
    await feedThenLack(r, full());
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledWith(OID);
    expect(feeOf).toHaveBeenCalledWith(TICKER2);
    expect(fee.largestSince).toHaveBeenCalledWith(NOW - 2000);
    expect(ledger.commits).toEqual([
      {
        orderKey: UUID1,
        source: 'kalshi',
        subaccount: 2,
        ticker: TICKER2,
        eventTicker: 'EVT-1',
        bookSide: 'ask',
        yesPrice: 3000,
        count: 100,
        immediateClose: false,
        maxCost: 700_000, // the bound: an ask gets no cost floor
        maxFee: 60_000 + fee50,
        localDate: `D${NOW - 2000}`,
        atMs: NOW - 2000,
      },
    ]);
    expect(60_000 + fee50).toBeGreaterThan(fee100);
    expect(recorded).toEqual([[readStep(UUID1)], [{ ...feedStep(1), orderKey: UUID1 }]]);
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
    expect(lines).not.toContain(UNREAD);
    expect(r.ready()).toBe(true);
  });

  it('counts a YES buy of an update at the floor: 300000 for 50 filled plus 50 at $0.40', async () => {
    const r = make();
    await feedThenLack(r, full({ bookSide: 'bid', yesPrice: 4000, takerFillCost: 300_000 }));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ bookSide: 'bid', count: 100, maxCost: 500_000 }); // the bound is 400000
  });

  it('counts the bound alone for a fill cost of an update above $1 a contract filled: 500001 for 50', async () => {
    const r = make();
    await feedThenLack(r, full({ bookSide: 'bid', yesPrice: 4000, takerFillCost: 500_001 }));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ maxCost: 400_000 });
  });

  it('counts the floor for a fill cost of an update of exactly $1 a contract filled: 500000 for 50', async () => {
    const r = make();
    await feedThenLack(r, full({ bookSide: 'bid', yesPrice: 4000, takerFillCost: 500_000 }));
    expect(ledger.commits[0]).toMatchObject({ maxCost: 700_000 });
  });

  it('takes the filled and the remaining count of an update as they are: 20 filled and 60 remaining make a floor of 190000 + 60 * 4000', async () => {
    const r = make();
    await feedThenLack(r, timed({ fillCount: 20, remainingCount: 60, initialCount: 100, takerFillCost: 190_000 }));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ bookSide: 'bid', count: 100, maxCost: 430_000 }); // the bound is 400000; swapped counts give 270000
  });

  it('copies the maker fill cost of an update: 300000 for 50 filled plus 50 at $0.40', async () => {
    const r = make();
    await feedThenLack(r, timed({ fillCount: 50, remainingCount: 50, initialCount: 100, makerFillCost: 300_000 }));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ maxCost: 500_000, maxFee: maxOrderFee(MULT, 'bid', 4000, 100) });
  });

  it('copies the maker fees of an update: 60000 charged so far, 50 remaining', async () => {
    const r = make();
    await feedThenLack(r, timed({ fillCount: 50, remainingCount: 50, initialCount: 100, makerFees: 60_000 }));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ maxCost: 400_000, maxFee: 60_000 + (maxOrderFee(MULT, 'bid', 4000, 50) as number) }); // the bound is 11276
  });

  it('commits a plain update (no fill costs, fees or subaccount) at the bound, dated by its creation time, in subaccount 0', async () => {
    const r = make();
    await feedThenLack(r, feedUpdate({ createdTsMs: NOW - 1000 }));
    expect(fee.largestSince).toHaveBeenCalledWith(NOW - 1000);
    expect(ledger.commits).toEqual([
      {
        orderKey: UUID1,
        source: 'kalshi',
        subaccount: 0,
        ticker: TICKER,
        eventTicker: 'EVT-1',
        bookSide: 'bid',
        yesPrice: 4000,
        count: 100,
        immediateClose: false,
        maxCost: 400_000,
        maxFee: maxOrderFee(MULT, 'bid', 4000, 100),
        localDate: `D${NOW - 1000}`,
        atMs: NOW - 1000,
      },
    ]);
    expect(lines).toEqual([CHECKED_0_1, ADDED]);
    expect(r.ready()).toBe(true);
  });

  it('does not use an update without a creation time: the unread line, the order kept lacking; a later update with one is used', async () => {
    const r = make();
    await feedThenLack(r, feedUpdate());
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(fee.largestSince).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    expect(r.ready()).toBe(false);
    r.onUpdate(feedUpdate({ createdTsMs: NOW - 700 }));
    await flush();
    await passGap();
    r.onLacked(feedStep(2));
    await flush();
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ orderKey: UUID1, atMs: NOW - 700, localDate: `D${NOW - 700}` });
    expect(r.ready()).toBe(true);
  });

  it('keys the order under kalshi:<order ID> when its client order ID is no UUID', async () => {
    const r = make();
    await feedThenLack(r, timed({ clientOrderId: 'client-1' }));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]!.orderKey).toBe(`kalshi:${OID}`);
  });

  it('writes the step of a canceled update (its status is the order\'s)', async () => {
    const r = make();
    await feedThenLack(r, timed({ status: 'canceled', remainingCount: 0, fillCount: 0, initialCount: 100 }));
    expect(recorded[0]).toEqual([{ orderKey: UUID1, kind: 'canceled', atMs: NOW, count: 100, orderId: OID }]);
    expect(ledger.commits).toHaveLength(1);
  });

  it('leaves an update\'s order of an earlier day alone (its creation time before local midnight): no commit, no line', async () => {
    const r = make();
    await feedThenLack(r, feedUpdate({ createdTsMs: MIDNIGHT - 1 }));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(lines).toEqual([CHECKED_0_1]);
    expect(r.ready()).toBe(true);
  });

  it('does not use an update with status unknown: the unread line, the order kept lacking', async () => {
    const r = make();
    await feedThenLack(r, full({ status: 'unknown' }));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(feeOf).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    expect(r.ready()).toBe(false);
    // a later update with a status is used by the next round
    r.onUpdate(full({ status: 'resting' }));
    await flush();
    await passGap();
    r.onLacked(feedStep(2));
    await flush();
    expect(ledger.commits).toHaveLength(1);
    expect(r.ready()).toBe(true);
  });

  it('says the unread line as before when no update was kept (it is kept apart per order)', async () => {
    const r = make();
    r.onUpdate(timed({ orderId: OID2, clientOrderId: 'c2' })); // another order's update
    await flush();
    await lack(r, feedStep(1));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    expect(r.ready()).toBe(false);
  });

  it('says the not-added line, and does not use the update, when Kalshi\'s read throws', async () => {
    orders.getOrder.mockImplementation(async () => Promise.reject(new Error('read failed')));
    const r = make();
    await feedThenLack(r, timed());
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(lines).toEqual([CHECKED_0_1, NOT_ADDED]);
    expect(r.ready()).toBe(false);
  });

  it('uses the read, not the update, when a later read finds the order', async () => {
    const r = make();
    r.onUpdate(timed({ yesPrice: 4000, remainingCount: 100, initialCount: 100 }));
    await flush();
    orders.serve(order({ yesPrice: 5000, remainingCount: 120, initialCount: 120, createdTimeMs: NOW - 3000 }));
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ yesPrice: 5000, count: 120, maxCost: 600_000, atMs: NOW - 3000 });
  });

  it('uses the update in a later round after a first read that found nothing and no update, then the read once it finds it', async () => {
    const r = make();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    r.onUpdate(timed({ yesPrice: 4100 }));
    await flush();
    await run(r);
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]!.yesPrice).toBe(4100);
    expect(lines).toEqual([CHECKED_0_1, UNREAD, ADDED]);
    expect(r.ready()).toBe(true);
  });

  it('drops the update once the order is added: a later read that finds nothing does not add it again', async () => {
    const r = make();
    await feedThenLack(r, timed());
    expect(ledger.commits).toHaveLength(1);
    expect(r.ready()).toBe(true);
    await passGap();
    r.onLacked(feedStep(2));
    await flush();
    expect(orders.getOrder).toHaveBeenCalledTimes(2);
    expect(ledger.commits).toHaveLength(1);
    expect(lines).toEqual([CHECKED_0_1, ADDED, UNREAD]);
    expect(r.ready()).toBe(false);
  });

  it('drops the update of an order counted meanwhile (held, compared and remembered): a later read that finds nothing says the unread line', async () => {
    ledger.keys.set(OID, 'found-key');
    ledger.held.set('found-key', committed({ orderKey: 'found-key', orderId: OID }));
    const r = make();
    r.onUpdate(timed()); // compared with the store at once: the same, so counted
    await flush();
    ledger.keys.clear();
    ledger.held.clear();
    await lack(r, feedStep(1));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    expect(r.ready()).toBe(false);
  });

  it('drops the update of an order found held by the read of another round', async () => {
    const r = make();
    r.onUpdate(timed());
    await flush();
    orders.serve(order());
    ledger.keys.set(OID, 'found-key');
    await lack(r, feedStep(1));
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[readStep('found-key')], [{ ...feedStep(1), orderKey: 'found-key' }]]);
    orders.reads.delete(OID);
    ledger.keys.clear();
    ledger.held.clear();
    await passGap();
    r.onLacked(feedStep(2));
    await flush();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
  });

  it('keeps the latest update of an order: the second\'s facts are used (larger)', async () => {
    const r = make();
    r.onUpdate(timed({ yesPrice: 4000, remainingCount: 100, initialCount: 100 }));
    r.onUpdate(timed({ yesPrice: 4200, remainingCount: 120, initialCount: 120, createdTsMs: NOW - 900 }));
    await flush();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ yesPrice: 4200, count: 120, maxCost: 504_000, atMs: NOW - 900 });
  });

  it('keeps the latest update of an order, not the largest: the second, smaller, is used', async () => {
    const r = make();
    r.onUpdate(timed({ yesPrice: 4200, remainingCount: 120, initialCount: 120 }));
    r.onUpdate(timed({ yesPrice: 4000, remainingCount: 100, initialCount: 100, createdTsMs: NOW - 800 }));
    await flush();
    await lack(r, feedStep(1));
    expect(ledger.commits).toHaveLength(1);
    expect(ledger.commits[0]).toMatchObject({ yesPrice: 4000, count: 100, maxCost: 400_000, atMs: NOW - 800 });
  });

  it('ignores an update with no order ID', async () => {
    const r = make();
    r.onUpdate(timed({ orderId: '' }));
    await flush();
    await lack(r, feedStep(1));
    expect(lines).toEqual([CHECKED_0_1, UNREAD]);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
  });

  describe('the updates kept are bounded (MAX_KNOWN_IDS)', () => {
    const other = (i: number): PrivateOrderUpdate => timed({ orderId: `X-${i}`, clientOrderId: `cx-${i}` });

    it('has the documented size', () => {
      expect(MAX_KNOWN_IDS).toBe(10_000);
    });

    it('keeps an update while the map has room: the one before the last place', async () => {
      const r = make();
      r.onUpdate(timed({ yesPrice: 4100 }));
      for (let i = 0; i < MAX_KNOWN_IDS - 2; i++) r.onUpdate(other(i)); // 9999 in all
      r.onUpdate(other(MAX_KNOWN_IDS)); // the 10000th: the map is not full before it
      await flush();
      await lack(r, feedStep(1));
      expect(ledger.commits).toHaveLength(1);
      expect(ledger.commits[0]!.yesPrice).toBe(4100);
    });

    it('starts over when it is full and an update of another order comes: the first is lost, the new one kept', async () => {
      const r = make();
      r.onUpdate(timed({ yesPrice: 4100 }));
      for (let i = 0; i < MAX_KNOWN_IDS - 1; i++) r.onUpdate(other(i)); // 10000 in all
      r.onUpdate(timed({ orderId: 'LAST', clientOrderId: 'c-last', yesPrice: 4300 }));
      await flush();
      await lack(r, feedStep(1, OID), feedStep(2, 'LAST'));
      expect(orders.getOrder).toHaveBeenCalledWith(OID);
      expect(orders.getOrder).toHaveBeenCalledWith('LAST');
      expect(ledger.commits).toHaveLength(1);
      expect(ledger.commits[0]).toMatchObject({ orderKey: 'kalshi:LAST', yesPrice: 4300 });
      expect(lines).toEqual([CHECKED_0_2, UNREAD, ADDED]);
      expect(r.ready()).toBe(false); // OID is still lacking
    });

    it('keeps the update of an order known to lack when it is full and an update of another order comes, and drops the others\'', async () => {
      const r = make();
      await queue(r, feedStep(1, OID)); // OID is known to lack; the round is held back
      r.onUpdate(timed({ yesPrice: 4100 }));
      for (let i = 0; i < MAX_KNOWN_IDS - 1; i++) r.onUpdate(other(i)); // 10000 in all
      r.onUpdate(timed({ orderId: 'LAST', clientOrderId: 'c-last', yesPrice: 4300 })); // full: the ones not lacking are dropped
      r.onLacked(feedStep(2, 'X-1')); // X-1's update was dropped
      r.onLacked(feedStep(3, 'LAST'));
      await flush();
      await run(r);
      expect(orders.getOrder).toHaveBeenCalledWith(OID);
      expect(orders.getOrder).toHaveBeenCalledWith('X-1');
      expect(orders.getOrder).toHaveBeenCalledWith('LAST');
      expect(ledger.commits).toHaveLength(2);
      expect(ledger.commits[0]).toMatchObject({ orderKey: UUID1, yesPrice: 4100, atMs: NOW - 1000 });
      expect(ledger.commits[1]).toMatchObject({ orderKey: 'kalshi:LAST', yesPrice: 4300 });
      expect(ledger.commits.map((c) => c.orderKey)).not.toContain('kalshi:X-1');
      expect(lines).toContain(UNREAD); // X-1
      expect(r.ready()).toBe(false); // X-1 is still lacking
    });

    it('does not start over when the full map is given a newer update of an order it holds', async () => {
      const r = make();
      r.onUpdate(timed({ yesPrice: 4100 }));
      for (let i = 0; i < MAX_KNOWN_IDS - 1; i++) r.onUpdate(other(i)); // 10000 in all
      r.onUpdate(timed({ yesPrice: 4400 })); // the same order: replaced, nothing cleared
      r.onUpdate(other(5)); // one of those held, too
      await flush();
      await lack(r, feedStep(1, OID), feedStep(2, 'X-7'));
      expect(ledger.commits).toHaveLength(2);
      expect(ledger.commits[0]).toMatchObject({ orderKey: UUID1, yesPrice: 4400 });
      expect(ledger.commits[1]).toMatchObject({ orderKey: 'kalshi:X-7' });
    });
  });
});
