/**
 * The order lookup's tests, step 9d-i, KaDesk's decision 45 points 2 to 4: lookUpOnKalshi (the clock, the timestamp, the paged reads, the verdict) and
 * createOrderLookup (the driver: which orders, the passes, the handlers, the lines, stop). Every dependency is a fake.
 */
import { describe, expect, it, vi } from 'vitest';
import type { CutoffRead, KalshiOrder, OrderClient, OrdersRead } from '../kalshi/orders';
import type { CommittedOrder } from '../ledger/types';
import {
  CAUGHT_UP_MARGIN_MS,
  CREATE_LONGEST_MS,
  createOrderLookup,
  LIST_FROM_BEFORE_COMMIT_MS,
  LOOKUP_AFTER_UNKNOWN_MS,
  LOOKUP_EVERY_MS,
  LOOKUP_PAGES,
  LOOKUP_PAGE_SIZE,
  lookUpOnKalshi,
  MAX_OFFSET_MS,
  UNSETTLED_LINE_EVERY_MS,
  type KalshiLookupDeps,
  type LookupTarget,
  type OrderLookupOptions,
} from './order-lookup';

const L = {
  neverSent: 'order lookup: an order this run committed but never sent is ended as not sent',
  found: 'order lookup: an order whose outcome was unknown is on Kalshi',
  absent: 'order lookup: an order whose outcome was unknown is not on Kalshi',
  handlerFailed: 'order lookup: an order could not be settled; it is looked up again',
  openFailed: 'order lookup: the open orders could not be read; trying again',
  /** F10: the line with its reasons, e.g. `unsettled(2, 'held 1, behind 1')`. */
  unsettled: (n: number, reasons: string) => `order lookup: ${n} order(s) not settled yet (${reasons}); looked up again in 10 s`,
};
const isUnsettledLine = (l: string) => l.includes('not settled yet');

const KEY = 'key-secret-1';
const TICKER = 'KXTEST-SECRET';
const COMMITTED_AT = 1_000_000;
const STATE_AT = 1_100_000;
const OFFSET = 500;

const okPage = (orders: KalshiOrder[] = [], cursor = '', skipped = 0): OrdersRead => ({ kind: 'ok', orders, cursor, skipped });
const failedPage: OrdersRead = { kind: 'failed', code: 'unreadable' };
const ko = (clientOrderId: string, orderId: string, ticker = TICKER): KalshiOrder => ({
  orderId,
  clientOrderId,
  ticker,
  bookSide: 'bid',
  status: 'resting',
  yesPrice: 5000,
  fillCount: 0,
  remainingCount: 100,
  initialCount: 100,
});
const target = (over: Partial<LookupTarget> = {}): LookupTarget => ({
  orderKey: KEY,
  ticker: TICKER,
  state: 'unknown',
  committedAtMs: COMMITTED_AT,
  stateAtMs: STATE_AT,
  subaccount: 0,
  ...over,
});

function makeDeps() {
  const orders = {
    getOrders: vi.fn<OrderClient['getOrders']>(async () => okPage()),
    getHistoricalOrders: vi.fn<OrderClient['getHistoricalOrders']>(async () => okPage()),
    historicalCutoff: vi.fn<OrderClient['historicalCutoff']>(async (): Promise<CutoffRead> => ({ kind: 'ok', ordersUpdatedMs: 0 })),
  };
  const userDataTimestamp = vi.fn<() => Promise<number>>(async () => 2_000_000);
  const offsetMs = vi.fn<() => number | undefined>(() => OFFSET);
  const deps: KalshiLookupDeps = { orders, userDataTimestamp, offsetMs };
  return { orders, userDataTimestamp, offsetMs, deps };
}

/** Answers the calls in turn with these cursors (empty pages), and counts them. */
const pagesWithCursors = (cursors: string[]) => {
  let i = 0;
  return async (): Promise<OrdersRead> => okPage([], cursors[i++] ?? '');
};

describe('the constants', () => {
  it('are the spec values', () => {
    expect(LOOKUP_AFTER_UNKNOWN_MS).toBe(2_000);
    expect(LOOKUP_EVERY_MS).toBe(10_000);
    expect(CAUGHT_UP_MARGIN_MS).toBe(2_000);
    expect(LIST_FROM_BEFORE_COMMIT_MS).toBe(600_000);
    expect(MAX_OFFSET_MS).toBe(5_000);
    expect(CREATE_LONGEST_MS).toBe(30_000);
    expect(LOOKUP_PAGES).toBe(5);
    expect(LOOKUP_PAGE_SIZE).toBe(1000);
    expect(UNSETTLED_LINE_EVERY_MS).toBe(60_000);
  });
});

describe('lookUpOnKalshi: the clock', () => {
  it.each([
    ['undefined', () => undefined],
    ['NaN', () => NaN],
    ['Infinity', () => Infinity],
    ['not a number', () => 'x' as unknown as number],
    [
      'a throw',
      () => {
        throw new Error('no clock');
      },
    ],
  ])('is unsettled as clock-unknown when the offset is %s, and nothing is read', async (_n, offset) => {
    const d = makeDeps();
    d.offsetMs.mockImplementation(offset);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'clock-unknown' });
    expect(d.userDataTimestamp).not.toHaveBeenCalled();
    expect(d.orders.getOrders).not.toHaveBeenCalled();
  });

  it('accepts an offset of 0', async () => {
    const d = makeDeps();
    d.offsetMs.mockReturnValue(0);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
  });

  it.each([MAX_OFFSET_MS, -MAX_OFFSET_MS])('accepts an offset of %s (the bound)', async (offset) => {
    const d = makeDeps();
    d.offsetMs.mockReturnValue(offset);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
    expect(d.orders.getOrders).toHaveBeenCalledTimes(1);
  });

  it.each([MAX_OFFSET_MS + 1, -MAX_OFFSET_MS - 1, 60_000, -60_000])('is unsettled as clock-unknown when the offset is %s (past the bound), and nothing is read', async (offset) => {
    const d = makeDeps();
    d.offsetMs.mockReturnValue(offset);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'clock-unknown' });
    expect(d.userDataTimestamp).not.toHaveBeenCalled();
    expect(d.orders.getOrders).not.toHaveBeenCalled();
  });
});

describe('lookUpOnKalshi: a moment or a start that is not finite', () => {
  it.each([
    ['stateAtMs is NaN', { stateAtMs: NaN }],
    ['stateAtMs is Infinity', { stateAtMs: Infinity }],
    ['a committed order\'s committedAtMs is NaN', { state: 'committed' as const, committedAtMs: NaN }],
    ['committedAtMs is NaN (the list\'s start)', { committedAtMs: NaN }],
    ['committedAtMs is Infinity (the list\'s start)', { committedAtMs: Infinity }],
  ])('is unsettled as clock-unknown, and nothing is read, when %s', async (_n, over) => {
    const d = makeDeps();
    expect(await lookUpOnKalshi(d.deps, target(over))).toEqual({ kind: 'unsettled', reason: 'clock-unknown' });
    expect(d.userDataTimestamp).not.toHaveBeenCalled();
    expect(d.orders.getOrders).not.toHaveBeenCalled();
  });
});

describe('lookUpOnKalshi: the timestamp', () => {
  it('is unsettled as timestamp-failed when it rejects', async () => {
    const d = makeDeps();
    d.userDataTimestamp.mockRejectedValue(new Error('down'));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'timestamp-failed' });
    expect(d.orders.getOrders).not.toHaveBeenCalled();
  });

  it('is unsettled as timestamp-failed when it throws', async () => {
    const d = makeDeps();
    d.userDataTimestamp.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'timestamp-failed' });
  });

  it.each([NaN, Infinity, 'soon' as unknown as number, undefined as unknown as number])('is unsettled as timestamp-failed for the value %s', async (value) => {
    const d = makeDeps();
    d.userDataTimestamp.mockResolvedValue(value);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'timestamp-failed' });
  });

  it('is behind one millisecond before the margin, for an unknown outcome (stateAtMs + offset + margin)', async () => {
    const d = makeDeps();
    d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS - 1);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'behind' });
    expect(d.orders.getOrders).not.toHaveBeenCalled();
  });

  it('settles exactly at the margin, for an unknown outcome', async () => {
    const d = makeDeps();
    d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
    expect(d.orders.getOrders).toHaveBeenCalledTimes(1);
  });

  it('takes the moment of an unknown outcome from stateAtMs, not committedAtMs', async () => {
    const d = makeDeps();
    // Behind stateAtMs's moment but far past committedAtMs + CREATE_LONGEST_MS.
    d.userDataTimestamp.mockResolvedValue(COMMITTED_AT + CREATE_LONGEST_MS + OFFSET + CAUGHT_UP_MARGIN_MS + 10);
    expect(await lookUpOnKalshi(d.deps, target({ state: 'unknown' }))).toEqual({ kind: 'unsettled', reason: 'behind' });
  });

  it('is behind one millisecond before the margin, for a committed order (committedAtMs + 30 s + offset + margin)', async () => {
    const d = makeDeps();
    const edge = COMMITTED_AT + CREATE_LONGEST_MS + OFFSET + CAUGHT_UP_MARGIN_MS;
    d.userDataTimestamp.mockResolvedValue(edge - 1);
    expect(await lookUpOnKalshi(d.deps, target({ state: 'committed', stateAtMs: COMMITTED_AT }))).toEqual({ kind: 'unsettled', reason: 'behind' });
  });

  it('settles exactly at the margin, for a committed order', async () => {
    const d = makeDeps();
    d.userDataTimestamp.mockResolvedValue(COMMITTED_AT + CREATE_LONGEST_MS + OFFSET + CAUGHT_UP_MARGIN_MS);
    expect(await lookUpOnKalshi(d.deps, target({ state: 'committed', stateAtMs: COMMITTED_AT }))).toEqual({ kind: 'absent' });
  });

  it('takes the moment of a committed order from committedAtMs, not stateAtMs', async () => {
    const d = makeDeps();
    // stateAtMs is late; the committed moment is early, so a timestamp past the committed edge settles.
    d.userDataTimestamp.mockResolvedValue(COMMITTED_AT + CREATE_LONGEST_MS + OFFSET + CAUGHT_UP_MARGIN_MS);
    expect(await lookUpOnKalshi(d.deps, target({ state: 'committed', stateAtMs: 9_000_000 }))).toEqual({ kind: 'absent' });
  });

  describe('with notBeforeMs (the third parameter)', () => {
    it('moves the moment to notBeforeMs when that is later: behind one millisecond before notBeforeMs + offset + margin', async () => {
      const d = makeDeps();
      d.userDataTimestamp.mockResolvedValue(3_000_000 + OFFSET + CAUGHT_UP_MARGIN_MS - 1);
      expect(await lookUpOnKalshi(d.deps, target(), 3_000_000)).toEqual({ kind: 'unsettled', reason: 'behind' });
      expect(d.orders.getOrders).not.toHaveBeenCalled();
    });

    it('settles exactly at notBeforeMs + offset + margin', async () => {
      const d = makeDeps();
      d.userDataTimestamp.mockResolvedValue(3_000_000 + OFFSET + CAUGHT_UP_MARGIN_MS);
      expect(await lookUpOnKalshi(d.deps, target(), 3_000_000)).toEqual({ kind: 'absent' });
    });

    it('applies to a committed order too', async () => {
      const d = makeDeps();
      d.userDataTimestamp.mockResolvedValue(3_000_000 + OFFSET + CAUGHT_UP_MARGIN_MS - 1);
      expect(await lookUpOnKalshi(d.deps, target({ state: 'committed', stateAtMs: COMMITTED_AT }), 3_000_000)).toEqual({ kind: 'unsettled', reason: 'behind' });
    });

    it('changes nothing when it is earlier than the moment', async () => {
      const d = makeDeps();
      d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS - 1);
      expect(await lookUpOnKalshi(d.deps, target(), 10)).toEqual({ kind: 'unsettled', reason: 'behind' });
      d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS);
      expect(await lookUpOnKalshi(d.deps, target(), 10)).toEqual({ kind: 'absent' });
    });

    it.each([
      ['undefined', undefined],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
      ['not a number', 'soon' as unknown as number],
    ])('is ignored when it is %s', async (_n, notBefore) => {
      const d = makeDeps();
      // 2_000_000 is far past STATE_AT's edge, and far before 1e15: a used Infinity would make this behind.
      expect(await lookUpOnKalshi(d.deps, target(), notBefore)).toEqual({ kind: 'absent' });
    });
  });
});

