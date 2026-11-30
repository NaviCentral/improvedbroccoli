import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ExactDecimal } from '../kalshi/decimal';
import type { KalshiOrder, OrderClient, OrderRead, OrdersRead } from '../kalshi/orders';
import { maxOrderCost, maxOrderFee } from './order-cost';
import type { PrivateOrderUpdate } from '../live/private-messages';
import type { MarketFee } from './order-fee';
import {
  DEFAULT_FIRST_DELAY_MS,
  DEFAULT_MAX_PAGES,
  DEFAULT_RETRY_MS,
  DEFAULT_WAITING_RETRY_MS,
  MIN_ROUND_GAP_MS,
  MIN_TS_MARGIN_S,
  OrderReconciler,
  pcLocalDate,
  pcLocalMidnight,
  type OrderReconcilerOptions,
} from './order-reconciler';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from './types';

// The order reconciler's rounds and its check, against a fake ledger, a fake order client and fake timers: everything here is synthetic.
// How one order is settled (keys, the commit's input, old, unpriced, unrecordable), onLacked, ready() and the fee cache are in
// order-reconciler-lacked.test.ts; the listed orders here are only the ones the check's own tests need to count.

const NOW = 1_800_000_000_000;
/** Not a whole second, so the Unix-seconds `min_ts` must be floored. */
const MIDNIGHT = 1_799_990_000_123;
/** floor(MIDNIGHT / 1000) minus the 60 s margin. */
const MIN_TS = 1_799_989_940;
const OID = 'ORD-1';
const OID2 = 'ORD-2';
const TICKER = 'TICK-1';
const UUID1 = 'a1b2c3d4-0000-4000-8000-000000000001';
const UUID2 = 'a1b2c3d4-0000-4000-8000-000000000002';

/** The checked line: `added` orders added from elsewhere, `toAdd` known to lack after the check. */
function checkedLine(added: number, toAdd = 0): string {
  return `ledger: today's orders on Kalshi are checked (${added} added from elsewhere, ${toAdd} still to add)`;
}
const CHECKED_0 = checkedLine(0);
const NOT_CHECKED = "ledger: today's orders on Kalshi could not be checked yet; trying again";

const ONE: ExactDecimal = { units: 1n, scale: 0 };
const MARKET_FEE: MarketFee = { eventTicker: 'EVT-1', largestSince: () => ONE };

function order(over: Partial<KalshiOrder> = {}): KalshiOrder {
  return {
    orderId: OID,
    clientOrderId: UUID1,
    ticker: TICKER,
    bookSide: 'bid',
    status: 'resting',
    yesPrice: 4000,
    fillCount: 60,
    remainingCount: 40,
    initialCount: 100,
    createdTimeMs: NOW - 1000,
    ...over,
  };
}

