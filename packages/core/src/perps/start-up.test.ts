/**
 * The perps start-up (start-up.ts; docs/perps-gateway.md, "5d-3: the start and the margin group", "At start"; decisions 39, 40 and 44's
 * 78a; decision 50's 122a, the app's perps subaccount): a behaviour test for every rule and fail-closed branch. The order client, the
 * group and the subaccount are fakes, and every timer is fired by hand. Synthetic data only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KalshiMarginOrder, MarginCancelOutcome, MarginOrderClient, MarginOrdersRead } from '../kalshi/orders-margin';
import { PERPS_MARKETS } from './limits';
import { createPerpsStartUp, MAX_PAGES, ROUND_GAP_FIRST_MS, ROUND_GAP_MAX_MS, type PerpsStartUpOptions } from './start-up';

const BTC = 'KXBTCPERP';
const ETH = 'KXETHPERP';
// IDs with digits in them: a line holding one fails the no-digit check as well as the no-ID check.
/** The keeper's current group; `HELD` is init's held one, which the keeper replaced (Kalshi had it no longer). */
const GROUP = 'GROUP-c42d9';
const HELD = 'GROUP-b3a17';
const OTHER_GROUP = 'GROUP-e71f3';
const ORDER_A = 'ORDER-7f3a9c11';
const ORDER_B = 'ORDER-0d5e6b22';
const ORDER_C = 'ORDER-5c4b3a21';
const HAND = 'ORDER-9a8b7c66';
const IDS = [GROUP, HELD, OTHER_GROUP, ORDER_A, ORDER_B, ORDER_C, HAND];
/** The app's perps subaccount (synthetic). */
const SUB = 7;
const CANCEL = { priority: 'cancel', subaccount: SUB } as const;

const DONE_LINE = "perps start-up: done; no resting order of the app's is left";
const AGAIN_LINE = 'perps start-up: not done; another round follows';

type OrdersQuery = Parameters<MarginOrderClient['getOrders']>[0];

/** One of the app's resting entries in KXBTCPERP, unless told otherwise. */
const order = (o: Partial<KalshiMarginOrder> = {}): KalshiMarginOrder => ({
  orderId: ORDER_A,
  clientOrderId: 'CLIENT-KEY-b81e2',
  ticker: BTC,
  side: 'bid',
  price: 5_990_000,
  fillCount: 0,
  remainingCount: 100,
  lastUpdateReason: '',
  createdMs: null,
  orderGroupId: GROUP,
  ...o,
});
const page = (orders: KalshiMarginOrder[], cursor = '', skipped = 0): MarginOrdersRead => ({ kind: 'ok', orders, cursor, skipped });

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const boom = (): never => {
  throw new Error('boom ORDER-7f3a9c11');
};
/** Every promise chain the fakes start settles within one turn of the event loop: nothing waits on a real timer. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
};

interface Timer {
  fn: () => void;
  ms: number;
  done: boolean;
}

/** Each test's lines, checked after it: fixed phrases only. */
const linesOfEachTest: string[][] = [];

afterEach(() => {
  for (const logs of linesOfEachTest.splice(0)) {
    for (const line of logs) {
      expect(line).toMatch(/^perps (start-up|press sweep): [^0-9]+$/);
      for (const id of IDS) expect(line).not.toContain(id);
    }
  }
});