describe('lookUpOnKalshi: the list query', () => {
  it('asks for the ticker, minTs in whole seconds 10 minutes before the commit in Kalshi\'s clock, a full page, subaccount 0, no cursor and no status', async () => {
    const d = makeDeps();
    await lookUpOnKalshi(d.deps, target());
    // fromMs = 1_000_000 + 500 - 600_000 = 400_500 ms, so 400 s.
    expect(d.orders.getOrders).toHaveBeenCalledTimes(1);
    const q = d.orders.getOrders.mock.calls[0]![0];
    expect(q).toMatchObject({ ticker: TICKER, minTs: 400, limit: LOOKUP_PAGE_SIZE, subaccount: 0 });
    expect(q.cursor).toBeUndefined();
    expect(q).not.toHaveProperty('status');
  });

  it('floors minTs to whole seconds', async () => {
    const d = makeDeps();
    d.offsetMs.mockReturnValue(999);
    await lookUpOnKalshi(d.deps, target({ committedAtMs: 1_000_000 }));
    // 1_000_000 + 999 - 600_000 = 400_999 ms.
    expect(d.orders.getOrders.mock.calls[0]![0].minTs).toBe(400);
  });

  it('starts 10 minutes (600 s) before the commit, so a PC clock stepped since moves it by as much', async () => {
    const d = makeDeps();
    d.offsetMs.mockReturnValue(0);
    // Kalshi caught up with this later commit, so the list is read.
    d.userDataTimestamp.mockResolvedValue(2_000_000 + CAUGHT_UP_MARGIN_MS);
    await lookUpOnKalshi(d.deps, target({ committedAtMs: 2_000_000, stateAtMs: 2_000_000 }));
    expect(d.orders.getOrders.mock.calls[0]![0].minTs).toBe(2_000_000 / 1000 - 600);
  });

  it('uses a negative offset', async () => {
    const d = makeDeps();
    d.offsetMs.mockReturnValue(-3_000);
    await lookUpOnKalshi(d.deps, target());
    // 1_000_000 - 3_000 - 600_000 = 397_000 ms.
    expect(d.orders.getOrders.mock.calls[0]![0].minTs).toBe(397);
  });

  it('never goes below 0', async () => {
    const d = makeDeps();
    d.offsetMs.mockReturnValue(0);
    await lookUpOnKalshi(d.deps, target({ committedAtMs: 10_000, stateAtMs: 10_000 }));
    expect(d.orders.getOrders.mock.calls[0]![0].minTs).toBe(0);
  });
});

describe('lookUpOnKalshi: paging the list', () => {
  it('follows the cursor until it is empty, the first page without one', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockImplementation(pagesWithCursors(['c1', 'c2', '']));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
    expect(d.orders.getOrders.mock.calls.map((c) => c[0].cursor)).toEqual([undefined, 'c1', 'c2']);
  });

  it('finds a match on a later page', async () => {
    const d = makeDeps();
    const hit = ko(KEY, 'O9');
    d.orders.getOrders.mockResolvedValueOnce(okPage([ko('other', 'O1')], 'c1')).mockResolvedValueOnce(okPage([hit], ''));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'found', order: hit });
  });

  it('allows 5 pages', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockImplementation(pagesWithCursors(['c1', 'c2', 'c3', 'c4', '']));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
    expect(d.orders.getOrders).toHaveBeenCalledTimes(5);
  });

  it('is too-many-pages when a 6th would be needed, and does not read it', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockImplementation(pagesWithCursors(['c1', 'c2', 'c3', 'c4', 'c5', 'c6']));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'too-many-pages' });
    expect(d.orders.getOrders).toHaveBeenCalledTimes(5);
    expect(d.orders.historicalCutoff).not.toHaveBeenCalled();
  });

  it('is read-failed when the first page failed', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValue(failedPage);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
  });

  it('is read-failed when a later page failed', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValueOnce(okPage([], 'c1')).mockResolvedValueOnce(failedPage);
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
  });

  it('is read-failed when a page read throws', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
  });

  it('is read-failed when a page read rejects', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockRejectedValue(new Error('down'));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
  });

  it('is skipped when the first page skipped an order', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValue(okPage([], '', 1));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'skipped' });
  });

  it('is skipped when a later page skipped an order', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValueOnce(okPage([], 'c1', 0)).mockResolvedValueOnce(okPage([], '', 2));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'skipped' });
  });
});

describe('lookUpOnKalshi: the historical read', () => {
  const cutoff = (ordersUpdatedMs: number): CutoffRead => ({ kind: 'ok', ordersUpdatedMs });
  // fromMs for the default target is 400_500.
  const FROM_MS = COMMITTED_AT + OFFSET - LIST_FROM_BEFORE_COMMIT_MS;

  it('is read when the cutoff is after fromMs, with minTs, the page size and no cursor', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    await lookUpOnKalshi(d.deps, target());
    expect(d.orders.getHistoricalOrders).toHaveBeenCalledTimes(1);
    const q = d.orders.getHistoricalOrders.mock.calls[0]![0];
    expect(q).toMatchObject({ minTs: 400, limit: LOOKUP_PAGE_SIZE });
    expect(q.cursor).toBeUndefined();
  });

  it('passes the order\'s ticker to the historical read, on every page', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockImplementation(pagesWithCursors(['h1', 'h2', '']));
    await lookUpOnKalshi(d.deps, target());
    expect(d.orders.getHistoricalOrders).toHaveBeenCalledTimes(3);
    for (const call of d.orders.getHistoricalOrders.mock.calls) expect(call[0].ticker).toBe(target().ticker);
  });

  it('names the order\'s own subaccount (0 here), on every page, as the live read does (L3)', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockImplementation(pagesWithCursors(['h1', 'h2', '']));
    await lookUpOnKalshi(d.deps, target());
    expect(d.orders.getHistoricalOrders).toHaveBeenCalledTimes(3);
    for (const call of d.orders.getHistoricalOrders.mock.calls) expect(call[0].subaccount).toBe(0);
    expect(d.orders.getOrders.mock.calls[0]![0].subaccount).toBe(0);
  });

  it.each([1, 7, 63])('names the order\'s stored subaccount %i on every page of both reads', async (subaccount) => {
    const d = makeDeps();
    d.orders.getOrders.mockImplementation(pagesWithCursors(['l1', '']));
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockImplementation(pagesWithCursors(['h1', 'h2', '']));
    await lookUpOnKalshi(d.deps, target({ subaccount }));
    expect(d.orders.getOrders).toHaveBeenCalledTimes(2);
    expect(d.orders.getHistoricalOrders).toHaveBeenCalledTimes(3);
    for (const call of d.orders.getOrders.mock.calls) expect(call[0].subaccount).toBe(subaccount);
    for (const call of d.orders.getHistoricalOrders.mock.calls) expect(call[0].subaccount).toBe(subaccount);
  });

  it.each([64, -1, 1.5, Number.NaN, 'x' as unknown as number])('reads nothing and is unsettled (never absent) for a subaccount of %s', async (subaccount) => {
    const d = makeDeps();
    expect(await lookUpOnKalshi(d.deps, target({ subaccount }))).toEqual({ kind: 'unsettled', reason: 'read-failed' });
    expect(d.orders.getOrders).not.toHaveBeenCalled();
    expect(d.orders.getHistoricalOrders).not.toHaveBeenCalled();
  });

  it('is not read when the cutoff is exactly fromMs', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
    expect(d.orders.getHistoricalOrders).not.toHaveBeenCalled();
  });

  it('is not read when the cutoff is before fromMs', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS - 1));
    await lookUpOnKalshi(d.deps, target());
    expect(d.orders.getHistoricalOrders).not.toHaveBeenCalled();
  });

  it('finds an order only the historical read holds', async () => {
    const d = makeDeps();
    const hit = ko(KEY, 'H1');
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockResolvedValue(okPage([hit]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'found', order: hit });
  });

  it('counts only historical orders of the same ticker', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockResolvedValue(okPage([ko(KEY, 'H1', 'KXOTHER')]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
  });

  it('follows the historical cursor and allows 5 pages', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockImplementation(pagesWithCursors(['h1', 'h2', 'h3', 'h4', '']));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
    expect(d.orders.getHistoricalOrders.mock.calls.map((c) => c[0].cursor)).toEqual([undefined, 'h1', 'h2', 'h3', 'h4']);
  });

  it('is too-many-pages when a 6th historical page would be needed', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockImplementation(pagesWithCursors(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'too-many-pages' });
    expect(d.orders.getHistoricalOrders).toHaveBeenCalledTimes(5);
  });

  it('is read-failed when a historical page failed, threw or rejected', async () => {
    for (const make of [
      (d: ReturnType<typeof makeDeps>) => d.orders.getHistoricalOrders.mockResolvedValue(failedPage),
      (d: ReturnType<typeof makeDeps>) =>
        d.orders.getHistoricalOrders.mockImplementation(() => {
          throw new Error('boom');
        }),
      (d: ReturnType<typeof makeDeps>) => d.orders.getHistoricalOrders.mockRejectedValue(new Error('down')),
    ]) {
      const d = makeDeps();
      d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
      make(d);
      expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
    }
  });

  it('is skipped when a historical page skipped an order', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue(cutoff(FROM_MS + 1));
    d.orders.getHistoricalOrders.mockResolvedValue(okPage([], '', 1));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'skipped' });
  });

  it('is read-failed when the cutoff read failed', async () => {
    const d = makeDeps();
    d.orders.historicalCutoff.mockResolvedValue({ kind: 'failed', code: 'unreadable' });
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
  });

  it('is read-failed when the cutoff read throws or rejects', async () => {
    const a = makeDeps();
    a.orders.historicalCutoff.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await lookUpOnKalshi(a.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
    const b = makeDeps();
    b.orders.historicalCutoff.mockRejectedValue(new Error('down'));
    expect(await lookUpOnKalshi(b.deps, target())).toEqual({ kind: 'unsettled', reason: 'read-failed' });
  });
});