function order2(over: Partial<KalshiOrder> = {}): KalshiOrder {
  return order({ orderId: OID2, clientOrderId: UUID2, ...over });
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

const FAILED_PAGE: OrdersRead = { kind: 'failed', code: 'unreadable' };

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

class FakeLedger {
  ready = true;
  readyThrows = false;
  held = new Map<string, CommittedOrder>();
  /** Kalshi order ID to the store's key. */
  keys = new Map<string, string>();
  open: CommittedOrder[] = [];
  commits: OrderCommitInput[] = [];
  commitResult: OrderCommitResult = 'committed';
  isReady = vi.fn((): boolean => {
    if (this.readyThrows) throw new Error('not ready');
    return this.ready;
  });
  /** The store's order for a key: one set in `held`, else (a key `keys` names for a Kalshi order ID) a plain committed order the same price and count as the fixtures' orders. */
  getOrder = vi.fn(async (key: string): Promise<CommittedOrder | undefined> => {
    const set = this.held.get(key);
    if (set !== undefined) return set;
    for (const [orderId, k] of this.keys) if (k === key) return committed({ orderKey: key, orderId });
    return undefined;
  });
  orderKeyFor = vi.fn(async (orderId: string): Promise<string | undefined> => this.keys.get(orderId));
  commitOrder = vi.fn(async (input: OrderCommitInput): Promise<OrderCommitResult> => {
    this.commits.push(input);
    return this.commitResult;
  });
  openOrders = vi.fn(async (): Promise<CommittedOrder[]> => this.open);
}

class FakeOrders {
  getOrders = vi.fn(async (_q: Parameters<OrderClient['getOrders']>[0]): Promise<OrdersRead> => page([]));
  getHistoricalOrders = vi.fn(async (_q: Parameters<OrderClient['getHistoricalOrders']>[0]): Promise<OrdersRead> => page([]));
  historicalCutoff = vi.fn(async (): Promise<Awaited<ReturnType<OrderClient['historicalCutoff']>>> => ({ kind: 'ok', ordersUpdatedMs: MIDNIGHT }));
  getOrder = vi.fn(async (_id: string): Promise<OrderRead> => ({ kind: 'not-found' }));
}

let ledger: FakeLedger;
let orders: FakeOrders;
let recorded: OrderStepInput[][];
let lines: string[];
let clock: number;
let pendingCount: number;
let live: boolean;
let feeOf: ReturnType<typeof vi.fn<(ticker: string) => Promise<MarketFee | undefined>>>;
let localDate: ReturnType<typeof vi.fn<(ms: number) => string>>;
let localMidnight: ReturnType<typeof vi.fn<(ms: number) => number>>;
let rec: OrderReconciler | undefined;

function make(over: Partial<OrderReconcilerOptions> = {}): OrderReconciler {
  rec = new OrderReconciler({
    ledger,
    orders,
    steps: { record: (s) => void recorded.push([...s]), pending: () => pendingCount },
    feeOf,
    feedLive: () => live,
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

/** Moves the injected clock and the timers on together. */
async function tick(ms: number): Promise<void> {
  clock += ms;
  await vi.advanceTimersByTimeAsync(ms);
}

/** Lets the gap between asked-for rounds pass (the clock and the timers move on together), then lets the round that was waiting finish. */
async function pastGap(): Promise<void> {
  await tick(MIN_ROUND_GAP_MS);
  await flush();
}

/** The step the reconciler writes for a resting order Kalshi reports. */
function accepted(key: string, o: KalshiOrder = order(), atMs = NOW): OrderStepInput {
  return { orderKey: key, kind: 'accepted', atMs, orderId: o.orderId };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  clock = NOW;
  ledger = new FakeLedger();
  orders = new FakeOrders();
  recorded = [];
  lines = [];
  pendingCount = 0;
  live = true;
  feeOf = vi.fn(async (_t: string): Promise<MarketFee | undefined> => MARKET_FEE);
  localDate = vi.fn((ms: number) => `D${ms}`);
  localMidnight = vi.fn((_ms: number) => MIDNIGHT);
});

afterEach(() => {
  rec?.stop();
  rec = undefined;
  vi.useRealTimers();
});

describe('scheduling', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_FIRST_DELAY_MS).toBe(30_000);
    expect(DEFAULT_RETRY_MS).toBe(60_000);
    expect(DEFAULT_WAITING_RETRY_MS).toBe(5000);
    expect(DEFAULT_MAX_PAGES).toBe(200);
    expect(MIN_TS_MARGIN_S).toBe(60);
    expect(MIN_ROUND_GAP_MS).toBe(2000);
  });

  it('does nothing before 30 s by default, then runs the round', async () => {
    const r = make();
    r.start();
    expect(vi.getTimerCount()).toBe(1);
    await tick(29_999);
    expect(ledger.isReady).not.toHaveBeenCalled();
    expect(orders.getOrders).not.toHaveBeenCalled();
    await tick(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('start() twice schedules one round', async () => {
    const r = make();
    r.start();
    r.start();
    expect(vi.getTimerCount()).toBe(1);
    await tick(30_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
  });

  it('uses firstDelayMs', async () => {
    make({ firstDelayMs: 1000 }).start();
    await tick(999);
    expect(ledger.isReady).not.toHaveBeenCalled();
    await tick(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
  });

  it('a ledger not ready: no reads, tried again after 60 s by default, then runs and stops asking', async () => {
    ledger.ready = false;
    const r = make();
    r.start();
    await tick(30_000);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(orders.historicalCutoff).not.toHaveBeenCalled();
    expect(ledger.openOrders).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await tick(59_999);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    ledger.ready = true;
    await tick(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await tick(600_000);
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
  });

  it('uses retryMs', async () => {
    ledger.ready = false;
    make({ firstDelayMs: 10, retryMs: 500 }).start();
    await tick(10);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    await tick(499);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    await tick(500);
    expect(ledger.isReady).toHaveBeenCalledTimes(3);
  });

  it('isReady throwing counts as not ready: no reads, tried again', async () => {
    ledger.readyThrows = true;
    const r = make({ firstDelayMs: 10, retryMs: 100 });
    r.start();
    await tick(10);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    ledger.readyThrows = false;
    await tick(100);
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(true);
  });

  it('after success there are no more timed rounds, and a round run by hand reads nothing again', async () => {
    const r = make({ firstDelayMs: 10, retryMs: 100 });
    r.start();
    await tick(10);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await tick(10_000);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    await r.runNow();
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(orders.historicalCutoff).toHaveBeenCalledTimes(1);
    expect(ledger.openOrders).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([CHECKED_0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() clears the timer; a stopped reconciler does nothing', async () => {
    const r = make();
    r.start();
    expect(vi.getTimerCount()).toBe(1);
    r.stop();
    expect(vi.getTimerCount()).toBe(0);
    await tick(120_000);
    expect(ledger.isReady).not.toHaveBeenCalled();
    r.start();
    expect(vi.getTimerCount()).toBe(0);
    r.recheck();
    await flush();
    await r.runNow();
    expect(vi.getTimerCount()).toBe(0);
    expect(ledger.isReady).not.toHaveBeenCalled();
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('stop() with no timer is harmless', () => {
    const r = make();
    expect(() => r.stop()).not.toThrow();
  });

  it('stop() while the check is reading: its orders are not settled, no line, no timer, never ready', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    ledger.keys.set(OID, UUID1);
    const r = make();
    const p = r.runNow();
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    r.stop();
    hold.resolve(page([order()]));
    await p;
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.openOrders).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(r.ready()).toBe(false);
    await tick(600_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
  });

  it('stop() during a failed check schedules no retry', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    r.stop();
    hold.resolve(FAILED_PAGE);
    await p;
    expect(vi.getTimerCount()).toBe(0);
    expect(lines).toEqual([]);
  });

  it('runNow() while a round is in flight returns the same promise, with no second round', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p1 = r.runNow();
    const p2 = r.runNow();
    expect(p2).toBe(p1);
    await flush();
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    hold.resolve(page([]));
    await p1;
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([CHECKED_0]);
    // once finished, the next call is a new round
    const p3 = r.runNow();
    expect(p3).not.toBe(p1);
    await p3;
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
  });

  it('runNow() never rejects: a read or a ledger call that throws fails the check', async () => {
    const breakers: Array<() => void> = [
      () => orders.getOrders.mockRejectedValueOnce(new Error('boom')),
      () => orders.historicalCutoff.mockRejectedValueOnce(new Error('boom')),
      () => ledger.openOrders.mockRejectedValueOnce(new Error('boom')),
    ];
    for (const breakIt of breakers) {
      lines = [];
      breakIt();
      const r = make();
      await expect(r.runNow()).resolves.toBeUndefined();
      expect(lines).toEqual([NOT_CHECKED]);
      expect(r.ready()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      r.stop();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('a failed check schedules the next round at retryMs, a successful one does not', async () => {
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
    const r = make({ retryMs: 250 });
    await r.runNow();
    expect(vi.getTimerCount()).toBe(1);
    await tick(249);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runNow() never rejects: a step write that throws after an order known to lack is read does not reject it', async () => {
    let writes = 0;
    const r = make({
      steps: {
        record: (s) => {
          writes += 1;
          if (writes === 2) throw new Error('disk'); // the first write is the read's, the second the feed's kept step
          recorded.push([...s]);
        },
        pending: () => 0,
      },
    });
    ledger.keys.set(OID2, UUID2);
    orders.getOrder.mockResolvedValue({ kind: 'ok', order: order2() });
    r.onLacked(accepted(UUID2, order2()));
    await expect(r.runNow()).resolves.toBeUndefined();
    expect(writes).toBe(2);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
  });

  it('an order still lacking after a successful check: the first round after waitingRetryMs (not retryMs), then double that, up to retryMs, until it is added', async () => {
    const r = make({ retryMs: 250, waitingRetryMs: 100 });
    orders.getOrder.mockResolvedValue({ kind: 'not-found' });
    r.onLacked(accepted(UUID2, order2()));
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await tick(99);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(orders.getOrder).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(1); // the check is done: only the order known to lack is read
    expect(vi.getTimerCount()).toBe(1);
    await tick(199); // the second wait is double the first
    expect(orders.getOrder).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(orders.getOrder).toHaveBeenCalledTimes(3);
    ledger.keys.set(OID2, UUID2);
    orders.getOrder.mockResolvedValue({ kind: 'ok', order: order2() });
    await tick(249); // the third would be 400, but is never longer than retryMs
    expect(orders.getOrder).toHaveBeenCalledTimes(3);
    await tick(1);
    expect(orders.getOrder).toHaveBeenCalledTimes(4);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** A feed update of the order the store holds, raised to $0.45 so that it must be re-priced. */
  function grownUpdate(): PrivateOrderUpdate {
    return {
      orderId: OID,
      clientOrderId: UUID1,
      ticker: TICKER,
      status: 'resting',
      bookSide: 'bid',
      yesPrice: 4500,
      fillCount: 0,
      remainingCount: 100,
      initialCount: 100,
    };
  }

  describe('the rounds after the check has succeeded (KaDesk\'s decision 38 point 3)', () => {
    it('a lacking order after a successful check: the first round after waitingRetryMs, then the wait doubles while it lacks, none once it is added', async () => {
      const r = make({ retryMs: 1000, waitingRetryMs: 100 });
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      let i = 1;
      for (const wait of [100, 200, 400, 800]) {
        await tick(wait - 1);
        expect(orders.getOrder).toHaveBeenCalledTimes(i);
        await tick(1);
        i += 1;
        expect(orders.getOrder).toHaveBeenCalledTimes(i);
        expect(vi.getTimerCount()).toBe(1);
        expect(r.ready()).toBe(false);
      }
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      ledger.keys.set(OID2, UUID2);
      orders.getOrder.mockResolvedValue({ kind: 'ok', order: order2() });
      await tick(1000); // the next wait would be 1600: never longer than retryMs
      expect(orders.getOrder).toHaveBeenCalledTimes(6);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await tick(600_000);
      expect(orders.getOrder).toHaveBeenCalledTimes(6);
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
    });

    it('uses the defaults: a lacking order after a successful check is tried again after 5 s (not 60 s), then after 10 s', async () => {
      const r = make();
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(DEFAULT_WAITING_RETRY_MS - 1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
      await tick(2 * DEFAULT_WAITING_RETRY_MS - 1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(3);
    });

    it('a change still to price after a successful check: the next round after waitingRetryMs, which prices it', async () => {
      const r = make({ retryMs: 1000, waitingRetryMs: 100 });
      ledger.keys.set(OID, UUID1);
      await r.runNow();
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      feeOf.mockImplementation(async () => undefined);
      r.onUpdate(grownUpdate());
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([]);
      expect(r.ready()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await tick(99);
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(ledger.isReady).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(ledger.isReady).toHaveBeenCalledTimes(2);
      expect(feeOf).toHaveBeenCalledTimes(2); // the round's fee read: still unknown, so tried again after twice waitingRetryMs (KaDesk's decision 39)
      expect(r.ready()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      expect(orders.getOrders).toHaveBeenCalledTimes(1); // the check is done
      feeOf.mockImplementation(async () => MARKET_FEE);
      await tick(199);
      expect(feeOf).toHaveBeenCalledTimes(2);
      await tick(1);
      expect(feeOf).toHaveBeenCalledTimes(3);
      expect(recorded.flat().filter((s) => s.kind === 'amended')).toHaveLength(1);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a change still to price before the check has succeeded: the next round after retryMs', async () => {
      const r = make({ retryMs: 1000, waitingRetryMs: 100 });
      ledger.keys.set(OID, UUID1);
      feeOf.mockImplementation(async () => undefined);
      r.onUpdate(grownUpdate());
      await flush();
      expect(feeOf).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await tick(999);
      expect(ledger.isReady).not.toHaveBeenCalled();
      await tick(1);
      expect(ledger.isReady).toHaveBeenCalledTimes(1);
      expect(orders.getOrders).toHaveBeenCalledTimes(1); // the check runs in that round, and succeeds
    });

    it('before the check has succeeded the next round is retryMs away, even when an order lacks', async () => {
      orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
      const r = make({ retryMs: 1000, waitingRetryMs: 100 });
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(orders.getOrder).not.toHaveBeenCalled();
      expect(r.ready()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await tick(999);
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrders).toHaveBeenCalledTimes(2); // the check now succeeds
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      // from here on the order is still lacking: waitingRetryMs
      expect(vi.getTimerCount()).toBe(1);
      await tick(99);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
    });

    it("the first check's timer (firstDelayMs) is replaced by a sooner waitingRetryMs one: one timer, no round twice", async () => {
      const r = make();
      r.start();
      expect(vi.getTimerCount()).toBe(1);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2())); // the round runs at once: the check succeeds, the order still lacks
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1); // the 30 s timer is gone, a 5 s one stands in its place
      ledger.keys.set(OID2, UUID2);
      orders.getOrder.mockResolvedValue({ kind: 'ok', order: order2() });
      await tick(DEFAULT_WAITING_RETRY_MS - 1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await tick(DEFAULT_FIRST_DELAY_MS * 2);
      expect(ledger.isReady).toHaveBeenCalledTimes(2); // the 30 s timer did not fire as well
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
    });

    it('a retryMs timer is replaced by a sooner waitingRetryMs one: one timer, no round twice', async () => {
      orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
      const r = make({ retryMs: 60_000, waitingRetryMs: 5000 });
      await r.runNow(); // the check fails: the next round is 60 s away
      expect(vi.getTimerCount()).toBe(1);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2())); // a round once the gap has passed
      await tick(MIN_ROUND_GAP_MS);
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(2); // the check succeeds
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1); // 5 s from now, instead of the 60 s one
      ledger.keys.set(OID2, UUID2);
      orders.getOrder.mockResolvedValue({ kind: 'ok', order: order2() });
      await tick(4999);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await tick(120_000);
      expect(ledger.isReady).toHaveBeenCalledTimes(3);
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
    });

    it('a sooner pending timer is kept when a later one is asked for', async () => {
      const r = make(); // retryMs 60 s, waitingRetryMs 5 s
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1); // due in 5 s
      orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
      r.recheck(); // a round once the gap has passed; its check fails, which asks for a round 60 s on
      await tick(MIN_ROUND_GAP_MS);
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1); // still the one due at 5 s, not replaced by the 60 s one
      ledger.keys.set(OID2, UUID2);
      orders.getOrder.mockResolvedValue({ kind: 'ok', order: order2() });
      await tick(DEFAULT_WAITING_RETRY_MS - MIN_ROUND_GAP_MS - 1);
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
      await tick(1);
      expect(orders.getOrders).toHaveBeenCalledTimes(3); // the sooner timer ran the check again
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await tick(120_000);
      expect(orders.getOrders).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['0', 0],
      ['negative', -1000],
      ['Infinity', Infinity],
      ['NaN', NaN],
      ['not a number', '1000' as never],
    ])('a waitingRetryMs that is %s is taken as the default 5 s', async (_label, value) => {
      const r = make({ waitingRetryMs: value as number }); // retryMs is the default 60 s
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(DEFAULT_WAITING_RETRY_MS - 1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
    });

    it('waitingRetryMs is never longer than retryMs: with retryMs 1000 and no waitingRetryMs the next round comes at 1000 ms, not 5000 ms', async () => {
      const r = make({ retryMs: 1000 });
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(999);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
    });

    it('waitingRetryMs is never longer than retryMs: with retryMs 1000 and waitingRetryMs 3000 the next round comes at 1000 ms', async () => {
      const r = make({ retryMs: 1000, waitingRetryMs: 3000 });
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(999);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2);
    });

    it('the due time counts the time already waited: a 60 s timer set 58 s ago is kept against a 5 s request, so the next round comes at 60 s, not 63 s', async () => {
      orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
      const r = make({ monotonicNow: () => clock }); // retryMs 60 s, waitingRetryMs 5 s
      await r.runNow(); // the check fails at t0: the next round is 60 s away
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await tick(58_000);
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2())); // a round at once (the gap has long passed): the check succeeds, the order lacks, 5 s are asked for
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1); // the one due at t0 + 60 s, not replaced by one due at t0 + 63 s
      await tick(1999);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(2); // t0 + 60 s
    });

    describe('a wall-clock jump after a 60 s timer is pending', () => {
      /** The wall clocks (the injected `now` and the system time) jump forward an hour; the monotonic clock (the injected `monotonicNow`) follows fake time only. */
      async function pending60sThenJump(over: Partial<OrderReconcilerOptions>): Promise<OrderReconciler> {
        let jump = 0;
        orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
        const r = make({ now: () => clock + jump, ...over });
        await r.runNow(); // the check fails: the next round is 60 s away
        expect(vi.getTimerCount()).toBe(1);
        await tick(1000);
        jump = 3_600_000;
        vi.setSystemTime(Date.now() + jump);
        orders.getOrder.mockResolvedValue({ kind: 'not-found' });
        r.onLacked(accepted(UUID2, order2())); // a round at once: the check succeeds, the order lacks, 5 s are asked for
        await flush();
        expect(orders.getOrders).toHaveBeenCalledTimes(2);
        expect(orders.getOrder).toHaveBeenCalledTimes(1);
        return r;
      }

      it('does not swap the timers: the monotonic clock judges the 5 s request sooner than the 60 s timer, so it replaces it', async () => {
        await pending60sThenJump({ monotonicNow: () => clock });
        expect(vi.getTimerCount()).toBe(1);
        await tick(4999);
        expect(orders.getOrder).toHaveBeenCalledTimes(1);
        await tick(1);
        expect(orders.getOrder).toHaveBeenCalledTimes(2); // 5 s on, not at the old 60 s timer
      });

      it('uses the injected monotonicNow, not the wall clocks: a due time taken from `now` or Date.now would keep the 60 s timer', async () => {
        // The same scenario with the monotonic clock following the (jumping) wall clock: the 60 s timer is kept, so the round at 5 s doesn't come.
        let jump = 0;
        orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
        const r = make({ now: () => clock + jump, monotonicNow: () => clock + jump });
        await r.runNow();
        await tick(1000);
        jump = 3_600_000;
        orders.getOrder.mockResolvedValue({ kind: 'not-found' });
        r.onLacked(accepted(UUID2, order2()));
        await flush();
        expect(orders.getOrder).toHaveBeenCalledTimes(1);
        await tick(5000);
        expect(orders.getOrder).toHaveBeenCalledTimes(1); // kept: the wall-clock jump made the 5 s request look later than the 60 s timer
        await tick(54_000);
        expect(orders.getOrder).toHaveBeenCalledTimes(2); // the original 60 s timer
      });
    });

    it('stop() while a waitingRetryMs timer is pending: no timer fires and no round runs', async () => {
      const r = make({ waitingRetryMs: 100 });
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(vi.getTimerCount()).toBe(1);
      r.stop();
      expect(vi.getTimerCount()).toBe(0);
      await tick(600_000);
      expect(ledger.isReady).toHaveBeenCalledTimes(1);
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      expect(r.ready()).toBe(false);
    });

    it('stop() while a round that leaves an order lacking is in flight: no waitingRetryMs timer is set', async () => {
      const hold = deferred<OrderRead>();
      const r = make({ waitingRetryMs: 100 });
      orders.getOrder.mockReturnValueOnce(hold.promise);
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
      r.stop();
      hold.resolve({ kind: 'not-found' });
      await flush();
      expect(vi.getTimerCount()).toBe(0);
      await tick(600_000);
      expect(ledger.isReady).toHaveBeenCalledTimes(1);
      expect(orders.getOrder).toHaveBeenCalledTimes(1);
    });
  });

  describe('the backoff while the same orders keep waiting (KaDesk\'s decision 39)', () => {
    const roundsRun = (): number => ledger.isReady.mock.calls.length;

    /** Each wait in turn: no round 1 ms before it ends, exactly one round at its end. */
    async function waitsOf(waits: number[]): Promise<void> {
      for (const wait of waits) {
        const before = roundsRun();
        await tick(wait - 1);
        expect(roundsRun()).toBe(before);
        await tick(1);
        expect(roundsRun()).toBe(before + 1);
        expect(vi.getTimerCount()).toBe(1);
      }
    }

    /** Waits past the gap between asked-for rounds are longer than this, so the asked-for rounds in the tests below run at the gap, not in a timer's way. */
    const SLOW = { retryMs: 1_000_000, waitingRetryMs: 3000 };

    it('the same order lacking, with the defaults: rounds at 5 s, then 10, 20, 40, 60 and 60 s on, none earlier', async () => {
      const r = make();
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(roundsRun()).toBe(1);
      await waitsOf([5000, 10_000, 20_000, 40_000, 60_000, 60_000]);
      expect(orders.getOrders).toHaveBeenCalledTimes(1); // the check is done
      expect(r.ready()).toBe(false);
    });

    it('the wait never passes retryMs: with retryMs 1000 and waitingRetryMs 100 the rounds are 100, 200, 400, 800, 1000 and 1000 ms on', async () => {
      const r = make({ retryMs: 1000, waitingRetryMs: 100 });
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      expect(roundsRun()).toBe(1);
      await waitsOf([100, 200, 400, 800, 1000, 1000]);
    });

    it('a second order joining the orders waiting starts the wait again at waitingRetryMs', async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000, 6000, 12_000]); // the next wait would be 24 s
      r.onLacked(accepted(UUID1, order())); // a round once the gap has passed: it counts the new set
      await pastGap();
      expect(orders.getOrder).toHaveBeenLastCalledWith(OID);
      await waitsOf([3000, 6000]);
    });

    it('one of two orders waiting leaving starts the wait again at waitingRetryMs', async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      r.onLacked(accepted(UUID1, order())); // asked while the first round runs: a second round at the gap
      await flush();
      await pastGap();
      await waitsOf([3000, 6000]); // the next wait would be 12 s
      ledger.keys.set(OID, UUID1); // the first order is added at the next round
      orders.getOrder.mockImplementation(async (id: string): Promise<OrderRead> => (id === OID ? { kind: 'ok', order: order() } : { kind: 'not-found' }));
      await waitsOf([12_000]); // that round adds it; the one order left waits again from waitingRetryMs
      expect(r.ready()).toBe(false);
      await waitsOf([3000, 6000]);
    });

    it.each([
      ['the same order lacking again', accepted(UUID2, order2())],
      ['another order lacking', accepted(UUID1, order())],
    ])('the order added so that none waits, then %s later: the wait starts again at waitingRetryMs', async (_label, step) => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000, 6000]); // the next wait would be 12 s
      ledger.keys.set(OID2, UUID2);
      orders.getOrder.mockResolvedValue({ kind: 'ok', order: order2() });
      await tick(12_000); // the round that adds it
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      ledger.keys.delete(OID2);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(step);
      await pastGap();
      expect(r.ready()).toBe(false);
      await waitsOf([3000, 6000]);
    });

    it('recheck() starts the wait again at waitingRetryMs, once its check has succeeded', async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000, 6000, 12_000]); // the next wait would be 24 s
      expect(orders.getOrders).toHaveBeenCalledTimes(1);
      r.recheck();
      await pastGap(); // the whole check runs again; the order still lacks
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
      await waitsOf([3000, 6000]);
    });

    it('a change still to price that stays waits the same doubling: rounds at waitingRetryMs, then double that, up to retryMs', async () => {
      const r = make({ retryMs: 1000, waitingRetryMs: 100 });
      ledger.keys.set(OID, UUID1);
      await r.runNow();
      feeOf.mockImplementation(async () => undefined);
      r.onUpdate(grownUpdate()); // asks for a round 100 ms on: the set is new, so its count starts; no round counted yet
      await flush();
      expect(roundsRun()).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      await waitsOf([100, 200, 400, 800, 1000, 1000]);
      expect(r.ready()).toBe(false);
      feeOf.mockImplementation(async () => MARKET_FEE);
      await tick(1000);
      expect(recorded.flat().filter((s) => s.kind === 'amended')).toHaveLength(1);
      expect(r.ready()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a change to price found between rounds changes the set: it asks for waitingRetryMs at once (replacing the later timer), and only the timer's rounds then double it", async () => {
      const r = make(SLOW);
      const schedule = vi.spyOn(r as unknown as { schedule: (ms: number) => void }, 'schedule');
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000]); // the waits so far: 3 s, and the next is 6 s
      expect(schedule).toHaveBeenLastCalledWith(6000);
      ledger.keys.set(OID, UUID1);
      feeOf.mockImplementation(async () => undefined);
      schedule.mockClear();
      r.onUpdate(grownUpdate()); // a second waiting order, found between rounds
      await flush();
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(schedule).toHaveBeenLastCalledWith(3000); // a changed set starts again at once, not the 6 s pending
      // The request counted no round: the timer's rounds then double from there.
      await waitsOf([3000, 6000, 12_000]);
    });

    it("rounds asked for by events between the timer's rounds count nothing: the timer's waits still go 6 s, then 12 s", async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000]); // the first timer round (count 0 -> 1): the next is due 6 s on, at 9 s
      await tick(2500); // 5.5 s
      r.onLacked(accepted(UUID2, order2(), NOW + 1));
      await flush();
      expect(roundsRun()).toBe(3); // an asked-for round between timer rounds
      await tick(2500); // 8 s
      r.onLacked(accepted(UUID2, order2(), NOW + 2));
      await flush();
      expect(roundsRun()).toBe(4);
      await tick(2500); // 10.5 s: nothing more asked, and the timer's round is due at 9 s, not later
      expect(roundsRun()).toBe(5);
      // Had the two asked-for rounds counted, this timer round would have made the count 4, and the next wait 48 s, not 12 s.
      expect(vi.getTimerCount()).toBe(1);
      await waitsOf([12_000 - 1500, 24_000]); // 12 s after the 9 s round, which the clock passed 1.5 s ago
    });

    it("a website order's steps 2 s apart while Kalshi's read lags: the asked-for rounds count nothing, so the timer round waits waitingRetryMs and only timer rounds double it", async () => {
      const r = make({ retryMs: 1_000_000, waitingRetryMs: 5000 });
      orders.getOrder.mockResolvedValue({ kind: 'not-found' }); // Kalshi's read of the order lags
      r.onLacked(accepted(UUID2, order2(), NOW)); // T
      await flush();
      expect(roundsRun()).toBe(1);
      await tick(MIN_ROUND_GAP_MS);
      r.onLacked(accepted(UUID2, order2(), NOW + 2000)); // T + 2 s
      await flush();
      expect(roundsRun()).toBe(2);
      await tick(MIN_ROUND_GAP_MS);
      r.onLacked(accepted(UUID2, order2(), NOW + 4000)); // T + 4 s
      await flush();
      expect(roundsRun()).toBe(3);
      // The timer round is at T + 5 s, waitingRetryMs after the first round (each asked-for round's later timer was kept), then 10 s, then 20 s.
      // Had the asked-for rounds counted, the timer round's next wait would be 40 s (a count of 3), not 10 s.
      await waitsOf([1000, 10_000, 20_000]);
    });

    it("a timer round that returns early because the ledger isn't ready counts nothing: the wait after it is the same as before it", async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000]); // count 1: the next wait is 6 s
      ledger.ready = false;
      const reads = orders.getOrder.mock.calls.length;
      await waitsOf([6000]); // a timer round that stops at the readiness check
      expect(orders.getOrder).toHaveBeenCalledTimes(reads);
      // Had it counted, the next wait would be 12 s, not 6 s.
      ledger.ready = true;
      await waitsOf([6000]); // the same wait again, now a round that runs (count 2)
      expect(orders.getOrder).toHaveBeenCalledTimes(reads + 1);
      await waitsOf([12_000, 24_000]);
    });

    it('a round run by hand (runNow(), not from a timer) counts nothing: the timer rounds still go 6 s, then 12 s', async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000]); // count 1: the next timer round is due 6 s on
      await r.runNow();
      await r.runNow();
      await r.runNow();
      expect(roundsRun()).toBe(5);
      // Had the three rounds by hand counted, the timer round's next wait would be 96 s, not 12 s.
      await waitsOf([6000, 12_000, 24_000]);
    });

    it('a set that changes in an asked-for round starts again at waitingRetryMs there, and the next timer round of that same set doubles it', async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2()));
      await flush();
      await waitsOf([3000]); // count 1: the next timer round is due at 9 s
      await tick(2500); // 5.5 s
      r.onLacked(accepted(UUID1, order())); // an asked-for round that finds a second order waiting
      await flush();
      expect(orders.getOrder).toHaveBeenLastCalledWith(OID);
      // The new set is recorded in that round, with a count of 0: its next timer round is 3 s on (replacing the 9 s one), then twice 3 s.
      // Had the asked-for round not recorded it, the timer round would find a set it hadn't seen and wait 3 s again, not 6 s.
      await waitsOf([3000, 6000, 12_000]);
    });

    it('the orders waiting are told apart by which they are, not by how many: one leaving as another joins in the same round starts the wait again', async () => {
      const r = make(SLOW);
      orders.getOrder.mockResolvedValue({ kind: 'not-found' });
      r.onLacked(accepted(UUID2, order2())); // A, lacking
      await flush();
      await waitsOf([3000, 6000]); // count 2: the timer round due 12 s on would be followed by a wait of 24 s
      ledger.keys.set(OID2, UUID2);
      orders.getOrder.mockImplementation(async (id: string): Promise<OrderRead> => (id === OID2 ? { kind: 'ok', order: order2() } : { kind: 'not-found' }));
      r.onLacked(accepted(UUID1, order())); // B, lacking: asked for, so a round once the gap has passed, in which A is added and B is not found
      await pastGap();
      expect(orders.getOrder).toHaveBeenLastCalledWith(OID); // B was read after A
      expect(r.ready()).toBe(false); // B still waits
      // The set went from {A} to {B}: one order before and after, so a key made of the counts (`1|0`) sees no change and keeps the count of 2.
      // That would leave the 12 s timer in place (a request for 12 s doesn't replace an earlier timer) and the next round 10 s on, not 3 s.
      // So with the set told apart, the next timer round is 3 s after this round, then 6 s (a count of 1), not 12 s.
      await waitsOf([3000, 6000]);
    });

    describe('two changes to price that stay unpriced, one leaving and joining again while a round runs', () => {
      // A feed update of an order whose change waits (`grown`) is left to the round (`onUpdate` returns at once), so a comparison between
      // rounds only runs for an order that has left `grown`, and an order only leaves it in a round. This round is held, after A is priced
      // and before B is read, so that A's next update fails pricing again (it joins `grown` again, after B) while the round is in flight.
      // `compare` then looks at the set with `waitingDelay(false)` and schedules the wait it gives; `schedule` is spied on to see which.
      async function holdARoundBetweenTheTwo(r: OrderReconciler): Promise<{ schedule: MockInstance<(ms: number) => void>; release: () => Promise<void> }> {
        const BTICKER = 'TICK-2';
        ledger.keys.set(OID, UUID1);
        ledger.keys.set(OID2, UUID2);
        ledger.held.set(UUID1, committed({ orderKey: UUID1, orderId: OID }));
        ledger.held.set(UUID2, committed({ orderKey: UUID2, orderId: OID2, ticker: BTICKER }));
        const gate = deferred();
        let gated = false;
        ledger.getOrder.mockImplementation(async (key: string): Promise<CommittedOrder | undefined> => {
          if (key === UUID2 && gated) await gate.promise;
          return ledger.held.get(key);
        });
        let aPrices = false;
        feeOf.mockImplementation(async (ticker: string): Promise<MarketFee | undefined> => (ticker === TICKER && aPrices ? MARKET_FEE : undefined));
        await r.runNow();
        r.onUpdate(grownUpdate()); // A: raised, unpriced
        await flush();
        r.onUpdate({ ...grownUpdate(), orderId: OID2, clientOrderId: UUID2, ticker: BTICKER }); // B: the same, after A
        await flush();
        await waitsOf([3000, 6000]); // count 2 for the set {A, B}: the next timer round is 12 s on
        aPrices = true;
        gated = true;
        await tick(12_000); // the timer round: A is priced and leaves `grown`; B's read waits on the gate
        await flush();
        expect(recorded.flat().filter((s) => s.kind === 'amended')).toHaveLength(1); // A only
        expect(r.ready()).toBe(false);
        aPrices = false;
        const schedule = vi.spyOn(r as unknown as { schedule: (ms: number) => void }, 'schedule');
        r.onUpdate({ ...grownUpdate(), yesPrice: 4600 }); // A's next change: its fee can't be read now, so it joins `grown` again: {B, A}
        await flush();
        expect(schedule).toHaveBeenCalledTimes(1); // from `compare`; the round in flight has not ended
        return {
          schedule,
          release: async () => {
            gate.resolve();
            await flush();
          },
        };
      }

      it("a change to price found between rounds counts no round: the set is the same, so the wait stays the next doubling and doesn't go one further", async () => {
        const r = make(SLOW);
        const { schedule, release } = await holdARoundBetweenTheTwo(r);
        // The set is {A, B} as before, with a count of 2 (the rounds at 3 s and 6 s): the wait is 3000 * 2^2 = 12 s.
        // With `compare` calling `waitingDelay(true)` this one look would count a round of its own (3), and ask for 24 s.
        expect(schedule).toHaveBeenLastCalledWith(12_000);
        await release();
      });

      it('the changes are compared as a set, whatever order they joined in: A joining again after B is the same set, and the wait keeps its count', async () => {
        const r = make(SLOW);
        const { schedule, release } = await holdARoundBetweenTheTwo(r);
        // `grown` was [A, B] when the wait was last recorded and is [B, A] now. Sorted, both are `ORD-1,ORD-2` and the count of 2 stays, so
        // the wait is 12 s. Without `.sort()` the two strings differ, the set looks new, the count starts again and the wait is 3 s.
        expect(schedule.mock.calls[0]![0]).toBeGreaterThan(SLOW.waitingRetryMs);
        await release();
      });
    });
  });

  it('a round run by hand while the retry timer waits adds no second timer', async () => {
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE).mockResolvedValueOnce(FAILED_PAGE);
    const r = make();
    await r.runNow();
    expect(vi.getTimerCount()).toBe(1);
    await r.runNow();
    expect(vi.getTimerCount()).toBe(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    await tick(60_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('recheck', () => {
  it('after a success the check is due again: not ready at once, then the whole check runs again', async () => {
    const r = make();
    await r.runNow();
    expect(r.ready()).toBe(true);
    expect(lines).toEqual([CHECKED_0]);
    r.recheck();
    expect(r.ready()).toBe(false);
    await pastGap();
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(orders.historicalCutoff).toHaveBeenCalledTimes(2);
    expect(ledger.openOrders).toHaveBeenCalledTimes(2);
    expect(orders.getOrders.mock.calls[1]![0]).toStrictEqual({ minTs: MIN_TS, cursor: undefined, limit: 1000 });
    expect(lines).toEqual([CHECKED_0, CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a recheck that fails is tried again after retryMs', async () => {
    const r = make();
    await r.runNow();
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
    r.recheck();
    await pastGap();
    expect(r.ready()).toBe(false);
    expect(lines).toEqual([CHECKED_0, NOT_CHECKED]);
    expect(vi.getTimerCount()).toBe(1);
    await tick(60_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(r.ready()).toBe(true);
  });

  it('before the first round it runs the round at once (a ledger not ready is tried again after retryMs)', async () => {
    ledger.ready = false;
    const r = make();
    r.recheck();
    await flush();
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    ledger.ready = true;
    await tick(59_999);
    expect(orders.getOrders).not.toHaveBeenCalled();
    await tick(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('on a stopped reconciler it does nothing: the check stays done', async () => {
    const r = make();
    await r.runNow();
    r.stop();
    r.recheck();
    await flush();
    expect(r.ready()).toBe(true);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
  });

  it('a check in flight when it comes is stale: it says nothing and marks nothing, and another round runs once the gap has passed, once', async () => {
    const h1 = deferred<OrdersRead>();
    const h2 = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(h1.promise).mockReturnValueOnce(h2.promise);
    const r = make();
    const p1 = r.runNow();
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    r.recheck();
    r.recheck();
    r.recheck();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    h1.resolve(page([]));
    await p1;
    await flush();
    // the stale check wrote no line and left the check undone; the second round waits for the rest of the gap
    expect(lines).toEqual([]);
    expect(r.ready()).toBe(false);
    expect(ledger.openOrders).not.toHaveBeenCalled();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await pastGap();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(ledger.openOrders).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    h2.resolve(page([]));
    await r.runNow();
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(ledger.openOrders).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
  });

  it('runNow() after a stale round returns the rerun, not the finished round', async () => {
    const hold = deferred<OrdersRead>();
    const hold2 = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise).mockReturnValueOnce(hold2.promise);
    const r = make();
    const p1 = r.runNow();
    await flush();
    r.recheck();
    hold.resolve(page([]));
    await p1;
    await pastGap(); // the rerun has started and waits for its read
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    const p2 = r.runNow();
    expect(p2).not.toBe(p1);
    hold2.resolve(page([]));
    await p2;
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([CHECKED_0]);
  });

  it('stops being stale for a check begun after the recheck', async () => {
    const r = make();
    r.recheck();
    await flush();
    expect(lines).toEqual([CHECKED_0]);
    r.recheck();
    await pastGap();
    expect(lines).toEqual([CHECKED_0, CHECKED_0]);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
  });

  it('a recheck that comes while orders are being settled stops the old check after the order in hand', async () => {
    const hold = deferred<string | undefined>();
    ledger.keys.set(OID, UUID1);
    ledger.keys.set(OID2, UUID2);
    ledger.orderKeyFor.mockImplementationOnce(() => hold.promise);
    orders.getOrders.mockResolvedValueOnce(page([order(), order2()])).mockResolvedValueOnce(page([order(), order2()]));
    const r = make();
    const p = r.runNow();
    await flush();
    expect(ledger.orderKeyFor).toHaveBeenCalledTimes(1);
    r.recheck();
    hold.resolve(UUID1);
    await p;
    await pastGap();
    // the old check wrote the first order's step, never reached the second, and left the open orders alone
    const later = NOW + MIN_ROUND_GAP_MS;
    expect(recorded).toEqual([[accepted(UUID1)], [accepted(UUID1, order(), later)], [accepted(UUID2, order2(), later)]]);
    expect(ledger.orderKeyFor.mock.calls.map((c) => c[0])).toEqual([OID, OID, OID2]);
    expect(ledger.openOrders).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('a recheck that comes while the open orders are read: its failed read is not a failure, the next check decides', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })];
    const hold = deferred<OrderRead>();
    orders.getOrder.mockReturnValueOnce(hold.promise).mockResolvedValueOnce({ kind: 'not-found' });
    const r = make();
    const p = r.runNow();
    await flush();
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    r.recheck();
    hold.resolve({ kind: 'failed', code: 'unreadable' });
    await p;
    await pastGap();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(orders.getOrder).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a recheck that comes while the first of two open orders is read: the second is not read by the old check', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 }), committed({ orderKey: 'k3', orderId: 'ORD-3' })];
    const hold = deferred<OrderRead>();
    orders.getOrder.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    r.recheck();
    hold.resolve({ kind: 'not-found' });
    await p;
    await flush();
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
    expect(r.ready()).toBe(false);
    await pastGap();
    // the new check reads both
    expect(orders.getOrder.mock.calls.map((c) => c[0])).toEqual([OID2, OID2, 'ORD-3']);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('a stale check says nothing and adds none of the orders known to lack; the next check does', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    r.onLacked(accepted(UUID2, order2()));
    r.recheck();
    hold.resolve(page([]));
    await p;
    await flush();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    await pastGap();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledWith(OID2);
  });

  it('a stale check that read an open order still writes its step, and the stale check does not mark checked', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })];
    const hold = deferred<OrderRead>();
    orders.getOrder.mockReturnValueOnce(hold.promise).mockResolvedValueOnce({ kind: 'not-found' });
    const r = make();
    const p = r.runNow();
    await flush();
    r.recheck();
    hold.resolve({ kind: 'ok', order: order2({ status: 'canceled' }) });
    await p;
    expect(recorded).toEqual([[{ orderKey: UUID2, kind: 'canceled', atMs: NOW, count: 40, orderId: OID2 }]]);
    expect(lines).toEqual([]);
    expect(r.ready()).toBe(false);
    await pastGap();
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('a recheck followed by a stop: no round runs after the old one', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    r.recheck();
    r.stop();
    hold.resolve(page([]));
    await p;
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(r.ready()).toBe(false);
  });

  it('a recheck during a failed check: the failure is said, and the round that was asked for runs, with no extra timer', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    r.recheck();
    hold.resolve(FAILED_PAGE);
    await p;
    // only the timer for the rest of the gap, no retry timer
    expect(lines).toEqual([NOT_CHECKED]);
    expect(vi.getTimerCount()).toBe(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    await pastGap();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([NOT_CHECKED, CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the check', () => {
  it('reads Kalshi from a minute before local midnight in Unix seconds, limit 1000, then each next cursor until the empty one', async () => {
    orders.getOrders.mockResolvedValueOnce(page([], 'c1')).mockResolvedValueOnce(page([], 'c2')).mockResolvedValueOnce(page([], ''));
    const r = make();
    await r.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(orders.getOrders.mock.calls[0]![0]).toStrictEqual({ minTs: MIN_TS, cursor: undefined, limit: 1000 });
    expect(orders.getOrders.mock.calls[1]![0]).toStrictEqual({ minTs: MIN_TS, cursor: 'c1', limit: 1000 });
    expect(orders.getOrders.mock.calls[2]![0]).toStrictEqual({ minTs: MIN_TS, cursor: 'c2', limit: 1000 });
    expect(orders.historicalCutoff).toHaveBeenCalledTimes(1);
    expect(orders.getHistoricalOrders).not.toHaveBeenCalled();
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('asks for the local midnight of the check\'s own now, once', async () => {
    clock = NOW + 7;
    await make().runNow();
    expect(localMidnight).toHaveBeenCalledTimes(1);
    expect(localMidnight).toHaveBeenCalledWith(NOW + 7);
  });

  it('min_ts is the midnight in whole seconds rounded down, even when the milliseconds are .5 or more', async () => {
    const lateMidnight = 1_799_990_000_999;
    localMidnight.mockReturnValue(lateMidnight);
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: lateMidnight + 1 });
    await make().runNow();
    expect(orders.getOrders.mock.calls[0]![0]).toStrictEqual({ minTs: MIN_TS, cursor: undefined, limit: 1000 });
    expect(orders.getHistoricalOrders.mock.calls[0]![0]).toStrictEqual({ minTs: MIN_TS, cursor: undefined, limit: 1000 });
  });

  it('only the empty cursor ends a list', async () => {
    orders.getOrders.mockResolvedValueOnce(page([], 'x')).mockResolvedValueOnce(page([], ''));
    await make().runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
  });

  it('reads the orders of every page', async () => {
    ledger.keys.set(OID, UUID1);
    ledger.keys.set(OID2, UUID2);
    orders.getOrders.mockResolvedValueOnce(page([order()], 'c1')).mockResolvedValueOnce(page([order2({ status: 'canceled' })], ''));
    await make().runNow();
    expect(recorded).toEqual([[accepted(UUID1)], [{ orderKey: UUID2, kind: 'canceled', atMs: NOW, count: 40, orderId: OID2 }]]);
  });

  it('a failed page fails the check: no cutoff read, no orders settled, ready false', async () => {
    ledger.keys.set(OID, UUID1);
    orders.getOrders.mockResolvedValueOnce(page([order()], 'c1')).mockResolvedValueOnce(FAILED_PAGE);
    const r = make();
    await r.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(orders.historicalCutoff).not.toHaveBeenCalled();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.getOrder).not.toHaveBeenCalled();
    expect(ledger.openOrders).not.toHaveBeenCalled();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
  });

  it('a page with skipped orders fails the check, and its orders are not used', async () => {
    ledger.keys.set(OID, UUID1);
    orders.getOrders.mockResolvedValueOnce(page([order()], '', 1));
    const r = make();
    await r.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(orders.historicalCutoff).not.toHaveBeenCalled();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
  });

  it('a page with skipped orders fails the check even when it is a later page, or has a next cursor', async () => {
    orders.getOrders.mockResolvedValueOnce(page([], 'c1')).mockResolvedValueOnce(page([], '', 2));
    const r = make();
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
    r.stop();

    lines = [];
    orders.getOrders.mockReset();
    orders.getOrders.mockResolvedValueOnce(page([], 'c1', 1));
    const r2 = make();
    await r2.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r2.ready()).toBe(false);
  });

  it('a cursor that comes again fails the check at once', async () => {
    orders.getOrders.mockResolvedValueOnce(page([], 'c1')).mockResolvedValueOnce(page([], 'c1'));
    const r = make();
    await r.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(orders.historicalCutoff).not.toHaveBeenCalled();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
    r.stop();

    // a cursor that comes round again later
    lines = [];
    orders.getOrders.mockReset();
    orders.getOrders.mockResolvedValueOnce(page([], 'a')).mockResolvedValueOnce(page([], 'b')).mockResolvedValueOnce(page([], 'a'));
    const r2 = make();
    await r2.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r2.ready()).toBe(false);
  });

  it('more pages than maxPages fails the check; exactly maxPages is fine', async () => {
    orders.getOrders.mockImplementation(async (q) => page([], `more${q.cursor ?? ''}x`));
    const r = make({ maxPages: 3 });
    await r.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(orders.historicalCutoff).not.toHaveBeenCalled();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
    r.stop();

    lines = [];
    orders.getOrders.mockReset();
    orders.getOrders.mockResolvedValueOnce(page([], 'a')).mockResolvedValueOnce(page([], 'b')).mockResolvedValueOnce(page([], ''));
    const r2 = make({ maxPages: 3 });
    await r2.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([CHECKED_0]);
    expect(r2.ready()).toBe(true);
  });

  it('allows 200 pages by default and fails on a 201st', async () => {
    let n = 0;
    orders.getOrders.mockImplementation(async () => page([], ++n === 200 ? '' : `c${n}`));
    const r = make();
    await r.runNow();
    expect(n).toBe(200);
    expect(r.ready()).toBe(true);
    r.stop();

    n = 0;
    orders.getOrders.mockReset();
    orders.getOrders.mockImplementation(async () => page([], `c${++n}`));
    const r2 = make();
    await r2.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(200);
    expect(r2.ready()).toBe(false);
  });

  it('the historical cutoff failing fails the check: no historical read, no order settled', async () => {
    ledger.keys.set(OID, UUID1);
    orders.getOrders.mockResolvedValueOnce(page([order()]));
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    const r = make();
    await r.runNow();
    expect(orders.getHistoricalOrders).not.toHaveBeenCalled();
    expect(ledger.orderKeyFor).not.toHaveBeenCalled();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(ledger.openOrders).not.toHaveBeenCalled();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
  });

  it('a cutoff at or before midnight reads no historical orders', async () => {
    for (const cutoff of [MIDNIGHT, MIDNIGHT - 1, 0]) {
      orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: cutoff });
      const r = make();
      await r.runNow();
      expect(r.ready()).toBe(true);
      r.stop();
    }
    expect(orders.historicalCutoff).toHaveBeenCalledTimes(3);
    expect(orders.getHistoricalOrders).not.toHaveBeenCalled();
  });

  it('a cutoff after midnight reads the historical orders with the same min_ts, limit and paging', async () => {
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: MIDNIGHT + 1 });
    orders.getHistoricalOrders.mockResolvedValueOnce(page([], 'h1')).mockResolvedValueOnce(page([], 'h2')).mockResolvedValueOnce(page([], ''));
    const r = make();
    await r.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(orders.getHistoricalOrders).toHaveBeenCalledTimes(3);
    expect(orders.getHistoricalOrders.mock.calls[0]![0]).toStrictEqual({ minTs: MIN_TS, cursor: undefined, limit: 1000 });
    expect(orders.getHistoricalOrders.mock.calls[1]![0]).toStrictEqual({ minTs: MIN_TS, cursor: 'h1', limit: 1000 });
    expect(orders.getHistoricalOrders.mock.calls[2]![0]).toStrictEqual({ minTs: MIN_TS, cursor: 'h2', limit: 1000 });
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('the historical read comes after the live list and before any order is settled', async () => {
    ledger.keys.set(OID, UUID1);
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: MIDNIGHT + 1 });
    orders.getOrders.mockResolvedValueOnce(page([order()]));
    await make().runNow();
    const live = orders.getOrders.mock.invocationCallOrder[0]!;
    const cutoff = orders.historicalCutoff.mock.invocationCallOrder[0]!;
    const hist = orders.getHistoricalOrders.mock.invocationCallOrder[0]!;
    const settle = ledger.orderKeyFor.mock.invocationCallOrder[0]!;
    expect(live).toBeLessThan(cutoff);
    expect(cutoff).toBeLessThan(hist);
    expect(hist).toBeLessThan(settle);
  });

  it('a failed historical page, a skipped one, or too many pages fails the check, and no order is settled', async () => {
    orders.historicalCutoff.mockResolvedValue({ kind: 'ok', ordersUpdatedMs: MIDNIGHT + 1 });
    orders.getOrders.mockResolvedValue(page([order()]));
    ledger.keys.set(OID, UUID1);
    const bad: OrdersRead[] = [FAILED_PAGE, page([], '', 1)];
    for (const b of bad) {
      lines = [];
      orders.getHistoricalOrders.mockReset();
      orders.getHistoricalOrders.mockResolvedValueOnce(b);
      const r = make();
      await r.runNow();
      expect(lines).toEqual([NOT_CHECKED]);
      expect(r.ready()).toBe(false);
      expect(ledger.orderKeyFor).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
      r.stop();
    }
    lines = [];
    orders.getHistoricalOrders.mockReset();
    orders.getHistoricalOrders.mockImplementation(async (q) => page([], `more${q.cursor ?? ''}x`));
    const r = make({ maxPages: 2 });
    await r.runNow();
    expect(orders.getHistoricalOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
  });

  it('a historical cursor that comes again fails the check', async () => {
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: MIDNIGHT + 1 });
    orders.getHistoricalOrders.mockResolvedValueOnce(page([], 'h1')).mockResolvedValueOnce(page([], 'h1'));
    const r = make();
    await r.runNow();
    expect(orders.getHistoricalOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
  });

  it('the pages limit and the cursors count each list on its own', async () => {
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: MIDNIGHT + 1 });
    orders.getOrders.mockResolvedValueOnce(page([], 'a')).mockResolvedValueOnce(page([], ''));
    orders.getHistoricalOrders.mockResolvedValueOnce(page([], 'a')).mockResolvedValueOnce(page([], ''));
    const r = make({ maxPages: 2 });
    await r.runNow();
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('merges the live and historical lists by order ID (the historical read of an order wins)', async () => {
    ledger.keys.set(OID, UUID1);
    ledger.keys.set(OID2, UUID2);
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: MIDNIGHT + 1 });
    orders.getOrders.mockResolvedValueOnce(page([order({ status: 'resting' })]));
    orders.getHistoricalOrders.mockResolvedValueOnce(page([order({ status: 'canceled' }), order2({ status: 'executed' })]));
    await make().runNow();
    expect(ledger.orderKeyFor.mock.calls.map((c) => c[0])).toEqual([OID, OID2]);
    expect(recorded).toEqual([
      [{ orderKey: UUID1, kind: 'canceled', atMs: NOW, count: 40, orderId: OID }],
      [{ orderKey: UUID2, kind: 'executed', atMs: NOW, orderId: OID2 }],
    ]);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
  });

  it('a listed held order read at a higher price than the store counts records an amended step after the read step', async () => {
    ledger.keys.set(OID, UUID1); // held, counted at 4000 and 100
    orders.getOrders.mockResolvedValueOnce(page([order({ yesPrice: 6000 })]));
    const r = make();
    await r.runNow();
    const maxFee = maxOrderFee(ONE, 'bid', 6000, 100);
    expect(maxFee).toBeGreaterThan(0);
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([
      [accepted(UUID1)],
      [{ orderKey: UUID1, kind: 'amended', atMs: NOW, yesPrice: 6000, count: 100, maxCost: maxOrderCost('bid', 6000, 100), maxFee, localDate: `D${NOW}` }],
    ]);
    expect(recorded[1]![0]!.maxCost).toBe(600_000);
    expect(lines).toEqual(['ledger: an order changed on Kalshi is counted at its new maximum', CHECKED_0]); // the change is said while the order is settled, the checked line when the check ends
    expect(r.ready()).toBe(true);
  });

  it('a held ask read at a higher price than the store counts is amended at the largest price (10000 minus the largest paid), dated today', async () => {
    ledger.keys.set(OID, UUID1);
    ledger.held.set(UUID1, committed({ bookSide: 'ask', yesPrice: 6000, maxCost: 400_000 })); // paid 4000, counted 400000
    orders.getOrders.mockResolvedValueOnce(page([order({ bookSide: 'ask', yesPrice: 2000 })])); // paid 8000
    await make().runNow();
    const maxFee = maxOrderFee(ONE, 'ask', 2000, 100);
    expect(maxFee).toBeGreaterThan(0);
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toEqual([
      { orderKey: UUID1, kind: 'amended', atMs: NOW, yesPrice: 2000, count: 100, maxCost: maxOrderCost('ask', 2000, 100), maxFee, localDate: `D${NOW}` },
    ]);
    expect(recorded[1]![0]!.maxCost).toBe(800_000);
  });

  it("a held ask read below what the store saw at most is amended at the store's largest price, not the read's", async () => {
    ledger.keys.set(OID, UUID1);
    // the store saw it paid at 7000, but counts only 400000
    ledger.held.set(UUID1, committed({ bookSide: 'ask', yesPrice: 6000, maxCost: 400_000, largestPaid: 7000 }));
    orders.getOrders.mockResolvedValueOnce(page([order({ bookSide: 'ask', yesPrice: 5000 })])); // paid 5000
    await make().runNow();
    const maxFee = maxOrderFee(ONE, 'ask', 3000, 100);
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toEqual([
      { orderKey: UUID1, kind: 'amended', atMs: NOW, yesPrice: 3000, count: 100, maxCost: 700_000, maxFee, localDate: `D${NOW}` },
    ]);
  });

  it("an amended step is dated by the order's own day when that is later than today", async () => {
    ledger.keys.set(OID, UUID1);
    ledger.held.set(UUID1, committed({ localDate: 'E-later' }));
    orders.getOrders.mockResolvedValueOnce(page([order({ yesPrice: 6000 })]));
    await make().runNow();
    expect(recorded[1]![0]).toMatchObject({ kind: 'amended', localDate: 'E-later' });
  });

  it('settles every order of the list, in the list\'s order, before the open orders are read', async () => {
    ledger.keys.set(OID, UUID1);
    ledger.keys.set(OID2, UUID2);
    orders.getOrders.mockResolvedValueOnce(page([order(), order2()]));
    await make().runNow();
    expect(ledger.orderKeyFor.mock.calls.map((c) => c[0])).toEqual([OID, OID2]);
    expect(recorded).toEqual([[accepted(UUID1)], [accepted(UUID2, order2())]]);
    expect(ledger.openOrders.mock.invocationCallOrder[0]!).toBeGreaterThan(ledger.orderKeyFor.mock.invocationCallOrder[1]!);
  });

  it('one listed order whose settling throws does not stop the others, and fails the check at the end', async () => {
    ledger.keys.set(OID, UUID1);
    ledger.keys.set(OID2, UUID2);
    ledger.open = [committed({ orderKey: 'k3', orderId: 'ORD-3' })];
    orders.getOrders.mockResolvedValueOnce(page([order(), order2()])).mockResolvedValueOnce(page([order(), order2()]));
    ledger.orderKeyFor.mockRejectedValueOnce(new Error('boom'));
    orders.getOrder.mockResolvedValue({ kind: 'not-found' });
    const r = make();
    await r.runNow();
    expect(ledger.orderKeyFor.mock.calls.map((c) => c[0])).toEqual([OID, OID2]);
    expect(recorded).toEqual([[accepted(UUID2, order2())]]);
    expect(ledger.openOrders).toHaveBeenCalledTimes(1); // the open orders are still read
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await tick(60_000);
    expect(recorded).toEqual([[accepted(UUID2, order2())], [accepted(UUID1, order(), NOW + 60_000)], [accepted(UUID2, order2(), NOW + 60_000)]]);
    expect(lines).toEqual([NOT_CHECKED, CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a commit that throws something unexpected fails the check; the other orders are still settled', async () => {
    ledger.keys.set(OID2, UUID2);
    ledger.commitOrder.mockRejectedValueOnce(new Error('disk'));
    orders.getOrders.mockResolvedValueOnce(page([order(), order2()]));
    const r = make();
    await r.runNow();
    expect(ledger.commitOrder).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([[accepted(UUID2, order2())]]);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
  });

  it('says how many orders were added from elsewhere, and a held one counts for none', async () => {
    orders.getOrders.mockResolvedValueOnce(page([order(), order2()]));
    const r = make();
    await r.runNow();
    expect(lines).toEqual([checkedLine(2)]);
    expect(ledger.commits.map((c) => c.orderKey)).toEqual([UUID1, UUID2]);
    expect(recorded).toEqual([[accepted(UUID1)], [accepted(UUID2, order2())]]);
    expect(r.ready()).toBe(true);
    r.stop();

    // one held already, one added
    lines = [];
    ledger.commits = [];
    ledger.keys.set(OID, UUID1);
    orders.getOrders.mockResolvedValueOnce(page([order(), order2()]));
    const r2 = make();
    await r2.runNow();
    expect(ledger.commits.map((c) => c.orderKey)).toEqual([UUID2]);
    expect(lines).toEqual([checkedLine(1)]);
    r2.stop();

    // a commit the store answers 'repeat' to is held, not added
    lines = [];
    ledger.commits = [];
    ledger.keys.clear();
    ledger.commitResult = 'repeat';
    orders.getOrders.mockResolvedValueOnce(page([order()]));
    const r3 = make();
    await r3.runNow();
    expect(ledger.commits).toHaveLength(1);
    expect(lines).toEqual([CHECKED_0]);
  });

  it('an order the store lacks that is created before midnight is not counted, nor does it stop the check', async () => {
    orders.getOrders.mockResolvedValueOnce(page([order({ createdTimeMs: MIDNIGHT - 1 })]));
    const r = make();
    await r.runNow();
    expect(ledger.commitOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('works with the PC time zone and clock by default', async () => {
    orders.getOrders.mockResolvedValueOnce(page([order({ createdTimeMs: undefined })]));
    const r = new OrderReconciler({
      ledger,
      orders,
      steps: { record: (s) => void recorded.push([...s]), pending: () => 0 },
      feeOf,
      feedLive: () => true,
      log: (l) => void lines.push(l),
    });
    rec = r;
    await r.runNow();
    expect(orders.getOrders.mock.calls[0]![0]).toStrictEqual({ minTs: Math.floor(pcLocalMidnight(NOW) / 1000) - 60, cursor: undefined, limit: 1000 });
    expect(ledger.commits[0]).toMatchObject({ atMs: NOW, localDate: pcLocalDate(NOW) });
    expect(recorded).toEqual([[accepted(UUID1)]]);
    expect(lines).toEqual([checkedLine(1)]);
  });

  it('a failed check says so at most once every 10 minutes, and ready() stays false', async () => {
    orders.getOrders.mockResolvedValue(FAILED_PAGE);
    const r = make();
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    clock = NOW + 599_999;
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    clock = NOW + 600_000;
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED, NOT_CHECKED]);
    clock = NOW + 600_000 + 599_999;
    await r.runNow();
    expect(lines).toHaveLength(2);
    clock = NOW + 1_200_000;
    await r.runNow();
    expect(lines).toHaveLength(3);
    expect(r.ready()).toBe(false);
    expect(orders.getOrders).toHaveBeenCalledTimes(5);
  });

  it('the failed-check line is limited the same whatever failed', async () => {
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
    const r = make();
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    clock = NOW + 60_000;
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(orders.historicalCutoff).toHaveBeenCalledTimes(1);
    ledger.openOrders.mockRejectedValueOnce(new Error('boom'));
    clock = NOW + 120_000;
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(ledger.openOrders).toHaveBeenCalledTimes(1);
  });

  it('a clock that went backwards lets the failed-check line out again', async () => {
    orders.getOrders.mockResolvedValue(FAILED_PAGE);
    const r = make();
    await r.runNow();
    clock = NOW - 1;
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED, NOT_CHECKED]);
  });

  it('a failed check is tried again by the timer every retryMs and succeeds later', async () => {
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE).mockResolvedValueOnce(FAILED_PAGE);
    const r = make({ firstDelayMs: 10 });
    r.start();
    await tick(10);
    expect(lines).toEqual([NOT_CHECKED]);
    await tick(60_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([NOT_CHECKED]); // within 10 minutes: not repeated
    expect(r.ready()).toBe(false);
    await tick(60_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([NOT_CHECKED, CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the checked line is said again after a failure, and the failed line after a success is not hidden by it', async () => {
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
    const r = make();
    await r.runNow();
    await tick(60_000);
    expect(lines).toEqual([NOT_CHECKED, CHECKED_0]);
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
    r.recheck();
    await pastGap();
    expect(lines).toEqual([NOT_CHECKED, CHECKED_0]); // the failed line is still limited
    await tick(60_000);
    expect(lines).toEqual([NOT_CHECKED, CHECKED_0, CHECKED_0]);
  });
});

describe('the checked line and the time each order is settled at', () => {
  it('counts the orders known to lack after the check, an unpriced listed one included, apart from those added', async () => {
    feeOf.mockImplementation(async (t) => (t === TICKER ? undefined : MARKET_FEE));
    orders.getOrders.mockResolvedValueOnce(page([order(), order2({ ticker: 'TICK-2' })]));
    orders.getOrder.mockResolvedValue({ kind: 'ok', order: order() });
    const r = make();
    await r.runNow();
    expect(ledger.commits.map((c) => c.orderKey)).toEqual([UUID2]);
    expect(lines).toEqual([
      'ledger: an order placed elsewhere could not be priced (its fee is unknown); no new order goes until it is',
      "ledger: today's orders on Kalshi are checked (1 added from elsewhere, 1 still to add)",
    ]);
    expect(r.ready()).toBe(false);
  });

  it('counts an unpriced order alone: none added, one still to add', async () => {
    feeOf.mockResolvedValue(undefined);
    orders.getOrders.mockResolvedValueOnce(page([order()]));
    orders.getOrder.mockResolvedValue({ kind: 'ok', order: order() });
    await make().runNow();
    expect(lines).toContain("ledger: today's orders on Kalshi are checked (0 added from elsewhere, 1 still to add)");
  });

  it('counts an order that lacked before the check and is still lacking after it', async () => {
    const r = make();
    orders.getOrder.mockResolvedValue({ kind: 'not-found' });
    r.onLacked(accepted(UUID2, order2()));
    r.onLacked({ ...accepted(UUID2, order2()), orderId: 'ORD-3', orderKey: 'k3' });
    await flush();
    expect(lines.filter((l) => l.includes('are checked'))).toEqual([checkedLine(0, 2)]);
    expect(r.ready()).toBe(false);
  });

  it('a check that crosses local midnight between two orders dates each by its own settle time', async () => {
    const DAY = 86_400_000;
    const M1 = MIDNIGHT;
    const M2 = MIDNIGHT + DAY;
    clock = M2 - 1000;
    localMidnight.mockImplementation((ms) => (ms >= M2 ? M2 : M1));
    const largestSince = vi.fn((_since: number): ExactDecimal => ONE);
    feeOf.mockResolvedValue({ eventTicker: 'EVT-1', largestSince });
    const UUID3 = 'a1b2c3d4-0000-4000-8000-000000000003';
    const first = order({ createdTimeMs: M2 - 2000 });
    const second = order2({ createdTimeMs: M2 - 1500 });
    const third = order({ orderId: 'ORD-3', clientOrderId: UUID3, createdTimeMs: undefined });
    orders.getOrders.mockResolvedValueOnce(page([first, second, third]));
    // the first order's commit takes the clock past the second local midnight
    ledger.commitOrder.mockImplementationOnce(async (input) => {
      ledger.commits.push(input);
      clock = M2 + 1000;
      return 'committed';
    });
    const r = make();
    await r.runNow();
    // the list is read from the first midnight, the one in force when the check began
    expect(orders.getOrders.mock.calls[0]![0]).toStrictEqual({ minTs: Math.floor(M1 / 1000) - 60, cursor: undefined, limit: 1000 });
    // the first is the day's at its settle time; the second, settled after midnight, is not; the third has no creation time: dated by its settle time
    expect(ledger.commits.map((c) => c.orderKey)).toEqual([UUID1, UUID3]);
    expect(ledger.commits[0]).toMatchObject({ atMs: M2 - 2000, localDate: `D${M2 - 2000}` });
    expect(ledger.commits[1]).toMatchObject({ atMs: M2 + 1000, localDate: `D${M2 + 1000}` });
    expect(largestSince.mock.calls.map((c) => c[0])).toEqual([M2 - 2000, M2]);
    expect(lines).toEqual([checkedLine(2)]);
    expect(r.ready()).toBe(true);
  });
});

describe('the gap between asked-for rounds', () => {
  const GAP = 2000;

  async function checkedOnce(): Promise<OrderReconciler> {
    const r = make();
    await r.runNow();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    return r;
  }

  it.each([0, 1, 500, 1999])('a recheck %i ms after the last round started waits exactly the rest of the gap', async (elapsed) => {
    const r = await checkedOnce();
    await tick(elapsed);
    r.recheck();
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    await tick(GAP - elapsed - 1);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await tick(1);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([GAP, GAP + 1, 60_000])('a recheck %i ms after the last round started runs the round at once', async (elapsed) => {
    const r = await checkedOnce();
    await tick(elapsed);
    r.recheck();
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([CHECKED_0, CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the first round asked for runs at once, when none has started yet', async () => {
    const r = make();
    r.recheck();
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(true);
  });

  it('several rechecks within the gap give one round, after the rest of it', async () => {
    const r = await checkedOnce();
    await tick(100);
    r.recheck();
    r.recheck();
    expect(vi.getTimerCount()).toBe(1);
    await tick(500);
    r.recheck();
    expect(vi.getTimerCount()).toBe(1);
    await tick(1399);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1); // 1,999 ms after the last start
    await tick(1);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([CHECKED_0, CHECKED_0]);
    await tick(600_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a step for an order the store lacks waits for the same gap, and shares the round with a recheck', async () => {
    const r = await checkedOnce();
    await tick(500);
    r.onLacked(accepted(UUID2, order2()));
    r.recheck();
    expect(vi.getTimerCount()).toBe(1);
    await tick(1499);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).not.toHaveBeenCalled();
    await tick(1);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledWith(OID2);
  });

  it('a step for an order the store lacks runs the round at once after the gap', async () => {
    const r = await checkedOnce();
    await tick(GAP);
    r.onLacked(accepted(UUID2, order2()));
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(orders.getOrders).toHaveBeenCalledTimes(1); // the check is done: only the order known to lack is read
  });

  it('a round asked for while one is in flight is remembered even while the timer for the rest of the gap waits', async () => {
    const r = await checkedOnce();
    await tick(500);
    r.recheck();
    expect(vi.getTimerCount()).toBe(1);
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const p = r.runNow(); // by hand, while that timer waits
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    r.recheck(); // the round in flight is now stale, and another is wanted
    hold.resolve(page([]));
    await p;
    // the wanted round was remembered, so no retry timer is added to the one waiting for the gap
    expect(vi.getTimerCount()).toBe(1);
    await tick(1500);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([CHECKED_0, CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('after the timer for the rest of the gap has fired, a round asked for later is not held back', async () => {
    const r = await checkedOnce();
    await tick(500);
    r.recheck();
    await tick(1500);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    await tick(10_000);
    r.recheck();
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([CHECKED_0, CHECKED_0, CHECKED_0]);
    r.recheck(); // within the gap again: waits again
    expect(vi.getTimerCount()).toBe(1);
  });

  it('a clock that went backwards runs the round at once', async () => {
    const r = await checkedOnce();
    clock = NOW - 1;
    r.recheck();
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(r.ready()).toBe(true);
  });

  it('the gap is counted from the start of the last round, not its end', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    await tick(10_000);
    hold.resolve(page([]));
    await p;
    r.recheck(); // 10 s after the start of the round that has just ended
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
  });

  it('stop() clears the timer waiting for the rest of the gap: no round runs', async () => {
    const r = await checkedOnce();
    await tick(500);
    r.recheck();
    expect(vi.getTimerCount()).toBe(1);
    r.stop();
    expect(vi.getTimerCount()).toBe(0);
    await tick(600_000);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    r.recheck();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a recheck within the gap and a stop right after it do not leave a round for later', async () => {
    const r = await checkedOnce();
    r.recheck();
    r.stop();
    await pastGap();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(r.ready()).toBe(false);
  });

  it('a rerun after a round in flight that took less than the gap waits for the rest of it', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    await tick(500);
    r.recheck();
    expect(vi.getTimerCount()).toBe(0);
    hold.resolve(page([]));
    await p;
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await tick(1499);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    await tick(1);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a rerun after a round in flight that took the gap or longer runs at once', async () => {
    for (const took of [GAP, GAP + 1, 30_000]) {
      lines = [];
      orders.getOrders.mockReset();
      orders.getOrders.mockImplementation(async () => page([]));
      const hold = deferred<OrdersRead>();
      orders.getOrders.mockReturnValueOnce(hold.promise);
      const r = make();
      const p = r.runNow();
      await flush();
      await tick(took);
      r.recheck();
      hold.resolve(page([]));
      await p;
      expect(vi.getTimerCount()).toBe(0);
      await flush();
      expect(orders.getOrders).toHaveBeenCalledTimes(2);
      expect(lines).toEqual([CHECKED_0]);
      expect(r.ready()).toBe(true);
      r.stop();
    }
  });

  it('a rerun after a round that took one millisecond less than the gap waits one millisecond', async () => {
    const hold = deferred<OrdersRead>();
    orders.getOrders.mockReturnValueOnce(hold.promise);
    const r = make();
    const p = r.runNow();
    await flush();
    await tick(GAP - 1);
    r.recheck();
    hold.resolve(page([]));
    await p;
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await tick(1);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
  });

  it('runNow() called directly and the timed rounds are not held back by the gap', async () => {
    orders.getOrders.mockResolvedValueOnce(FAILED_PAGE);
    const r = make({ retryMs: 100 });
    await r.runNow();
    expect(vi.getTimerCount()).toBe(1);
    await tick(100); // the retry round starts 100 ms after the last one
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(r.ready()).toBe(true);
    expect(ledger.isReady).toHaveBeenCalledTimes(2);
    await r.runNow(); // by hand, at once after the last round started
    expect(ledger.isReady).toHaveBeenCalledTimes(3);
  });
});

describe("the store's open orders the list does not name", () => {
  it('reads each by its Kalshi order ID and records what Kalshi reports under the held key', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })];
    orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order2({ status: 'canceled' }) });
    const r = make();
    await r.runNow();
    expect(ledger.openOrders).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).toHaveBeenCalledWith(OID2);
    expect(recorded).toEqual([[{ orderKey: UUID2, kind: 'canceled', atMs: NOW, count: 40, orderId: OID2 }]]);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('an open order read at a higher price than the store counts records an amended step after the read step, re-priced with the fee from its commit', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })]; // counted at 4000 and 100
    ledger.held.set(UUID2, ledger.open[0]!); // the store is read again to compare (KaDesk's decision 28)
    orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order2({ yesPrice: 6000 }) });
    const r = make();
    await r.runNow();
    const maxFee = maxOrderFee(ONE, 'bid', 6000, 100);
    expect(maxFee).toBeGreaterThan(0);
    expect(recorded).toEqual([
      [accepted(UUID2, order2())],
      [{ orderKey: UUID2, kind: 'amended', atMs: NOW, yesPrice: 6000, count: 100, maxCost: maxOrderCost('bid', 6000, 100), maxFee, localDate: `D${NOW}` }],
    ]);
    expect(recorded[1]![0]!.maxCost).toBe(600_000);
    expect(lines).toEqual(['ledger: an order changed on Kalshi is counted at its new maximum', CHECKED_0]); // the change is said while the order is settled, the checked line when the check ends
    expect(r.ready()).toBe(true);
  });

  it('records under the held key even when the order read has another client_order_id, at the time of the check', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })];
    clock = NOW + 5;
    orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order2({ clientOrderId: 'other', status: 'executed' }) });
    await make().runNow();
    expect(recorded).toEqual([[{ orderKey: UUID2, kind: 'executed', atMs: NOW + 5, orderId: OID2 }]]);
  });

  it('a not-found read leaves it alone and the check still succeeds', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })];
    orders.getOrder.mockResolvedValueOnce({ kind: 'not-found' });
    const r = make();
    await r.runNow();
    expect(orders.getOrder).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a failed read fails the check: ready() false, no checked line, tried again', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })];
    orders.getOrder.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    const r = make();
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    orders.getOrder.mockResolvedValueOnce({ kind: 'not-found' });
    await tick(60_000);
    expect(orders.getOrders).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([NOT_CHECKED, CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('a read that throws fails the check', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 })];
    orders.getOrder.mockRejectedValueOnce(new Error('boom'));
    const r = make();
    await r.runNow();
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('a read that throws does not stop the others being read, and their steps are written; the check fails at the end', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: OID2 }), committed({ orderKey: 'k3', orderId: 'ORD-3' })];
    orders.getOrder.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ kind: 'ok', order: order({ orderId: 'ORD-3', status: 'canceled' }) });
    const r = make();
    await r.runNow();
    expect(orders.getOrder.mock.calls.map((c) => c[0])).toEqual([OID2, 'ORD-3']);
    expect(recorded).toEqual([[{ orderKey: 'k3', kind: 'canceled', atMs: NOW, count: 40, orderId: 'ORD-3' }]]);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('a failed read does not stop the others being read, and their steps are written', async () => {
    ledger.open = [committed({ orderKey: UUID1, orderId: OID }), committed({ orderKey: UUID2, orderId: OID2 })];
    orders.getOrder.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' }).mockResolvedValueOnce({ kind: 'ok', order: order2({ status: 'canceled' }) });
    const r = make();
    await r.runNow();
    expect(orders.getOrder.mock.calls.map((c) => c[0])).toEqual([OID, OID2]);
    expect(recorded).toEqual([[{ orderKey: UUID2, kind: 'canceled', atMs: NOW, count: 40, orderId: OID2 }]]);
    expect(lines).toEqual([NOT_CHECKED]);
    expect(r.ready()).toBe(false);
  });

  it('an open order without a Kalshi order ID is not read', async () => {
    ledger.open = [committed({ orderKey: UUID2, orderId: undefined, state: 'committed' })];
    const r = make();
    await r.runNow();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(lines).toEqual([CHECKED_0]);
    expect(r.ready()).toBe(true);
  });

  it('an open order the list names is not read again', async () => {
    ledger.open = [committed()];
    ledger.keys.set(OID, UUID1);
    orders.getOrders.mockResolvedValueOnce(page([order()]));
    await make().runNow();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[accepted(UUID1)]]);
  });

  it('one the historical list names is not read again either', async () => {
    ledger.open = [committed()];
    ledger.keys.set(OID, UUID1);
    orders.historicalCutoff.mockResolvedValueOnce({ kind: 'ok', ordersUpdatedMs: MIDNIGHT + 1 });
    orders.getHistoricalOrders.mockResolvedValueOnce(page([order({ status: 'executed' })]));
    await make().runNow();
    expect(orders.getOrder).not.toHaveBeenCalled();
    expect(recorded).toEqual([[{ orderKey: UUID1, kind: 'executed', atMs: NOW, orderId: OID }]]);
  });

  it('reads only the unnamed ones, one after another, in the store\'s order', async () => {
    ledger.open = [
      committed({ orderKey: UUID1, orderId: OID }),
      committed({ orderKey: UUID2, orderId: OID2 }),
      committed({ orderKey: 'k3', orderId: 'ORD-3' }),
    ];
    ledger.keys.set(OID, UUID1);
    orders.getOrders.mockResolvedValueOnce(page([order()]));
    orders.getOrder.mockImplementation(async (id) => ({ kind: 'ok', order: order({ orderId: id, status: 'canceled' }) }));
    await make().runNow();
    expect(orders.getOrder.mock.calls.map((c) => c[0])).toEqual([OID2, 'ORD-3']);
    expect(recorded).toEqual([
      [accepted(UUID1)],
      [{ orderKey: UUID2, kind: 'canceled', atMs: NOW, count: 40, orderId: OID2 }],
      [{ orderKey: 'k3', kind: 'canceled', atMs: NOW, count: 40, orderId: 'ORD-3' }],
    ]);
  });

  it('the open orders are not asked for again after the check has succeeded', async () => {
    const r = make();
    await r.runNow();
    await r.runNow();
    expect(ledger.openOrders).toHaveBeenCalledTimes(1);
    expect(orders.getOrder).not.toHaveBeenCalled();
  });
});