function setup(over: Partial<PerpsStartUpOptions> = {}) {
  const timers: Timer[] = [];
  const logs: string[] = [];
  linesOfEachTest.push(logs);
  /** Each market's pages, by the cursor that asks for them ('' the first). */
  const books: Record<string, Record<string, MarginOrdersRead>> = { [BTC]: { '': page([]) }, [ETH]: { '': page([]) } };
  const getOrders = vi.fn(async (q: OrdersQuery): Promise<MarginOrdersRead> => books[q.ticker ?? '']?.[q.cursor ?? ''] ?? { kind: 'failed', code: 'unreadable' });
  const cancel = vi.fn(async (_orderId: string, _q?: { subaccount?: number; priority?: 'cancel' | 'kill' }): Promise<MarginCancelOutcome> => ({ kind: 'canceled', reducedBy: 100 }));
  const groupIds = vi.fn((): readonly (string | undefined)[] => [GROUP]);
  const subaccount = vi.fn((): number | undefined => SUB);
  const clearTimer = vi.fn((x: unknown): void => {
    if (typeof x === 'object' && x !== null) (x as Timer).done = true;
  });
  const s = createPerpsStartUp({
    orders: { getOrders, cancel },
    groupIds,
    subaccount,
    log: (line) => void logs.push(line),
    setTimer: (fn, ms) => {
      const x: Timer = { fn, ms, done: false };
      timers.push(x);
      return x;
    },
    clearTimer,
    ...over,
  });
  const pending = (): Timer[] => timers.filter((x) => !x.done);
  /** Fires the next round's timer (there is at most one), then lets the round settle. */
  const next = async (): Promise<void> => {
    const due = pending();
    expect(due).toHaveLength(1);
    due[0]!.done = true;
    due[0]!.fn();
    await flush();
  };
  /** Runs it and lets the first round settle. */
  const runRound = async (): Promise<void> => {
    s.run();
    await flush();
  };
  const reads = (ticker: string): OrdersQuery[] => getOrders.mock.calls.map((c) => c[0]).filter((q) => q.ticker === ticker);
  return { s, books, getOrders, cancel, groupIds, subaccount, clearTimer, timers, logs, pending, next, runRound, reads };
}
type T = ReturnType<typeof setup>;

function expectNotDoneAndAgain(t: T): void {
  expect(t.s.done()).toBe(false);
  expect(t.pending().map((x) => x.ms)).toEqual([ROUND_GAP_FIRST_MS]);
  expect(t.logs).toContain(AGAIN_LINE);
  expect(t.logs).not.toContain(DONE_LINE);
}

describe('the constants', () => {
  it('a round again after 1 s, doubling to 30 s; at most 20 pages a market; both perps markets', () => {
    expect(ROUND_GAP_FIRST_MS).toBe(1_000);
    expect(ROUND_GAP_MAX_MS).toBe(30_000);
    expect(MAX_PAGES).toBe(20);
    expect([...PERPS_MARKETS]).toEqual([BTC, ETH]);
  });
});

describe('before run()', () => {
  it('nothing is asked, read or cancelled, and done() is false', async () => {
    const t = setup();
    await flush();
    expect(t.s.done()).toBe(false);
    expect(t.groupIds).not.toHaveBeenCalled();
    expect(t.getOrders).not.toHaveBeenCalled();
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.timers).toHaveLength(0);
  });
});