describe('lookUpOnKalshi: the verdict', () => {
  it('is absent when no order carries the key', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValue(okPage([ko('someone-else', 'O1')]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'absent' });
  });

  it('is found with the one order that carries the key', async () => {
    const d = makeDeps();
    const hit = ko(KEY, 'O2');
    d.orders.getOrders.mockResolvedValue(okPage([ko('someone-else', 'O1'), hit]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'found', order: hit });
  });

  it('matches a clientOrderId in another case (upper or lower)', async () => {
    const d = makeDeps();
    const upper = ko(KEY.toUpperCase(), 'O1');
    d.orders.getOrders.mockResolvedValue(okPage([upper]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'found', order: upper });
    const lower = ko(KEY.toLowerCase(), 'O2');
    d.orders.getOrders.mockResolvedValue(okPage([lower]));
    expect(await lookUpOnKalshi(d.deps, target({ orderKey: KEY.toUpperCase() }))).toEqual({ kind: 'found', order: lower });
  });

  it('is ambiguous when two orders carry the key in different cases', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValue(okPage([ko(KEY, 'O1'), ko(KEY.toUpperCase(), 'O2')]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'ambiguous' });
  });

  it('is ambiguous when two different orders carry the key', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValue(okPage([ko(KEY, 'O1'), ko(KEY, 'O2')]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'ambiguous' });
  });

  it('is ambiguous when the list and the historical read each hold a different one', async () => {
    const d = makeDeps();
    d.orders.getOrders.mockResolvedValue(okPage([ko(KEY, 'O1')]));
    d.orders.historicalCutoff.mockResolvedValue({ kind: 'ok', ordersUpdatedMs: 2_000_000 });
    d.orders.getHistoricalOrders.mockResolvedValue(okPage([ko(KEY, 'O2')]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'unsettled', reason: 'ambiguous' });
  });

  it('counts the same orderId in both reads once', async () => {
    const d = makeDeps();
    const hit = ko(KEY, 'O1');
    d.orders.getOrders.mockResolvedValue(okPage([hit]));
    d.orders.historicalCutoff.mockResolvedValue({ kind: 'ok', ordersUpdatedMs: 2_000_000 });
    d.orders.getHistoricalOrders.mockResolvedValue(okPage([{ ...hit }]));
    expect(await lookUpOnKalshi(d.deps, target())).toEqual({ kind: 'found', order: expect.objectContaining({ orderId: 'O1', clientOrderId: KEY }) });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// The driver.
// ---------------------------------------------------------------------------------------------------------------------------------------

const committedOrder = (key: string, over: Partial<CommittedOrder> = {}): CommittedOrder => ({
  orderKey: key,
  source: 'improvedbroccoli',
  subaccount: 0,
  ticker: TICKER,
  eventTicker: 'KXTEST',
  bookSide: 'bid',
  yesPrice: 5000,
  count: 100,
  immediateClose: false,
  maxCost: 1,
  maxFee: 1,
  localDate: '2026-11-19',
  committedAtMs: COMMITTED_AT,
  state: 'unknown',
  stateAtMs: STATE_AT,
  countedCost: 1,
  countedFee: 1,
  largestPaid: 5000,
  largestCount: 100,
  ...over,
});

interface FakeTimer {
  id: number;
  fn: () => void;
  ms: number;
  cleared: boolean;
  fired: boolean;
}

const flush = () => new Promise<void>((r) => setImmediate(r));

function driver(stored: CommittedOrder[] = [], over: Partial<OrderLookupOptions> = {}) {
  const d = makeDeps();
  const store = new Map(stored.map((o) => [o.orderKey, o]));
  const clock = { now: 5_000_000 };
  const timers: FakeTimer[] = [];
  const logs: string[] = [];
  const ledger = {
    getOrder: vi.fn<(k: string) => Promise<CommittedOrder | undefined>>(async (k) => store.get(k)),
    openOrders: vi.fn<() => Promise<CommittedOrder[]>>(async () => [...store.values()]),
  };
  const h = {
    holds: vi.fn<(k: string) => boolean>(() => false),
    committedThisRun: vi.fn<(k: string) => boolean>(() => false),
    abandoned: vi.fn<(k: string) => boolean>(() => false),
    onFound: vi.fn<(o: CommittedOrder, f: KalshiOrder) => void | Promise<void>>(async () => {}),
    onAbsent: vi.fn<(o: CommittedOrder) => void | Promise<void>>(async () => {}),
    onNeverSent: vi.fn<(o: CommittedOrder) => void | Promise<void>>(async () => {}),
  };
  const clearTimer = vi.fn((handle: unknown) => {
    const t = timers.find((x) => x.id === handle);
    if (t) t.cleared = true;
  });
  const o: OrderLookupOptions = {
    ...d.deps,
    ledger,
    ...h,
    log: (line) => {
      logs.push(line);
    },
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const t: FakeTimer = { id: timers.length + 1, fn, ms, cleared: false, fired: false };
      timers.push(t);
      return t.id;
    },
    clearTimer,
    ...over,
  };
  const lookup = createOrderLookup(o);
  const armed = () => timers.filter((t) => !t.cleared && !t.fired);
  /** Fires the armed timer and lets the pass finish. */
  const fire = async () => {
    const t = armed().at(-1);
    if (!t) throw new Error('no timer armed');
    t.fired = true;
    t.fn();
    await flush();
  };
  return { lookup, d, store, clock, timers, logs, ledger, h, clearTimer, armed, fire, o };
}

/** Makes the lookup find the key on Kalshi. */
const kalshiHas = (d: ReturnType<typeof makeDeps>, key: string) => d.orders.getOrders.mockResolvedValue(okPage([ko(key, 'OID-' + key)]));
/** Makes the lookup unsettled (the timestamp read fails). */
const kalshiDown = (d: ReturnType<typeof makeDeps>) => d.userDataTimestamp.mockRejectedValue(new Error('secret-error-text'));

describe('createOrderLookup: which orders and the timers', () => {
  it('afterUnknown adds the key and arms a pass LOOKUP_AFTER_UNKNOWN_MS away, with no lookup before it fires', async () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.afterUnknown(KEY);
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(2_000);
    await flush();
    expect(x.ledger.getOrder).not.toHaveBeenCalled();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
  });

  it('afterUnknown twice for one key counts it once', () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.afterUnknown(KEY);
    x.lookup.afterUnknown(KEY);
    expect(x.lookup.pending()).toBe(1);
  });

  it('afterUnknown keeps a sooner armed pass', () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.afterUnknown(KEY);
    const first = x.armed()[0]!;
    x.clock.now += 1_000; // a second call would arm 3 s from the start: later
    x.lookup.afterUnknown('another');
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]).toBe(first);
  });

  it('afterUnknown re-arms a later armed pass to the sooner time', async () => {
    const x = driver([committedOrder(KEY)]);
    x.d.orders.getOrders.mockResolvedValue(okPage([]));
    kalshiDown(x.d); // the scan's pass leaves the key kept, so a pass is armed at 10 s
    await x.lookup.scanOpen();
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    const later = x.armed()[0]!;
    x.lookup.afterUnknown(KEY);
    expect(later.cleared).toBe(true);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_AFTER_UNKNOWN_MS);
  });

  it('scanOpen takes only candidates: improvedbroccoli, no order ID, state unknown or committed', async () => {
    const x = driver([
      committedOrder('unknown-ok', { state: 'unknown' }),
      committedOrder('committed-ok', { state: 'committed' }),
      committedOrder('empty-id-ok', { state: 'unknown', orderId: '' }),
      committedOrder('kalshi-source', { source: 'kalshi' }),
      committedOrder('subaccount-1', { state: 'unknown', subaccount: 1 }),
      committedOrder('subaccount-63', { state: 'unknown', subaccount: 63 }),
      committedOrder('subaccount-64', { state: 'unknown', subaccount: 64 }),
      committedOrder('has-id', { state: 'unknown', orderId: 'OID' }),
      committedOrder('accepted', { state: 'accepted' }),
      committedOrder('refused', { state: 'refused' }),
      committedOrder('canceled', { state: 'canceled' }),
    ]);
    x.h.holds.mockReturnValue(true); // every pass keeps every key
    await x.lookup.scanOpen();
    expect(x.lookup.pending()).toBe(5);
    expect(x.ledger.getOrder).not.toHaveBeenCalled();
  });

  it('an order whose subaccount is not an integer 0 to 63 is not a candidate: scanOpen leaves it out and no pass looks it up (F7)', async () => {
    const x = driver([
      committedOrder('sub64', { subaccount: 64 }),
      committedOrder('subx', { subaccount: 'x' as unknown as number, state: 'committed' }),
      committedOrder('sub-1', { subaccount: -1 }),
      committedOrder('sub-frac', { subaccount: 1.5 }),
      committedOrder('sub-nan', { subaccount: Number.NaN }),
    ]);
    await x.lookup.scanOpen();
    expect(x.lookup.pending()).toBe(0);
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
  });

  it('an order of subaccount 7 is a candidate: scanOpen takes it and the pass reads Kalshi with subaccount 7, then settles it', async () => {
    const x = driver([committedOrder(KEY, { subaccount: 7 })]);
    kalshiHas(x.d, KEY);
    await x.lookup.scanOpen();
    await flush();
    expect(x.d.orders.getOrders).toHaveBeenCalled();
    for (const call of x.d.orders.getOrders.mock.calls) expect(call[0].subaccount).toBe(7);
    expect(x.h.onFound).toHaveBeenCalledTimes(1);
  });

  it('scanOpen runs a pass at once', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiHas(x.d, KEY);
    await x.lookup.scanOpen();
    await flush();
    expect(x.h.onFound).toHaveBeenCalledTimes(1);
  });

  it('a failed open-orders read (a rejection) logs a line and arms a pass that scans again', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiHas(x.d, KEY);
    x.ledger.openOrders.mockRejectedValueOnce(new Error('db'));
    await expect(x.lookup.scanOpen()).resolves.toBeUndefined();
    expect(x.logs).toContain(L.openFailed);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    expect(x.h.onFound).not.toHaveBeenCalled();
    await x.fire();
    expect(x.ledger.openOrders).toHaveBeenCalledTimes(2);
    expect(x.h.onFound).toHaveBeenCalledTimes(1);
  });

  it('a good read at the timer\'s rescan clears the rescan: the next timer runs the pass without reading the open orders again', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiDown(x.d); // the key stays unsettled, so a pass is armed each time
    x.ledger.openOrders.mockRejectedValueOnce(new Error('db'));
    await x.lookup.scanOpen();
    expect(x.ledger.openOrders).toHaveBeenCalledTimes(1);
    await x.fire(); // the rescan: a good read
    expect(x.ledger.openOrders).toHaveBeenCalledTimes(2);
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()).toHaveLength(1);
    await x.fire(); // an ordinary pass: no rescan
    expect(x.ledger.openOrders).toHaveBeenCalledTimes(2);
    expect(x.d.userDataTimestamp).toHaveBeenCalledTimes(2);
  });

  it('a failed open-orders read (a throw) is handled the same way', async () => {
    const x = driver([committedOrder(KEY)]);
    x.ledger.openOrders.mockImplementationOnce(() => {
      throw new Error('db');
    });
    await expect(x.lookup.scanOpen()).resolves.toBeUndefined();
    expect(x.logs).toContain(L.openFailed);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
  });

  it('while the open-orders reads keep failing, keys added by afterUnknown are still looked up at each pass (F6)', async () => {
    const x = driver([committedOrder(KEY)]);
    x.ledger.openOrders.mockRejectedValue(new Error('db'));
    kalshiDown(x.d); // each lookup is unsettled, so the key stays and a pass is armed each time
    await x.lookup.scanOpen();
    x.lookup.afterUnknown(KEY);
    await x.fire(); // the 2 s pass: the scan fails again, the key is looked up all the same
    expect(x.ledger.openOrders.mock.calls.length).toBeGreaterThan(1);
    expect(x.d.userDataTimestamp).toHaveBeenCalledTimes(1);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    await x.fire(); // a 10 s pass, the scan failing again
    expect(x.d.userDataTimestamp).toHaveBeenCalledTimes(2);
    await x.fire();
    expect(x.d.userDataTimestamp).toHaveBeenCalledTimes(3);
    expect(x.lookup.pending()).toBe(1);
    x.d.userDataTimestamp.mockResolvedValue(2_000_000); // Kalshi is back: the next pass settles it
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(0);
  });
});