describe('pcLocalDate and pcLocalMidnight', () => {
  const instants = [
    new Date(2026, 0, 5, 23, 59, 59, 999).getTime(),
    new Date(2026, 2, 4, 0, 0, 0, 0).getTime(),
    new Date(2026, 5, 15, 13, 45, 12, 345).getTime(),
    new Date(2026, 10, 1, 12, 0, 0, 0).getTime(),
    new Date(2026, 11, 31, 0, 0, 0, 1).getTime(),
    NOW,
    0,
  ];

  it("formats the PC's local date as YYYY-MM-DD, padded", () => {
    expect(pcLocalDate(new Date(2026, 0, 5, 23, 59, 59, 999).getTime())).toBe('2026-01-05');
    expect(pcLocalDate(new Date(2026, 2, 4, 0, 0, 0, 0).getTime())).toBe('2026-03-04');
    expect(pcLocalDate(new Date(2026, 11, 31, 12).getTime())).toBe('2026-12-31');
    expect(pcLocalDate(new Date(2026, 8, 30, 12).getTime())).toBe('2026-09-30');
    for (const t of instants) expect(pcLocalDate(t)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('pads a short year to four digits', () => {
    const d = new Date(2000, 5, 15, 12);
    d.setFullYear(99);
    expect(pcLocalDate(d.getTime())).toBe('0099-06-15');
  });

  it('the local midnight is the start of that local day', () => {
    expect(pcLocalMidnight(new Date(2026, 5, 15, 13, 45, 12, 345).getTime())).toBe(new Date(2026, 5, 15).getTime());
    expect(pcLocalMidnight(new Date(2026, 5, 15, 0, 0, 0, 0).getTime())).toBe(new Date(2026, 5, 15).getTime());
    expect(pcLocalMidnight(new Date(2026, 5, 15, 23, 59, 59, 999).getTime())).toBe(new Date(2026, 5, 15).getTime());
    expect(pcLocalMidnight(new Date(2026, 0, 1, 12).getTime())).toBe(new Date(2026, 0, 1).getTime());
    expect(pcLocalMidnight(new Date(2026, 11, 31, 12).getTime())).toBe(new Date(2026, 11, 31).getTime());
  });

  it('the midnight is at or before the instant, within a day, and has the same local date', () => {
    for (const t of instants) {
      const m = pcLocalMidnight(t);
      expect(m).toBeLessThanOrEqual(t);
      expect(t - m).toBeLessThan(25 * 3_600_000);
      expect(pcLocalDate(m)).toBe(pcLocalDate(t));
      expect(pcLocalMidnight(m)).toBe(m);
      expect(pcLocalDate(m - 1)).not.toBe(pcLocalDate(t));
    }
  });
});