describe('a round', () => {
  it("reads both perps markets' resting orders in the app's subaccount, a page of 1000 each; with none of the app's it is done at once, with one line", async () => {
    const t = setup();
    await t.runRound();
    expect(t.getOrders.mock.calls.map((c) => c[0])).toEqual([
      { ticker: BTC, status: 'resting', limit: 1000, subaccount: SUB },
      { ticker: ETH, status: 'resting', limit: 1000, subaccount: SUB },
    ]);
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.s.done()).toBe(true);
    expect(t.logs).toEqual([DONE_LINE]);
    expect(t.timers).toHaveLength(0);
  });

  it("cancels each of the app's resting orders in both markets, at priority cancel in the app's subaccount; each canceled: done, with no read again", async () => {
    const t = setup();
    t.books[BTC] = { '': page([order(), order({ orderId: HAND, orderGroupId: undefined })]) };
    t.books[ETH] = { '': page([order({ orderId: ORDER_B, ticker: ETH })]) };
    await t.runRound();
    expect(t.cancel.mock.calls).toEqual([
      [ORDER_A, CANCEL],
      [ORDER_B, CANCEL],
    ]);
    expect(t.s.done()).toBe(true);
    expect(t.getOrders).toHaveBeenCalledTimes(2);
    expect(t.timers).toHaveLength(0);
    expect(t.logs).toEqual(["perps start-up: a resting order of the app's was cancelled", "perps start-up: a resting order of the app's was cancelled", DONE_LINE]);
  });

  it("a cancel's not-found proves nothing alone: the round isn't done; while the list still shows the order, no round is; once it doesn't, the next is", async () => {
    const t = setup();
    t.books[BTC] = { '': page([order()]) };
    t.books[ETH] = { '': page([order({ orderId: ORDER_B, ticker: ETH })]) };
    t.cancel.mockImplementation(async (id) => (id === ORDER_B ? { kind: 'not-found' } : { kind: 'canceled', reducedBy: 100 }));
    await t.runRound();
    expect(t.logs).toContain("perps start-up: a cancel found no order of the app's; the next round's read decides");
    expectNotDoneAndAgain(t);
    // still listed (the cancel reached no order, the list shows it resting): not done again
    t.books[BTC] = { '': page([]) };
    await t.next();
    expect(t.cancel.mock.calls.map((c) => c[0])).toEqual([ORDER_A, ORDER_B, ORDER_B]);
    expect(t.s.done()).toBe(false);
    // gone from the list: done, with no cancel more
    t.books[ETH] = { '': page([]) };
    await t.next();
    expect(t.cancel).toHaveBeenCalledTimes(3);
    expect(t.s.done()).toBe(true);
  });

  it('never cancels a hand-placed order (no group, another group, an empty one); with only those, the round is done', async () => {
    const t = setup();
    t.books[BTC] = { '': page([order({ orderId: HAND, orderGroupId: undefined }), order({ orderId: ORDER_B, orderGroupId: OTHER_GROUP })]) };
    t.books[ETH] = { '': page([order({ orderId: ORDER_C, ticker: ETH, orderGroupId: '' })]) };
    await t.runRound();
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.s.done()).toBe(true);
  });

  it('an order a page repeats, or both markets list, is cancelled once', async () => {
    const t = setup();
    t.books[BTC] = { '': page([order(), order()], 'c-one'), 'c-one': page([order()]) };
    t.books[ETH] = { '': page([order()]) };
    await t.runRound();
    expect(t.cancel).toHaveBeenCalledTimes(1);
    expect(t.s.done()).toBe(true);
  });

  it("reads every page by its cursor: the app's order on a later page is cancelled", async () => {
    const t = setup();
    t.books[BTC] = { '': page([order({ orderId: HAND, orderGroupId: undefined })], 'c-one'), 'c-one': page([order()], 'c-two'), 'c-two': page([]) };
    await t.runRound();
    expect(t.reads(BTC)).toEqual([
      { ticker: BTC, status: 'resting', limit: 1000, subaccount: SUB },
      { ticker: BTC, status: 'resting', limit: 1000, cursor: 'c-one', subaccount: SUB },
      { ticker: BTC, status: 'resting', limit: 1000, cursor: 'c-two', subaccount: SUB },
    ]);
    expect(t.cancel.mock.calls).toEqual([[ORDER_A, CANCEL]]);
    expect(t.s.done()).toBe(true);
  });

  it('a list that ends on the last page a round reads (MAX_PAGES) is whole: done', async () => {
    const t = setup();
    const book: Record<string, MarginOrdersRead> = {};
    for (let n = 0; n < MAX_PAGES; n++) book[n === 0 ? '' : `c-${'x'.repeat(n)}`] = page(n === MAX_PAGES - 1 ? [order()] : [], n === MAX_PAGES - 1 ? '' : `c-${'x'.repeat(n + 1)}`);
    t.books[BTC] = book;
    await t.runRound();
    expect(t.reads(BTC)).toHaveLength(MAX_PAGES);
    expect(t.cancel).toHaveBeenCalledTimes(1);
    expect(t.s.done()).toBe(true);
  });

  it("a cursor still given after MAX_PAGES pages: no page more is read, the app's orders found are cancelled, and the round isn't done", async () => {
    const t = setup();
    let n = 0;
    t.getOrders.mockImplementation(async (q) => (q.ticker === BTC ? page(n === 0 ? [order()] : [], `c-${'x'.repeat(++n)}`) : page([])));
    await t.runRound();
    expect(t.reads(BTC)).toHaveLength(MAX_PAGES);
    expect(t.reads(ETH)).toHaveLength(1);
    expect(t.cancel).toHaveBeenCalledTimes(1);
    expectNotDoneAndAgain(t);
    expect(t.logs).toContain('perps start-up: the resting orders had more pages than a round reads');
  });

  it("a cursor that repeats: no page more is read, and the round isn't done", async () => {
    const t = setup();
    t.books[BTC] = { '': page([], 'c-one'), 'c-one': page([], 'c-two'), 'c-two': page([], 'c-one') };
    await t.runRound();
    expect(t.reads(BTC)).toHaveLength(3);
    expectNotDoneAndAgain(t);
    expect(t.logs).toContain('perps start-up: a cursor of the resting orders repeated');
  });

  const NOT_WHOLE: { name: string; read: () => Promise<MarginOrdersRead>; line: string }[] = [
    { name: 'a failed read', read: async () => ({ kind: 'failed', code: 'unreadable' }), line: 'perps start-up: a read of the resting orders failed' },
    {
      name: 'a refused read (no read key)',
      read: async () => ({ kind: 'failed', code: 'no-read-key' }),
      line: 'perps start-up: a read of the resting orders failed',
    },
    { name: 'a read that rejects', read: () => Promise.reject(new Error('boom')), line: 'perps start-up: a read of the resting orders failed' },
    { name: 'a read that throws', read: boom, line: 'perps start-up: a read of the resting orders failed' },
    { name: 'a read that is not a page', read: async () => null as unknown as MarginOrdersRead, line: 'perps start-up: a read of the resting orders failed' },
    {
      name: 'a page whose orders are not a list',
      read: async () => ({ kind: 'ok', orders: {}, cursor: '', skipped: 0 }) as unknown as MarginOrdersRead,
      line: 'perps start-up: a read of the resting orders failed',
    },
    {
      name: 'a page whose cursor is not text',
      read: async () => ({ kind: 'ok', orders: [], cursor: null, skipped: 0 }) as unknown as MarginOrdersRead,
      line: 'perps start-up: a read of the resting orders failed',
    },
    {
      name: 'a page that skipped an order',
      read: async () => page([order()], '', 1),
      line: 'perps start-up: a page of the resting orders had an order it could not read',
    },
    {
      name: "a page whose skipped count isn't a number",
      read: async () => ({ kind: 'ok', orders: [order()], cursor: '', skipped: undefined }) as unknown as MarginOrdersRead,
      line: 'perps start-up: a page of the resting orders had an order it could not read',
    },
    {
      name: "an order of the app's with no order ID",
      read: async () => page([order({ orderId: undefined as unknown as string })]),
      line: "perps start-up: an order of the app's had no order ID",
    },
    {
      name: "an order of the app's with an empty order ID",
      read: async () => page([order({ orderId: '' })]),
      line: "perps start-up: an order of the app's had no order ID",
    },
  ];

  it.each(NOT_WHOLE)(
    "$name in one market: the other is still read and its order cancelled, the round isn't done, and the next, whole, is",
    async ({ read, line }) => {
      const t = setup();
      t.books[ETH] = { '': page([order({ orderId: ORDER_B, ticker: ETH })]) };
      t.getOrders.mockImplementationOnce(read);
      await t.runRound();
      expect(t.reads(ETH)).toHaveLength(1);
      expect(t.cancel).toHaveBeenCalledWith(ORDER_B, CANCEL);
      expect(t.logs).toContain(line);
      expectNotDoneAndAgain(t);
      await t.next();
      expect(t.s.done()).toBe(true);
      expect(t.timers).toHaveLength(1);
    },
  );

  it("a page that skipped an order still has the app's orders it read cancelled", async () => {
    const t = setup();
    t.books[BTC] = { '': page([order()], '', 1) };
    await t.runRound();
    expect(t.cancel).toHaveBeenCalledWith(ORDER_A, CANCEL);
    expectNotDoneAndAgain(t);
  });

  const UNCONFIRMED: { name: string; cancel: () => Promise<MarginCancelOutcome> }[] = [
    { name: 'refused by Kalshi', cancel: async () => ({ kind: 'refused', status: 429, code: 'too_many_requests' }) },
    { name: 'refused locally', cancel: async () => ({ kind: 'refused', status: 0, code: 'not-sent' }) },
    { name: 'of unknown outcome', cancel: async () => ({ kind: 'unknown' }) },
    { name: 'that rejects', cancel: () => Promise.reject(new Error('boom')) },
    { name: 'that throws', cancel: boom },
    { name: 'that answers nothing readable', cancel: async () => undefined as unknown as MarginCancelOutcome },
  ];

  it.each(UNCONFIRMED)("a cancel $name: the other cancels still go, the round isn't done, and the next round cancels again", async ({ cancel }) => {
    const t = setup();
    t.books[BTC] = { '': page([order(), order({ orderId: ORDER_B })]) };
    t.cancel.mockImplementationOnce(cancel);
    await t.runRound();
    expect(t.cancel.mock.calls.map((c) => c[0])).toEqual([ORDER_A, ORDER_B]);
    expect(t.logs).toContain("perps start-up: a cancel of a resting order of the app's did not confirm");
    expectNotDoneAndAgain(t);
    await t.next();
    expect(t.cancel.mock.calls.map((c) => c[0])).toEqual([ORDER_A, ORDER_B, ORDER_A, ORDER_B]);
    expect(t.s.done()).toBe(true);
  });

  it("every cancel confirmed, but the second market's read failed: not done", async () => {
    const t = setup();
    t.books[BTC] = { '': page([order()]) };
    delete t.books[ETH];
    await t.runRound();
    expect(t.cancel).toHaveBeenCalledTimes(1);
    expectNotDoneAndAgain(t);
  });
});