describe('createOrderLookup: a pass', () => {
  it('goes through the keys in the order they were added', async () => {
    const x = driver([committedOrder('c'), committedOrder('a'), committedOrder('b')]);
    x.lookup.afterUnknown('c');
    x.lookup.afterUnknown('a');
    x.lookup.afterUnknown('b');
    await x.fire();
    // Each key is read twice (the re-check before its handler, F1), so the order is read from the handlers.
    expect(x.h.onAbsent.mock.calls.map((c) => c[0].orderKey)).toEqual(['c', 'a', 'b']);
  });

  it('keeps a held key without reading it, and goes on to the next', async () => {
    const x = driver([committedOrder('held'), committedOrder('free')]);
    x.h.holds.mockImplementation((k) => k === 'held');
    x.lookup.afterUnknown('held');
    x.lookup.afterUnknown('free');
    await x.fire();
    expect(new Set(x.ledger.getOrder.mock.calls.map((c) => c[0]))).toEqual(new Set(['free']));
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.h.onAbsent.mock.calls[0]![0].orderKey).toBe('free');
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
  });

  it('keeps a key whose store read throws or rejects, and calls no handler', async () => {
    for (const bad of [
      () => {
        throw new Error('db');
      },
      () => Promise.reject(new Error('db')),
    ]) {
      const x = driver([committedOrder(KEY)]);
      x.ledger.getOrder.mockImplementation(bad as never);
      x.lookup.afterUnknown(KEY);
      await x.fire();
      expect(x.lookup.pending()).toBe(1);
      expect(x.h.onAbsent).not.toHaveBeenCalled();
      expect(x.h.onFound).not.toHaveBeenCalled();
      expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    }
  });

  it.each([
    ['gone from the store', undefined],
    ['accepted', { state: 'accepted' as const }],
    ['refused', { state: 'refused' as const }],
    ['canceled', { state: 'canceled' as const }],
    ['given an order ID', { orderId: 'OID' }],
    ['another source', { source: 'kalshi' as const }],
    ['of subaccount 64', { subaccount: 64 }],
    ['of subaccount x', { subaccount: 'x' as unknown as number }],
  ])('drops the key silently when it is %s in the store', async (_n, change) => {
    const x = driver([]);
    if (change) x.store.set(KEY, committedOrder(KEY, change));
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.lookup.pending()).toBe(0);
    expect(x.logs).toEqual([]);
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.armed()).toHaveLength(0);
  });

  it('runs one pass at a time: a pass due while one is under way waits for it', async () => {
    const x = driver([committedOrder('a'), committedOrder('b')]);
    let inFlight = 0;
    let most = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    x.ledger.getOrder.mockImplementation(async (k) => {
      inFlight++;
      most = Math.max(most, inFlight);
      if (first) {
        first = false;
        await gate;
      }
      inFlight--;
      return x.store.get(k);
    });
    x.lookup.afterUnknown('a');
    await x.fire(); // pass 1 starts and waits on the gate
    x.lookup.afterUnknown('b');
    await x.fire(); // pass 2 is due while pass 1 is under way
    expect(x.ledger.getOrder.mock.calls.map((c) => c[0])).toEqual(['a']);
    release();
    await flush();
    await flush();
    expect(most).toBe(1);
    expect(x.ledger.getOrder.mock.calls.map((c) => c[0])).toContain('b');
    expect(x.lookup.pending()).toBe(0);
  });
});