describe("the app's groups, asked at each round", () => {
  it('an order in the held group and one in the current group are both cancelled; a hand order in neither is left', async () => {
    const t = setup();
    t.groupIds.mockReturnValue([HELD, GROUP]);
    t.books[BTC] = { '': page([order({ orderGroupId: HELD }), order({ orderId: HAND, orderGroupId: OTHER_GROUP }), order({ orderId: ORDER_C, orderGroupId: undefined })]) };
    t.books[ETH] = { '': page([order({ orderId: ORDER_B, ticker: ETH, orderGroupId: GROUP })]) };
    await t.runRound();
    expect(t.cancel.mock.calls).toEqual([
      [ORDER_A, CANCEL],
      [ORDER_B, CANCEL],
    ]);
    expect(t.s.done()).toBe(true);
  });

  it('the same group given twice is one group: each of its orders is cancelled once', async () => {
    const t = setup();
    t.groupIds.mockReturnValue([GROUP, GROUP]);
    t.books[BTC] = { '': page([order()]) };
    await t.runRound();
    expect(t.cancel).toHaveBeenCalledTimes(1);
    expect(t.s.done()).toBe(true);
  });

  const ONE_USABLE: { name: string; ids: readonly (string | undefined)[] }[] = [
    { name: 'no held group, the current one', ids: [undefined, GROUP] },
    { name: 'an empty held one, the current one', ids: ['', GROUP] },
    { name: 'a held one not text, the current one', ids: [42 as unknown as string, GROUP] },
    { name: 'the held one, no current one yet', ids: [GROUP, undefined] },
  ];

  it.each(ONE_USABLE)('one usable ID is enough ($name): its orders are cancelled, and the round is done', async ({ ids }) => {
    const t = setup();
    t.groupIds.mockReturnValue(ids);
    t.books[BTC] = { '': page([order(), order({ orderId: HAND, orderGroupId: OTHER_GROUP })]) };
    await t.runRound();
    expect(t.cancel.mock.calls).toEqual([[ORDER_A, CANCEL]]);
    expect(t.s.done()).toBe(true);
  });

  it('an order with an empty group is never the app\'s, even with an empty ID in the list', async () => {
    const t = setup();
    t.groupIds.mockReturnValue(['', GROUP]);
    t.books[BTC] = { '': page([order({ orderId: HAND, orderGroupId: '' })]) };
    await t.runRound();
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.s.done()).toBe(true);
  });

  const NO_GROUP: { name: string; arrange: (t: T) => void }[] = [
    { name: 'an empty list', arrange: (t) => t.groupIds.mockReturnValueOnce([]) },
    { name: 'none yet', arrange: (t) => t.groupIds.mockReturnValueOnce([undefined, undefined]) },
    { name: 'empty ones', arrange: (t) => t.groupIds.mockReturnValueOnce(['', '']) },
    { name: 'none that is text', arrange: (t) => t.groupIds.mockReturnValueOnce([42 as unknown as string, null as unknown as string]) },
    { name: 'an answer that is not a list (a lone ID)', arrange: (t) => t.groupIds.mockReturnValueOnce(GROUP as unknown as string[]) },
    { name: 'an answer that is not a list (undefined)', arrange: (t) => t.groupIds.mockReturnValueOnce(undefined as unknown as string[]) },
    { name: 'a look that throws', arrange: (t) => t.groupIds.mockImplementationOnce(boom) },
  ];

  it.each(NO_GROUP)("$name: nothing read or cancelled, the round isn't done; once a group is there, the next round is", async ({ arrange }) => {
    const t = setup();
    t.books[BTC] = { '': page([order()]) };
    arrange(t);
    await t.runRound();
    expect(t.getOrders).not.toHaveBeenCalled();
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.logs).toEqual(['perps start-up: no margin group yet', AGAIN_LINE]);
    expectNotDoneAndAgain(t);
    await t.next();
    expect(t.cancel).toHaveBeenCalledWith(ORDER_A, CANCEL);
    expect(t.s.done()).toBe(true);
  });

  it("an order is the app's by the groups of its round: asked once a round, a new group's orders are the next round's", async () => {
    const t = setup();
    t.groupIds.mockReturnValueOnce([HELD]);
    t.books[BTC] = { '': page([order(), order({ orderId: ORDER_B, orderGroupId: HELD })]) };
    t.getOrders.mockImplementation(async (q) => (q.ticker === ETH && t.groupIds.mock.calls.length === 1 ? { kind: 'failed', code: 'unreadable' } : (t.books[q.ticker ?? '']?.[q.cursor ?? ''] ?? page([]))));
    await t.runRound();
    expect(t.groupIds).toHaveBeenCalledTimes(1);
    expect(t.cancel.mock.calls.map((c) => c[0])).toEqual([ORDER_B]);
    expectNotDoneAndAgain(t);
    await t.next();
    expect(t.groupIds).toHaveBeenCalledTimes(2);
    expect(t.cancel.mock.calls.map((c) => c[0])).toEqual([ORDER_B, ORDER_A]);
    expect(t.s.done()).toBe(true);
  });
});

describe("the app's perps subaccount (decision 50's 122a)", () => {
  it.each([undefined, 0])("with none (%s): nothing read or cancelled, the round isn't done; once it is there, the next round is", async (none) => {
    const t = setup();
    t.books[BTC] = { '': page([order()]) };
    t.subaccount.mockReturnValueOnce(none);
    await t.runRound();
    expect(t.getOrders).not.toHaveBeenCalled();
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.logs).toEqual(['perps start-up: no perps subaccount yet', AGAIN_LINE]);
    expectNotDoneAndAgain(t);
    await t.next();
    expect(t.getOrders.mock.calls.map((c) => c[0].subaccount)).toEqual([SUB, SUB]);
    expect(t.cancel.mock.calls).toEqual([[ORDER_A, CANCEL]]);
    expect(t.s.done()).toBe(true);
  });

  it("an order in the held group (made in the primary before 122a) found in the app's subaccount is the app's too", async () => {
    const t = setup();
    t.groupIds.mockReturnValue([HELD, GROUP]);
    t.books[BTC] = { '': page([order({ orderGroupId: HELD }), order({ orderId: ORDER_B, orderGroupId: GROUP })]) };
    await t.runRound();
    expect(t.cancel.mock.calls).toEqual([
      [ORDER_A, CANCEL],
      [ORDER_B, CANCEL],
    ]);
    expect(t.s.done()).toBe(true);
  });
});