describe('createOrderLookup: the re-check right before a handler (F1)', () => {
  const noHandler = (x: ReturnType<typeof driver>) => {
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
  };
  /** Runs `change` once, the first time the lookup reads the list (so after the pass's first store read, before its handler). */
  const duringLookup = (x: ReturnType<typeof driver>, change: () => void) => {
    let done = false;
    x.d.orders.getOrders.mockImplementation(async () => {
      if (!done) {
        done = true;
        change();
      }
      return okPage();
    });
  };

  it.each([
    ['accepted', { state: 'accepted' as const }],
    ['refused', { state: 'refused' as const }],
    ['given an order ID', { orderId: 'OID' }],
    ['of subaccount 64', { subaccount: 64 }],
    ['of subaccount x', { subaccount: 'x' as unknown as number }],
  ])('drops the key silently, with no handler, when the fresh row is %s (no longer a candidate)', async (_n, change) => {
    const x = driver([committedOrder(KEY)]);
    duringLookup(x, () => x.store.set(KEY, committedOrder(KEY, change)));
    x.lookup.afterUnknown(KEY);
    await x.fire();
    noHandler(x);
    expect(x.lookup.pending()).toBe(0);
    expect(x.logs).not.toContain(L.absent);
    expect(x.armed()).toHaveLength(0);
  });

  it('drops the key silently, with no handler, when the fresh row is gone from the store', async () => {
    const x = driver([committedOrder(KEY)]);
    duringLookup(x, () => x.store.delete(KEY));
    x.lookup.afterUnknown(KEY);
    await x.fire();
    noHandler(x);
    expect(x.lookup.pending()).toBe(0);
  });

  it.each([
    ['another state', { state: 'committed' as const, stateAtMs: COMMITTED_AT }],
    ['another state only (the same stateAtMs)', { state: 'committed' as const }],
    ['another stateAtMs', { stateAtMs: STATE_AT + 1 }],
  ])('keeps the key with no handler when the fresh row has %s (absent), and looks it up again next pass with the fresh row', async (_n, change) => {
    const x = driver([committedOrder(KEY)]);
    duringLookup(x, () => x.store.set(KEY, committedOrder(KEY, change)));
    x.lookup.afterUnknown(KEY);
    await x.fire();
    noHandler(x);
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.h.onAbsent.mock.calls[0]![0]).toMatchObject(change);
    expect(x.lookup.pending()).toBe(0);
  });

  it('keeps the key with no handler when the fresh row has another stateAtMs (found), and settles it next pass', async () => {
    const x = driver([committedOrder(KEY)]);
    let first = true;
    x.d.orders.getOrders.mockImplementation(async () => {
      if (first) {
        first = false;
        x.store.set(KEY, committedOrder(KEY, { stateAtMs: STATE_AT + 5 }));
      }
      return okPage([ko(KEY, 'OID-1')]);
    });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    noHandler(x);
    expect(x.lookup.pending()).toBe(1);
    await x.fire();
    expect(x.h.onFound).toHaveBeenCalledTimes(1);
    expect(x.h.onFound.mock.calls[0]![0].stateAtMs).toBe(STATE_AT + 5);
  });

  it('keeps the key with no handler when holds turns true during the lookup, and settles it once it is not held', async () => {
    const x = driver([committedOrder(KEY)]);
    let held = false;
    x.h.holds.mockImplementation(() => held);
    duringLookup(x, () => {
      held = true;
    });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    noHandler(x);
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    held = false;
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('keeps the key with no handler when holds turns true during the re-read, right before the handler', async () => {
    const x = driver([committedOrder(KEY)]);
    let held = false;
    x.h.holds.mockImplementation(() => held);
    let calls = 0;
    x.ledger.getOrder.mockImplementation(async (k) => {
      calls++;
      if (calls === 2) held = true; // the tracker takes a step while the re-read is out
      return x.store.get(k);
    });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    noHandler(x);
    expect(x.lookup.pending()).toBe(1);
    held = false;
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('keeps the key with no handler when the re-read throws or rejects', async () => {
    for (const bad of [
      () => {
        throw new Error('db');
      },
      () => Promise.reject(new Error('db')),
    ]) {
      const x = driver([committedOrder(KEY)]);
      let calls = 0;
      x.ledger.getOrder.mockImplementation(((k: string) => {
        calls++;
        if (calls === 2) return bad();
        return Promise.resolve(x.store.get(k));
      }) as never);
      x.lookup.afterUnknown(KEY);
      await x.fire();
      noHandler(x);
      expect(x.lookup.pending()).toBe(1);
      expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    }
  });

  it('calls no handler when stop comes during the re-read', async () => {
    const x = driver([committedOrder(KEY)]);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    x.ledger.getOrder.mockImplementation(async (k) => {
      calls++;
      if (calls === 2) await gate;
      return x.store.get(k);
    });
    x.lookup.afterUnknown(KEY);
    await x.fire(); // the pass waits in the re-read
    expect(calls).toBe(2);
    x.lookup.stop();
    release();
    await flush();
    await flush();
    noHandler(x);
    expect(x.armed()).toHaveLength(0);
  });

  it('gives the handler the fresh row, not the one the lookup used (found and absent)', async () => {
    const a = driver([committedOrder(KEY)]);
    duringLookup(a, () => a.store.set(KEY, committedOrder(KEY, { count: 77 })));
    a.lookup.afterUnknown(KEY);
    await a.fire();
    expect(a.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(a.h.onAbsent.mock.calls[0]![0].count).toBe(77);

    const f = driver([committedOrder(KEY)]);
    let first = true;
    f.d.orders.getOrders.mockImplementation(async () => {
      if (first) {
        first = false;
        f.store.set(KEY, committedOrder(KEY, { count: 77 }));
      }
      return okPage([ko(KEY, 'OID-1')]);
    });
    f.lookup.afterUnknown(KEY);
    await f.fire();
    expect(f.h.onFound).toHaveBeenCalledTimes(1);
    expect(f.h.onFound.mock.calls[0]![0].count).toBe(77);
  });

  describe('for onNeverSent', () => {
    const neverSentDriver = () => {
      const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
      x.h.committedThisRun.mockReturnValue(true);
      x.h.abandoned.mockReturnValue(true);
      return x;
    };

    it('passes the fresh row, even when its stateAtMs differs (the stateAtMs rule is for found and absent only)', async () => {
      const x = neverSentDriver();
      x.h.abandoned.mockImplementation(() => {
        x.store.set(KEY, committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT + 1, count: 77 }));
        return true;
      });
      x.lookup.afterUnknown(KEY);
      await x.fire();
      expect(x.h.onNeverSent).toHaveBeenCalledTimes(1);
      expect(x.h.onNeverSent.mock.calls[0]![0]).toMatchObject({ count: 77, stateAtMs: COMMITTED_AT + 1 });
      expect(x.lookup.pending()).toBe(0);
    });

    it('drops the key silently with no handler when the fresh row is no longer a candidate', async () => {
      const x = neverSentDriver();
      x.h.abandoned.mockImplementation(() => {
        x.store.set(KEY, committedOrder(KEY, { state: 'refused' }));
        return true;
      });
      x.lookup.afterUnknown(KEY);
      await x.fire();
      noHandler(x);
      expect(x.lookup.pending()).toBe(0);
    });

    it('keeps the key with no handler when holds turns true', async () => {
      const x = neverSentDriver();
      let held = false;
      x.h.holds.mockImplementation(() => held);
      x.h.abandoned.mockImplementation(() => {
        held = true;
        return true;
      });
      x.lookup.afterUnknown(KEY);
      await x.fire();
      noHandler(x);
      expect(x.lookup.pending()).toBe(1);
    });

    it('keeps the key with no handler when the fresh row is no longer committed (it became unknown)', async () => {
      const x = neverSentDriver();
      x.h.abandoned.mockImplementation(() => {
        x.store.set(KEY, committedOrder(KEY, { state: 'unknown' }));
        return true;
      });
      x.lookup.afterUnknown(KEY);
      await x.fire();
      noHandler(x);
      expect(x.lookup.pending()).toBe(1);
    });

    it('keeps the key with no handler when the re-read rejects', async () => {
      const x = neverSentDriver();
      let calls = 0;
      x.ledger.getOrder.mockImplementation(async (k) => {
        calls++;
        if (calls === 2) throw new Error('db');
        return x.store.get(k);
      });
      x.lookup.afterUnknown(KEY);
      await x.fire();
      noHandler(x);
      expect(x.lookup.pending()).toBe(1);
    });
  });
});

describe('createOrderLookup: the key leaves the set before its handler runs (F3)', () => {
  it('afterUnknown(key) from inside onAbsent survives the handler: the key is held and its pass comes 2 s later', async () => {
    const x = driver([committedOrder(KEY)]);
    let again = true;
    x.h.onAbsent.mockImplementation(async (o) => {
      if (again) {
        again = false;
        x.lookup.afterUnknown(o.orderKey);
      }
    });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_AFTER_UNKNOWN_MS);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
    expect(x.lookup.pending()).toBe(0);
  });

  it('the same holds for onFound and for a synchronous handler', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiHas(x.d, KEY);
    let again = true;
    x.h.onFound.mockImplementation((o) => {
      if (again) {
        again = false;
        x.lookup.afterUnknown(o.orderKey);
      }
    });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_AFTER_UNKNOWN_MS);
  });

  it('a handler that throws puts the key back at the end of the order', async () => {
    const x = driver([committedOrder('a'), committedOrder('b')]);
    x.d.orders.getOrders.mockResolvedValueOnce(okPage()).mockResolvedValueOnce(failedPage); // a: absent; b: read-failed
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.d.orders.getOrders.mockResolvedValue(okPage());
    x.lookup.afterUnknown('a');
    x.lookup.afterUnknown('b');
    await x.fire();
    expect(x.lookup.pending()).toBe(2);
    expect(x.h.onAbsent.mock.calls.map((c) => c[0].orderKey)).toEqual(['a']);
    x.d.userDataTimestamp.mockResolvedValue(9_000_000); // past a's retry wait (F4)
    await x.fire();
    expect(x.h.onAbsent.mock.calls.map((c) => c[0].orderKey)).toEqual(['a', 'b', 'a']);
    expect(x.lookup.pending()).toBe(0);
  });
});

describe('createOrderLookup: after a failed handler the next verdict waits for Kalshi to catch up (F4)', () => {
  it('does not settle the key until Kalshi\'s timestamp passes the failure time plus the offset and the margin', async () => {
    const x = driver([committedOrder(KEY)]);
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.lookup.afterUnknown(KEY);
    await x.fire(); // the handler fails at 5_000_000 (the PC's clock)
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    const edge = 5_000_000 + OFFSET + CAUGHT_UP_MARGIN_MS;
    x.clock.now = 5_010_000;
    x.d.userDataTimestamp.mockResolvedValue(2_000_000); // long past stateAtMs, but before the failure
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    x.d.userDataTimestamp.mockResolvedValue(edge - 1);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(1);
    x.d.userDataTimestamp.mockResolvedValue(edge);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
    expect(x.lookup.pending()).toBe(0);
  });

  it('the wait is renewed by each failure of the handler', async () => {
    const x = driver([committedOrder(KEY)]);
    x.h.onAbsent.mockRejectedValue(new Error('down'));
    x.lookup.afterUnknown(KEY);
    await x.fire(); // fails at 5_000_000
    x.clock.now = 5_020_000;
    x.d.userDataTimestamp.mockResolvedValue(5_020_000 + OFFSET + CAUGHT_UP_MARGIN_MS);
    await x.fire(); // settles (past the first wait) and fails again at 5_020_000
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
    x.d.userDataTimestamp.mockResolvedValue(5_020_000 + OFFSET + CAUGHT_UP_MARGIN_MS - 1); // past the old wait, before the new one
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
  });

  it('a handler that succeeds clears the failure time: the key added again later waits only for its own moment', async () => {
    const x = driver([committedOrder(KEY)]);
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.lookup.afterUnknown(KEY);
    await x.fire(); // fails at 5_000_000
    x.clock.now = 5_010_000;
    x.d.userDataTimestamp.mockResolvedValue(5_000_000 + OFFSET + CAUGHT_UP_MARGIN_MS);
    await x.fire(); // settles
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
    expect(x.lookup.pending()).toBe(0);
    x.lookup.afterUnknown(KEY); // unknown again (the row's stateAtMs is still STATE_AT, long before the old failure)
    x.d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(3);
    expect(x.lookup.pending()).toBe(0);
  });

  it('a key never handed keeps the stateAtMs rule: no extra wait', async () => {
    const x = driver([committedOrder(KEY)]);
    x.d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });
});