describe('the rounds', () => {
  it('a round that is not done is followed by another, 1 s after the first, the gap doubling to 30 s', async () => {
    const t = setup();
    t.getOrders.mockResolvedValue({ kind: 'failed', code: 'unreadable' });
    await t.runRound();
    const gaps: number[] = [];
    for (let i = 0; i < 8; i++) {
      gaps.push(t.pending()[0]!.ms);
      await t.next();
    }
    expect(gaps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    expect(t.getOrders).toHaveBeenCalledTimes(2 * 9);
    expect(t.s.done()).toBe(false);
  });

  it('run() goes once: a second call while the round runs, or after it, does nothing', async () => {
    const t = setup();
    const held = deferred<MarginOrdersRead>();
    t.getOrders.mockReturnValueOnce(held.promise);
    t.s.run();
    t.s.run();
    held.resolve(page([]));
    await flush();
    expect(t.getOrders).toHaveBeenCalledTimes(2);
    expect(t.s.done()).toBe(true);
    t.s.run();
    await flush();
    expect(t.getOrders).toHaveBeenCalledTimes(2);
    expect(t.groupIds).toHaveBeenCalledTimes(1);
  });

  it('once done, nothing more runs: no timer, no read, and the done line once', async () => {
    const t = setup();
    await t.runRound();
    await flush();
    expect(t.timers).toHaveLength(0);
    expect(t.getOrders).toHaveBeenCalledTimes(2);
    expect(t.logs.filter((l) => l === DONE_LINE)).toHaveLength(1);
  });

  it('done() is false while the first round runs', async () => {
    const t = setup();
    const held = deferred<MarginOrdersRead>();
    t.getOrders.mockReturnValueOnce(held.promise);
    t.s.run();
    await flush();
    expect(t.s.done()).toBe(false);
    held.resolve(page([]));
    await flush();
    expect(t.s.done()).toBe(true);
  });

  it("without a setTimer, the next round waits on the runtime's timer, which stop() clears", async () => {
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const t = setup({ setTimer: undefined, clearTimer: undefined });
      t.getOrders.mockResolvedValue({ kind: 'failed', code: 'unreadable' });
      await t.runRound();
      const call = set.mock.calls.find((c) => c[1] === ROUND_GAP_FIRST_MS);
      expect(call).toBeDefined();
      const handle = set.mock.results[set.mock.calls.indexOf(call!)]!.value as unknown;
      t.s.stop();
      expect(clear).toHaveBeenCalledWith(handle);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });
});

describe('stop()', () => {
  it("clears the next round's timer: nothing is read after, and done() stays false", async () => {
    const t = setup();
    t.getOrders.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    await t.runRound();
    const calls = t.getOrders.mock.calls.length;
    t.s.stop();
    expect(t.clearTimer).toHaveBeenCalledTimes(1);
    expect(t.pending()).toHaveLength(0);
    await flush();
    expect(t.getOrders).toHaveBeenCalledTimes(calls);
    expect(t.s.done()).toBe(false);
  });

  it("a timer that fires anyway after stop() (a clearTimer that didn't take) starts no round", async () => {
    const t = setup({ clearTimer: () => undefined });
    t.getOrders.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    await t.runRound();
    const calls = t.getOrders.mock.calls.length;
    t.s.stop();
    await t.next();
    expect(t.getOrders).toHaveBeenCalledTimes(calls);
    expect(t.groupIds).toHaveBeenCalledTimes(1);
    expect(t.s.done()).toBe(false);
  });

  it('during a read: no page more, no cancel, no done, no timer and no line after', async () => {
    const t = setup();
    const held = deferred<MarginOrdersRead>();
    t.getOrders.mockReturnValueOnce(held.promise);
    t.s.run();
    await flush();
    t.s.stop();
    held.resolve(page([order()], 'c-one'));
    await flush();
    expect(t.getOrders).toHaveBeenCalledTimes(1);
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.s.done()).toBe(false);
    expect(t.timers).toHaveLength(0);
    expect(t.logs).toEqual([]);
  });

  it('during a read that rejects: nothing after either', async () => {
    const t = setup();
    let fail!: (e: unknown) => void;
    t.getOrders.mockReturnValueOnce(new Promise<MarginOrdersRead>((_r, rej) => (fail = rej)));
    t.s.run();
    await flush();
    t.s.stop();
    fail(new Error('boom'));
    await flush();
    expect(t.getOrders).toHaveBeenCalledTimes(1);
    expect(t.timers).toHaveLength(0);
    expect(t.logs).toEqual([]);
  });

  it('during a cancel: no later cancel, no done, no timer and no line after', async () => {
    const t = setup();
    t.books[BTC] = { '': page([order(), order({ orderId: ORDER_B })]) };
    const held = deferred<MarginCancelOutcome>();
    t.cancel.mockReturnValueOnce(held.promise);
    t.s.run();
    await flush();
    t.s.stop();
    held.resolve({ kind: 'canceled', reducedBy: 100 });
    await flush();
    expect(t.cancel).toHaveBeenCalledTimes(1);
    expect(t.s.done()).toBe(false);
    expect(t.timers).toHaveLength(0);
    expect(t.logs).toEqual([]);
  });

  it('between the two markets: the second market is never read', async () => {
    let s: ReturnType<typeof createPerpsStartUp> | undefined;
    const t = setup({ log: (line) => void (line.includes('could not read') && s?.stop()) });
    s = t.s;
    t.books[BTC] = { '': page([], '', 1) };
    t.books[ETH] = { '': page([order({ orderId: ORDER_B, ticker: ETH })]) };
    await t.runRound();
    expect(t.reads(BTC)).toHaveLength(1);
    expect(t.reads(ETH)).toHaveLength(0);
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.s.done()).toBe(false);
    expect(t.timers).toHaveLength(0);
  });

  it('after the last read and before the first cancel: nothing is cancelled', async () => {
    let s: ReturnType<typeof createPerpsStartUp> | undefined;
    const t = setup({ log: (line) => void (line.includes('could not read') && s?.stop()) });
    s = t.s;
    t.books[BTC] = { '': page([order()]) };
    t.books[ETH] = { '': page([], '', 1) };
    await t.runRound();
    expect(t.getOrders).toHaveBeenCalledTimes(2);
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.s.done()).toBe(false);
    expect(t.timers).toHaveLength(0);
  });

  it('run() after stop() does nothing', async () => {
    const t = setup();
    t.s.stop();
    await t.runRound();
    expect(t.groupIds).not.toHaveBeenCalled();
    expect(t.getOrders).not.toHaveBeenCalled();
    expect(t.s.done()).toBe(false);
  });

  it('after done, stop() leaves done() true and clears nothing', async () => {
    const t = setup();
    await t.runRound();
    t.s.stop();
    expect(t.s.done()).toBe(true);
    expect(t.clearTimer).not.toHaveBeenCalled();
  });
});