describe('createOrderLookup: notBefore, the gateway\'s time of the latest unknown outcome (L1)', () => {
  const EDGE = (moment: number) => moment + OFFSET + CAUGHT_UP_MARGIN_MS;

  it('is asked for the key, and moves the moment Kalshi must pass to notBefore when no handler has failed', async () => {
    const notBefore = vi.fn<(k: string) => number | undefined>(() => 3_000_000);
    const x = driver([committedOrder(KEY)], { notBefore });
    x.lookup.afterUnknown(KEY);
    x.d.userDataTimestamp.mockResolvedValue(EDGE(3_000_000) - 1);
    await x.fire();
    expect(notBefore).toHaveBeenCalledWith(KEY);
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    x.d.userDataTimestamp.mockResolvedValue(EDGE(3_000_000));
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(0);
  });

  it('changes nothing when it is earlier than stateAtMs', async () => {
    const x = driver([committedOrder(KEY)], { notBefore: () => 10 });
    x.d.userDataTimestamp.mockResolvedValue(EDGE(STATE_AT) - 1);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    x.d.userDataTimestamp.mockResolvedValue(EDGE(STATE_AT));
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('uses the larger of notBefore and the last handler failure: notBefore later', async () => {
    let nb: number | undefined;
    const x = driver([committedOrder(KEY)], { notBefore: () => nb });
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.lookup.afterUnknown(KEY);
    await x.fire(); // the handler fails at 5_000_000, so handedAt is 5_000_000
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    nb = 6_000_000;
    x.d.userDataTimestamp.mockResolvedValue(EDGE(6_000_000) - 1);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    x.d.userDataTimestamp.mockResolvedValue(EDGE(6_000_000));
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
  });

  it('uses the larger of notBefore and the last handler failure: the failure later', async () => {
    let nb: number | undefined;
    const x = driver([committedOrder(KEY)], { notBefore: () => nb });
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.lookup.afterUnknown(KEY);
    await x.fire(); // handedAt is 5_000_000
    nb = 4_000_000;
    x.d.userDataTimestamp.mockResolvedValue(EDGE(5_000_000) - 1);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    x.d.userDataTimestamp.mockResolvedValue(EDGE(5_000_000));
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['undefined', undefined],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['not a number', 'soon' as unknown as number],
  ])('ignores a notBefore that is %s', async (_n, value) => {
    const x = driver([committedOrder(KEY)], { notBefore: () => value });
    x.lookup.afterUnknown(KEY);
    await x.fire(); // the default timestamp 2_000_000 is far past stateAtMs's edge, and far before a used Infinity
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('ignores a notBefore that is not finite and keeps the handler failure\'s moment', async () => {
    let nb: number | undefined;
    const x = driver([committedOrder(KEY)], { notBefore: () => nb });
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.lookup.afterUnknown(KEY);
    await x.fire(); // handedAt is 5_000_000
    nb = NaN;
    x.d.userDataTimestamp.mockResolvedValue(EDGE(5_000_000) - 1);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    x.d.userDataTimestamp.mockResolvedValue(EDGE(5_000_000));
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
  });

  it('ignores a notBefore of Infinity and keeps the handler failure\'s moment', async () => {
    let nb: number | undefined;
    const x = driver([committedOrder(KEY)], { notBefore: () => nb });
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.lookup.afterUnknown(KEY);
    await x.fire(); // handedAt is 5_000_000
    nb = Infinity;
    x.d.userDataTimestamp.mockResolvedValue(EDGE(5_000_000) - 1);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    x.d.userDataTimestamp.mockResolvedValue(EDGE(5_000_000));
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
  });

  it('keeps the key under held, with nothing read and no handler, when notBefore throws; settles it once it does not', async () => {
    let boom = true;
    const x = driver([committedOrder(KEY)], {
      notBefore: () => {
        if (boom) throw new Error('boom');
        return undefined;
      },
    });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.d.userDataTimestamp).not.toHaveBeenCalled();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
    expect(x.logs).toContain(L.unsettled(1, 'held 1'));
    boom = false;
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(0);
  });

  it('applies to a committed order of another run too', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })], { notBefore: () => 3_000_000 });
    x.d.userDataTimestamp.mockResolvedValue(EDGE(3_000_000) - 1);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    x.d.userDataTimestamp.mockResolvedValue(EDGE(3_000_000));
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });
});

describe('createOrderLookup: sendFinished, a send that returned (L2)', () => {
  const committed = (over: Partial<OrderLookupOptions> = {}) => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })], over);
    x.h.committedThisRun.mockReturnValue(true);
    x.h.abandoned.mockReturnValue(false);
    return x;
  };

  it('looks a committed order of this run up on Kalshi once its send finished: absent, with the absent handler and no never-sent', async () => {
    const sendFinished = vi.fn<(k: string) => boolean>(() => true);
    const x = committed({ sendFinished });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(sendFinished).toHaveBeenCalledWith(KEY);
    expect(x.d.orders.getOrders).toHaveBeenCalledTimes(1);
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.h.onAbsent.mock.calls[0]![0].orderKey).toBe(KEY);
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.logs).toContain(L.absent);
    expect(x.lookup.pending()).toBe(0);
  });

  it('hands a found order to onFound', async () => {
    const x = committed({ sendFinished: () => true });
    kalshiHas(x.d, KEY);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onFound).toHaveBeenCalledTimes(1);
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(0);
  });

  it('uses the commit plus CREATE_LONGEST_MS as its moment: behind one millisecond before the margin, settled at it', async () => {
    const x = committed({ sendFinished: () => true });
    x.lookup.afterUnknown(KEY);
    const edge = COMMITTED_AT + CREATE_LONGEST_MS + OFFSET + CAUGHT_UP_MARGIN_MS;
    x.d.userDataTimestamp.mockResolvedValue(edge - 1);
    await x.fire();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    x.d.userDataTimestamp.mockResolvedValue(edge);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('also waits for notBefore', async () => {
    const x = committed({ sendFinished: () => true, notBefore: () => 3_000_000 });
    x.lookup.afterUnknown(KEY);
    x.d.userDataTimestamp.mockResolvedValue(3_000_000 + OFFSET + CAUGHT_UP_MARGIN_MS - 1);
    await x.fire();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    x.d.userDataTimestamp.mockResolvedValue(3_000_000 + OFFSET + CAUGHT_UP_MARGIN_MS);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('stays sending while sendFinished is false: nothing read, no handler, counted under sending', async () => {
    const x = committed({ sendFinished: () => false });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.d.userDataTimestamp).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    expect(x.logs).toContain(L.unsettled(1, 'sending 1'));
  });

  it('stays sending when sendFinished is absent', async () => {
    const x = committed();
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    expect(x.logs).toContain(L.unsettled(1, 'sending 1'));
  });

  it('stays sending when sendFinished throws', async () => {
    const x = committed({
      sendFinished: () => {
        throw new Error('boom');
      },
    });
    x.lookup.afterUnknown(KEY);
    await expect(x.fire()).resolves.toBeUndefined();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    expect(x.logs).toContain(L.unsettled(1, 'sending 1'));
  });

  it('looks the order up on a later pass once sendFinished turns true', async () => {
    let finished = false;
    const x = committed({ sendFinished: () => finished });
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    finished = true;
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(0);
  });

  it('is not asked, and the order is ended as not sent, when this run abandoned it', async () => {
    const sendFinished = vi.fn<(k: string) => boolean>(() => true);
    const x = committed({ sendFinished });
    x.h.abandoned.mockReturnValue(true);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onNeverSent).toHaveBeenCalledTimes(1);
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(sendFinished).not.toHaveBeenCalled();
  });

  it('is not asked for an order this run did not commit, nor for an unknown one', async () => {
    const sendFinished = vi.fn<(k: string) => boolean>(() => false);
    const a = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })], { sendFinished });
    a.lookup.afterUnknown(KEY);
    await a.fire();
    expect(a.h.onAbsent).toHaveBeenCalledTimes(1);
    const b = driver([committedOrder(KEY, { state: 'unknown' })], { sendFinished });
    b.h.committedThisRun.mockReturnValue(true);
    b.lookup.afterUnknown(KEY);
    await b.fire();
    expect(b.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(sendFinished).not.toHaveBeenCalled();
  });
});

describe('createOrderLookup: the committed-but-never-sent rule', () => {
  it('ends a committed order this run committed and abandoned, with the line, and drops the key', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockReturnValue(true);
    x.h.abandoned.mockReturnValue(true);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.abandoned).toHaveBeenCalledWith(KEY);
    expect(x.h.onNeverSent).toHaveBeenCalledTimes(1);
    expect(x.h.onNeverSent.mock.calls[0]![0].orderKey).toBe(KEY);
    expect(x.logs).toContain(L.neverSent);
    expect(x.lookup.pending()).toBe(0);
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.d.userDataTimestamp).not.toHaveBeenCalled();
  });

  it('keeps the key, with no line, no handler and nothing read, while this run committed it and has not abandoned it', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockReturnValue(true);
    x.h.abandoned.mockReturnValue(false);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.d.orders.getOrders).not.toHaveBeenCalled();
    expect(x.d.userDataTimestamp).not.toHaveBeenCalled();
    expect(x.logs).not.toContain(L.neverSent);
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
  });

  it('counts such a key under sending in the unsettled line', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockReturnValue(true);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.logs).toContain(L.unsettled(1, 'sending 1'));
  });

  it('ends the order once it is abandoned on a later pass', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockReturnValue(true);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    x.h.abandoned.mockReturnValue(true);
    await x.fire();
    expect(x.h.onNeverSent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(0);
  });

  it('keeps the key and calls no handler when abandoned throws', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockReturnValue(true);
    x.h.abandoned.mockImplementation(() => {
      throw new Error('boom');
    });
    x.lookup.afterUnknown(KEY);
    await expect(x.fire()).resolves.toBeUndefined();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
  });

  it('keeps the key and calls no handler when committedThisRun throws', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockImplementation(() => {
      throw new Error('boom');
    });
    x.lookup.afterUnknown(KEY);
    await expect(x.fire()).resolves.toBeUndefined();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
  });

  it('looks a committed order up on Kalshi when this run did not commit it', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockReturnValue(false);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('looks a committed order up on Kalshi when this run did not commit it, even if abandoned answers true', async () => {
    const x = driver([committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT })]);
    x.h.committedThisRun.mockReturnValue(false);
    x.h.abandoned.mockReturnValue(true);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });

  it('looks an unknown order up on Kalshi even if this run committed it and abandoned it', async () => {
    const x = driver([committedOrder(KEY, { state: 'unknown' })]);
    x.h.committedThisRun.mockReturnValue(true);
    x.h.abandoned.mockReturnValue(true);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
  });
});

describe('createOrderLookup: the verdicts and their handlers', () => {
  it('found: calls onFound with the order and what Kalshi has, drops the key, and logs the line', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiHas(x.d, KEY);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onFound).toHaveBeenCalledTimes(1);
    expect(x.h.onFound.mock.calls[0]![0].orderKey).toBe(KEY);
    expect(x.h.onFound.mock.calls[0]![1]).toMatchObject({ orderId: 'OID-' + KEY, clientOrderId: KEY });
    expect(x.logs).toContain(L.found);
    expect(x.lookup.pending()).toBe(0);
    expect(x.armed()).toHaveLength(0);
  });

  it('absent: calls onAbsent with the order, drops the key, and logs the line', async () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.h.onAbsent.mock.calls[0]![0].orderKey).toBe(KEY);
    expect(x.logs).toContain(L.absent);
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(0);
    expect(x.armed()).toHaveLength(0);
  });

  it('unsettled: keeps the key, calls no handler, and arms the next pass at LOOKUP_EVERY_MS', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiDown(x.d);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(10_000);
  });

  it('looks the order up again on the next pass and settles it then', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiDown(x.d);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.lookup.pending()).toBe(1);
    x.d.userDataTimestamp.mockResolvedValue(2_000_000);
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(0);
    expect(x.armed()).toHaveLength(0);
  });

  it('a pass settles some keys and keeps others in the same pass', async () => {
    const x = driver([committedOrder('has'), committedOrder('gap')]);
    x.d.orders.getOrders.mockResolvedValueOnce(okPage([ko('has', 'O1')])).mockResolvedValueOnce(failedPage);
    x.lookup.afterUnknown('has');
    x.lookup.afterUnknown('gap');
    await x.fire();
    expect(x.h.onFound).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(1);
  });

  it.each([
    ['onFound throws', 'found', 'throw'],
    ['onFound rejects', 'found', 'reject'],
    ['onAbsent throws', 'absent', 'throw'],
    ['onAbsent rejects', 'absent', 'reject'],
    ['onNeverSent throws', 'never', 'throw'],
    ['onNeverSent rejects', 'never', 'reject'],
  ])('keeps the key and logs the line when %s', async (_n, which, how) => {
    const key = KEY;
    const x = driver([committedOrder(key, which === 'never' ? { state: 'committed', stateAtMs: COMMITTED_AT } : {})]);
    if (which === 'found') kalshiHas(x.d, key);
    if (which === 'never') {
      x.h.committedThisRun.mockReturnValue(true);
      x.h.abandoned.mockReturnValue(true);
    }
    const bad = how === 'throw' ? () => { throw new Error('handler secret'); } : () => Promise.reject(new Error('handler secret'));
    const handler = which === 'found' ? x.h.onFound : which === 'absent' ? x.h.onAbsent : x.h.onNeverSent;
    handler.mockImplementation(bad as never);
    x.lookup.afterUnknown(key);
    await x.fire();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(x.logs).toContain(L.handlerFailed);
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()).toHaveLength(1);
    expect(x.armed()[0]!.ms).toBe(LOOKUP_EVERY_MS);
  });

  it('tries the handler again on the next pass', async () => {
    const x = driver([committedOrder(KEY)]);
    x.h.onAbsent.mockRejectedValueOnce(new Error('once'));
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.lookup.pending()).toBe(1);
    x.d.userDataTimestamp.mockResolvedValue(9_000_000); // Kalshi has caught up past the failure (F4)
    await x.fire();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(2);
    expect(x.lookup.pending()).toBe(0);
  });
});

describe('createOrderLookup: the unsettled line', () => {
  const count = (logs: string[], line: string) => logs.filter((l) => l === line).length;

  const U1 = L.unsettled(1, 'timestamp-failed 1');

  it('is logged with the count of kept keys and the reason', async () => {
    const x = driver([committedOrder('a'), committedOrder('b')]);
    kalshiDown(x.d);
    x.lookup.afterUnknown('a');
    x.lookup.afterUnknown('b');
    await x.fire();
    expect(x.logs).toContain(L.unsettled(2, 'timestamp-failed 2'));
  });

  it('is not logged when every key was settled', async () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.logs.filter(isUnsettledLine)).toEqual([]);
  });

  it('comes at most once a minute, and again once a minute has passed', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiDown(x.d);
    x.lookup.afterUnknown(KEY);
    await x.fire(); // said at 5_000_000
    expect(count(x.logs, U1)).toBe(1);
    x.clock.now = 5_010_000;
    await x.fire();
    expect(count(x.logs, U1)).toBe(1);
    x.clock.now = 5_000_000 + UNSETTLED_LINE_EVERY_MS - 1;
    await x.fire();
    expect(count(x.logs, U1)).toBe(1);
    x.clock.now = 5_000_000 + UNSETTLED_LINE_EVERY_MS;
    await x.fire();
    expect(count(x.logs, U1)).toBe(2);
    x.clock.now += 10_000;
    await x.fire();
    expect(count(x.logs, U1)).toBe(2);
  });

  describe('its reasons (F10)', () => {
    it('is the example from the fixes: one held key and one behind', async () => {
      const x = driver([committedOrder('h'), committedOrder('b')]);
      x.h.holds.mockImplementation((k) => k === 'h');
      x.d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS - 1);
      x.lookup.afterUnknown('h');
      x.lookup.afterUnknown('b');
      await x.fire();
      expect(x.logs).toContain('order lookup: 2 order(s) not settled yet (held 1, behind 1); looked up again in 10 s');
    });

    it.each([
      ['held', 'held 1', (x: ReturnType<typeof driver>) => x.h.holds.mockReturnValue(true)],
      [
        'store',
        'store 1',
        (x: ReturnType<typeof driver>) =>
          x.ledger.getOrder.mockImplementation((() => Promise.reject(new Error('db'))) as never),
      ],
      [
        'sending',
        'sending 1',
        (x: ReturnType<typeof driver>) => {
          x.store.set(KEY, committedOrder(KEY, { state: 'committed', stateAtMs: COMMITTED_AT }));
          x.h.committedThisRun.mockReturnValue(true);
        },
      ],
      ['clock-unknown', 'clock-unknown 1', (x: ReturnType<typeof driver>) => x.d.offsetMs.mockReturnValue(undefined)],
      ['timestamp-failed', 'timestamp-failed 1', (x: ReturnType<typeof driver>) => x.d.userDataTimestamp.mockRejectedValue(new Error('down'))],
      [
        'behind',
        'behind 1',
        (x: ReturnType<typeof driver>) => x.d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS - 1),
      ],
      ['read-failed', 'read-failed 1', (x: ReturnType<typeof driver>) => x.d.orders.getOrders.mockResolvedValue(failedPage)],
      ['skipped', 'skipped 1', (x: ReturnType<typeof driver>) => x.d.orders.getOrders.mockResolvedValue(okPage([], '', 1))],
      [
        'too-many-pages',
        'too-many-pages 1',
        (x: ReturnType<typeof driver>) => x.d.orders.getOrders.mockImplementation(pagesWithCursors(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'])),
      ],
      [
        'ambiguous',
        'ambiguous 1',
        (x: ReturnType<typeof driver>) => x.d.orders.getOrders.mockResolvedValue(okPage([ko(KEY, 'O1'), ko(KEY, 'O2')])),
      ],
      ['handler', 'handler 1', (x: ReturnType<typeof driver>) => x.h.onAbsent.mockRejectedValue(new Error('no'))],
    ])('names %s for a key that met it', async (_n, text, arrange) => {
      const x = driver([committedOrder(KEY)]);
      arrange(x);
      x.lookup.afterUnknown(KEY);
      await x.fire();
      expect(x.logs).toContain(L.unsettled(1, text));
    });

    it('lists only the reasons with a count, in the fixed order, whatever order the keys were added in', async () => {
      // Three keys, added in the reverse of the fixed order: handler, ambiguous, held.
      const x = driver([committedOrder('k-handler'), committedOrder('k-ambig'), committedOrder('k-held')]);
      x.h.holds.mockImplementation((k) => k === 'k-held');
      x.d.userDataTimestamp.mockResolvedValue(STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS);
      let n = 0;
      x.d.orders.getOrders.mockImplementation(async () => (++n === 1 ? okPage() : okPage([ko('k-ambig', 'O1'), ko('k-ambig', 'O2')])));
      x.h.onAbsent.mockRejectedValue(new Error('no'));
      x.lookup.afterUnknown('k-handler');
      x.lookup.afterUnknown('k-ambig');
      x.lookup.afterUnknown('k-held');
      await x.fire();
      expect(x.logs).toContain(L.unsettled(3, 'held 1, ambiguous 1, handler 1'));
    });

    it('lists every reason in the fixed order: held, store, sending, clock-unknown, timestamp-failed, behind, read-failed, skipped, too-many-pages, ambiguous, handler', async () => {
      // One key per reason, added in the fixed order. The lookups' own reasons are driven by the ticker (the list read) and by the order
      // in which keys reach a lookup (the clock, then the timestamp), which is the order of the keys that are neither held, nor failing
      // in the store, nor sending: clock, ts, behind, read, skipped, pages, ambig, handler.
      const keys = ['held', 'store', 'sending', 'clock', 'ts', 'behind', 'read', 'skipped', 'pages', 'ambig', 'handler'];
      const x = driver(keys.map((k) => committedOrder(k, { ticker: 'T-' + k, ...(k === 'sending' ? { state: 'committed' as const, stateAtMs: COMMITTED_AT } : {}) })));
      x.h.holds.mockImplementation((k) => k === 'held');
      x.h.committedThisRun.mockImplementation((k) => k === 'sending');
      const realGet = x.ledger.getOrder.getMockImplementation()!;
      x.ledger.getOrder.mockImplementation(async (k) => {
        if (k === 'store') throw new Error('db');
        return realGet(k);
      });
      let offsets = 0;
      x.d.offsetMs.mockImplementation(() => (++offsets === 1 ? undefined : OFFSET)); // the first key to reach a lookup: clock
      let stamps = 0;
      x.d.userDataTimestamp.mockImplementation(async () => {
        stamps++;
        if (stamps === 1) throw new Error('down'); // the next key: timestamp-failed
        if (stamps === 2) return STATE_AT + OFFSET + CAUGHT_UP_MARGIN_MS - 1; // the next: behind
        return 9_000_000;
      });
      x.d.orders.getOrders.mockImplementation(async (q) => {
        if (q.ticker === 'T-read') return failedPage;
        if (q.ticker === 'T-skipped') return okPage([], '', 1);
        if (q.ticker === 'T-pages') return okPage([], 'more');
        if (q.ticker === 'T-ambig') return okPage([ko('ambig', 'O1', 'T-ambig'), ko('ambig', 'O2', 'T-ambig')]);
        return okPage(); // T-handler: absent, then its handler fails
      });
      x.h.onAbsent.mockRejectedValue(new Error('no'));
      for (const k of keys) x.lookup.afterUnknown(k);
      await x.fire();
      expect(x.logs).toContain(
        L.unsettled(
          11,
          'held 1, store 1, sending 1, clock-unknown 1, timestamp-failed 1, behind 1, read-failed 1, skipped 1, too-many-pages 1, ambiguous 1, handler 1',
        ),
      );
    });

    it('counts a key once: the counts add up to the number of keys, and a key whose handler failed is under handler only', async () => {
      const x = driver([committedOrder('a'), committedOrder('b'), committedOrder('c')]);
      x.h.holds.mockImplementation((k) => k === 'a');
      x.h.onAbsent.mockRejectedValue(new Error('no')); // b: absent, handler fails
      x.d.orders.getOrders.mockImplementation(async () => okPage([ko('c', 'O1'), ko('c', 'O2')])); // c: ambiguous (b: absent)
      x.lookup.afterUnknown('a');
      x.lookup.afterUnknown('b');
      x.lookup.afterUnknown('c');
      await x.fire();
      const line = x.logs.find(isUnsettledLine)!;
      expect(line).toBeDefined();
      const inside = line.slice(line.indexOf('(', line.indexOf('yet')) + 1, line.indexOf(')', line.indexOf('yet')));
      const counts = [...inside.matchAll(/([a-z-]+) (\d+)/g)].map((m) => Number(m[2]));
      expect(counts.reduce((s, n) => s + n, 0)).toBe(3);
      expect(line).toContain('(held 1, ambiguous 1, handler 1)');
    });

    it('a key whose handler failed counts under handler, not under the verdict that led to it', async () => {
      const x = driver([committedOrder(KEY)]);
      x.h.onAbsent.mockRejectedValue(new Error('no'));
      x.lookup.afterUnknown(KEY);
      await x.fire();
      expect(x.logs.filter(isUnsettledLine)).toEqual([L.unsettled(1, 'handler 1')]);
    });

    it('a key kept by the re-check (the fresh row changed) is not a handler failure', async () => {
      const x = driver([committedOrder(KEY)]);
      let first = true;
      x.d.orders.getOrders.mockImplementation(async () => {
        if (first) {
          first = false;
          x.store.set(KEY, committedOrder(KEY, { stateAtMs: STATE_AT + 1 }));
        }
        return okPage();
      });
      x.lookup.afterUnknown(KEY);
      await x.fire();
      const line = x.logs.find(isUnsettledLine);
      expect(line).toBeDefined();
      expect(line).not.toContain('handler');
    });
  });
});