describe('nothing throws', () => {
  it('a log that throws: the round goes on and is done', async () => {
    const t = setup({ log: boom });
    t.books[BTC] = { '': page([order()]) };
    await t.runRound();
    expect(t.cancel).toHaveBeenCalledTimes(1);
    expect(t.s.done()).toBe(true);
  });

  it("a setTimer that throws: run() doesn't, and the start-up stays not done (entries stay refused)", async () => {
    const t = setup({ setTimer: boom });
    t.getOrders.mockResolvedValue({ kind: 'failed', code: 'unreadable' });
    expect(() => t.s.run()).not.toThrow();
    await flush();
    expect(t.s.done()).toBe(false);
    expect(t.logs).toContain('perps start-up: the next round could not be timed');
  });

  it("a clearTimer that throws: stop() doesn't", async () => {
    const t = setup({ clearTimer: boom });
    t.getOrders.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    await t.runRound();
    expect(() => t.s.stop()).not.toThrow();
    expect(t.s.done()).toBe(false);
  });
});

describe("the same rounds at a press (decision 52's 143a)", () => {
  it("a press's sweep: its own label, the kill priority, and onDone once when nothing of the app's is left", async () => {
    const onDone = vi.fn();
    const t = setup({ label: 'perps press sweep', priority: 'kill', noneIsDone: true, onDone });
    t.books[BTC] = { '': page([order()]) };
    await t.runRound();
    expect(t.cancel.mock.calls).toEqual([[ORDER_A, { priority: 'kill', subaccount: SUB }]]);
    expect(t.s.done()).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(t.logs.at(-1)).toBe("perps press sweep: done; no resting order of the app's is left");
    expect(t.logs.every((l) => l.startsWith('perps press sweep: '))).toBe(true);
  });

  it('with noneIsDone, no subaccount or no group is done at once, with nothing read; without it, the round waits', async () => {
    for (const over of [{ subaccount: () => undefined }, { groupIds: () => [] }] as Partial<PerpsStartUpOptions>[]) {
      const onDone = vi.fn();
      const press = setup({ ...over, noneIsDone: true, onDone, label: 'perps press sweep' });
      await press.runRound();
      expect(press.s.done()).toBe(true);
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(press.getOrders).not.toHaveBeenCalled();
      const start = setup(over);
      await start.runRound();
      expect(start.s.done()).toBe(false);
      expect(start.pending()).toHaveLength(1);
    }
  });

  it('onDone is told only when done, and a throw from it is a line', async () => {
    const onDone = vi.fn(() => {
      throw new Error('done');
    });
    const t = setup({ onDone });
    t.getOrders.mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    await t.runRound();
    expect(onDone).not.toHaveBeenCalled();
    await t.next();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(t.logs).toContain('perps start-up: the end could not be told');
  });
});