describe('createOrderLookup: the lines and the failures', () => {
  it('never carry a key, a ticker, an ID or an error text', async () => {
    const x = driver([committedOrder(KEY), committedOrder('key-secret-2'), committedOrder('key-secret-3', { state: 'committed' })]);
    x.h.committedThisRun.mockImplementation((k) => k === 'key-secret-3');
    x.h.onAbsent.mockRejectedValue(new Error('handler secret'));
    x.ledger.openOrders.mockRejectedValueOnce(new Error('db secret'));
    await x.lookup.scanOpen();
    await x.fire(); // scans again; passes
    await x.fire();
    expect(x.logs.length).toBeGreaterThan(0);
    for (const line of x.logs) {
      expect(line).not.toMatch(/key-secret|KXTEST|secret|OID/);
      expect(line.startsWith('order lookup: ')).toBe(true);
    }
  });

  it('a log that throws is caught', async () => {
    const x = driver([committedOrder(KEY)], {
      log: () => {
        throw new Error('log down');
      },
    });
    x.lookup.afterUnknown(KEY);
    await expect(x.fire()).resolves.toBeUndefined();
    expect(x.h.onAbsent).toHaveBeenCalledTimes(1);
    expect(x.lookup.pending()).toBe(0);
  });

  it('a log that throws does not stop a handler failure from keeping its key', async () => {
    const x = driver([committedOrder(KEY)], {
      log: () => {
        throw new Error('log down');
      },
    });
    x.h.onAbsent.mockRejectedValue(new Error('no'));
    x.lookup.afterUnknown(KEY);
    await x.fire();
    expect(x.lookup.pending()).toBe(1);
    expect(x.armed()).toHaveLength(1);
  });

  it('nothing throws out of afterUnknown, scanOpen, pending or stop when the ledger throws', async () => {
    const x = driver([committedOrder(KEY)]);
    x.ledger.getOrder.mockImplementation(() => {
      throw new Error('db');
    });
    x.ledger.openOrders.mockImplementation(() => {
      throw new Error('db');
    });
    expect(() => x.lookup.afterUnknown(KEY)).not.toThrow();
    await expect(x.lookup.scanOpen()).resolves.toBeUndefined();
    expect(() => x.lookup.pending()).not.toThrow();
    await expect(x.fire()).resolves.toBeUndefined();
    expect(() => x.lookup.stop()).not.toThrow();
  });

  it('a lookup dep that throws leaves the key kept, not thrown out', async () => {
    const x = driver([committedOrder(KEY)]);
    x.d.offsetMs.mockImplementation(() => {
      throw new Error('clock');
    });
    x.lookup.afterUnknown(KEY);
    await expect(x.fire()).resolves.toBeUndefined();
    expect(x.lookup.pending()).toBe(1);
  });
});

describe('createOrderLookup: stop', () => {
  it('clears the armed timer, so no pass fires', async () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.afterUnknown(KEY);
    const t = x.armed()[0]!;
    x.lookup.stop();
    expect(x.clearTimer).toHaveBeenCalledWith(t.id);
    expect(x.armed()).toHaveLength(0);
    await flush();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
  });

  it('is idempotent', () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.afterUnknown(KEY);
    x.lookup.stop();
    expect(() => x.lookup.stop()).not.toThrow();
    expect(x.armed()).toHaveLength(0);
  });

  it('makes afterUnknown do nothing', () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.stop();
    x.lookup.afterUnknown(KEY);
    expect(x.armed()).toHaveLength(0);
    expect(x.timers).toHaveLength(0);
  });

  it('makes afterUnknown add no key', () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.stop();
    x.lookup.afterUnknown(KEY);
    expect(x.lookup.pending()).toBe(0);
  });

  it('makes scanOpen resolve and do nothing', async () => {
    const x = driver([committedOrder(KEY)]);
    x.lookup.stop();
    await expect(x.lookup.scanOpen()).resolves.toBeUndefined();
    expect(x.ledger.openOrders).not.toHaveBeenCalled();
    expect(x.timers).toHaveLength(0);
    expect(x.h.onAbsent).not.toHaveBeenCalled();
  });

  it('calls no handler and arms nothing from a pass under way (found)', async () => {
    const x = driver([committedOrder(KEY)]);
    kalshiHas(x.d, KEY);
    let release: (v: number) => void = () => {};
    x.d.userDataTimestamp.mockImplementation(() => new Promise<number>((r) => (release = r)));
    const scan = x.lookup.scanOpen();
    await flush();
    x.lookup.stop();
    release(2_000_000);
    await scan;
    await flush();
    expect(x.h.onFound).not.toHaveBeenCalled();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.armed()).toHaveLength(0);
  });

  it('calls no handler and arms nothing from a pass under way (unsettled)', async () => {
    const x = driver([committedOrder(KEY)]);
    let fail: (e: Error) => void = () => {};
    x.d.userDataTimestamp.mockImplementation(() => new Promise<number>((_r, rej) => (fail = rej)));
    const scan = x.lookup.scanOpen();
    await flush();
    x.lookup.stop();
    fail(new Error('down'));
    await scan;
    await flush();
    expect(x.armed()).toHaveLength(0);
    expect(x.h.onAbsent).not.toHaveBeenCalled();
  });

  it('calls no handler from a pass under way when stop came during the store read', async () => {
    const x = driver([committedOrder('a'), committedOrder('b')]);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    x.ledger.getOrder.mockImplementationOnce(async (k) => {
      await gate;
      return x.store.get(k);
    });
    const scan = x.lookup.scanOpen();
    await flush();
    x.lookup.stop();
    release();
    await scan;
    await flush();
    expect(x.h.onAbsent).not.toHaveBeenCalled();
    expect(x.h.onNeverSent).not.toHaveBeenCalled();
    expect(x.armed()).toHaveLength(0);
  });
});
