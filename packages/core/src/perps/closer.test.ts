/**
 * The perps gateway, part 5d-2: the closes (closer.ts; docs/perps-gateway.md, "5d-2: the closes"; decisions 33, 37, 38, 41, 44 and
 * 45): a behaviour test for every rule, limit and fail-closed branch. The order client, the reads, the entry part's cancels and
 * subaccount, the alarm and the alert are fakes, and every timer is fired by hand. Synthetic data only: the market numbers are
 * limits.test.ts's KXBTCPERP.
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PerpPosition } from '../kalshi/margin-account';
import type {
  ExitTriggerRequest,
  ExitTriggerSetOutcome,
  ExitTriggersRead,
  KalshiExitTrigger,
  MarginCancelOutcome,
  MarginCreateOutcome,
  MarginOrderRead,
  MarginOrderRequest,
  MarginOrdersRead,
} from '../kalshi/orders-margin';
import type { MarginFill } from '../live/private-margin-messages';
import {
  CANCEL_WAIT_MS,
  createPerpsCloser,
  LAG_GAP_MS,
  LAG_MAX_MS,
  QUICK_GAP_MS,
  QUICK_TRIES,
  READ_DEADLINE_MS,
  SLOW_GAP_MS,
  type PerpsCloser,
  type PerpsCloseResult,
  type PerpsCloserOptions,
} from './closer';
import { createPerpsGateway, type PerpsPlaceResult } from './gateway';
import { CLOSE_SLIPPAGE_BPS, closeLimitPrice, type PerpEntryIntent, type PerpMarketView } from './limits';

const TICKER = 'KXBTCPERP';
const OTHER_TICKER = 'KXETHPERP';
// IDs with digits in them: a line holding one fails the no-digit check as well as the no-ID check.
const ORDER_ID = 'ORDER-7f3a9c11';
const KEY = 'CLIENT-KEY-b81e2';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// limits.test.ts's KXBTCPERP: $6.0413 mark, $6.0416 bid, $6.0420 ask, a $0.0001 tick, whole contracts, 1 at least.
const MARKET: PerpMarketView = { ticker: TICKER, active: true, tickSize: 100, minimumQuantity: 100, fractional: false, markPrice: 6_041_300, bestBid: 6_041_600, bestAsk: 6_042_000 };
/** A long's close sells: 1% under the $6.0416 bid, on the tick grid on the near side ($5.981184 up to $5.9812). */
const LONG_CLOSE_PRICE = 5_981_200;
/** A short's close buys: 1% over the $6.0420 ask, on the tick grid on the near side ($6.10242 down to $6.1024). */
const SHORT_CLOSE_PRICE = 6_102_400;

/** The subaccount the feed named on the app's entry fills, and another one (a hand position's). */
const OWN_SUB = 7;
const HAND_SUB = 8;

/** 3 contracts long on isolated margin (subaccount 1). */
const position = (o: Partial<PerpPosition> = {}): PerpPosition => ({
  subaccount: 1,
  subaccountType: 'isolated',
  ticker: TICKER,
  position: 300,
  entryPrice: 6_042_000,
  unrealizedPnl: 0,
  marginUsed: 1_000_000,
  fees: 30_000,
  roe: null,
  isPortfolio: false,
  ...o,
});
const placed = (fillCount: number, remainingCount = 0): MarginCreateOutcome => ({ kind: 'placed', orderId: ORDER_ID, clientOrderId: KEY, fillCount, remainingCount });

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
/** A failure whose message holds an order ID and a price: a line that passed an error's text on would fail the lines' check. */
const boom = (): never => {
  throw new Error('boom ORDER-7f3a9c11 6042000');
};
/** A value that is not the plain answer a look wants, passed where the type says boolean. */
const notPlain = <V>(v: V): boolean => v as unknown as boolean;
/** Every promise chain the fakes start settles within one turn of the event loop: nothing waits on a real timer. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
};

const BEGINS = 'perps closer: a close begins; cancelling the resting entries first';
const CANCEL_FAILED = "perps closer: the resting entries couldn't be cancelled first; the close goes on";
const FLAT = 'perps closer: the position is flat; the close ends';
const COVERED = "perps closer: the close's own fills cover the position; the close ends";
const WHOLE = 'perps closer: a close filled whole';
const PART = 'perps closer: a close filled in part';
const NOTHING = 'perps closer: a close filled nothing';
const NO_BOOK = 'perps closer: no book to close against; trying again';
const CANCELS_ONLY = 'perps closer: the trading key is held for cancels only; trying again';
const READS_FAILED = 'perps closer: the reads for a close failed; trying again';
const UNKNOWN = 'perps closer: a close has an unknown outcome; the next try reads the position';
const NOT_FILLING = "perps closer: a close isn't filling; the owner is alerted, and it goes on trying";
const CANNOT_TRADE = 'perps closer: nothing can trade in this run; the close ends';
/** A try that threw: a read that rejected or held what isn't one, or no client order ID. */
const TRY_FAILED = 'perps closer: a try failed; trying again';
const NOT_YET = 'perps closer: the reads show no position yet; trying again';

interface Timer {
  fn: () => void;
  ms: number;
  done: boolean;
}

/** Each test's lines, checked after it: fixed phrases only. */
const linesOfEachTest: string[][] = [];

function setup(over: Partial<PerpsCloserOptions> = {}) {
  const timers: Timer[] = [];
  const logs: string[] = [];
  linesOfEachTest.push(logs);
  let keys = 0;
  const orders = {
    /** Kalshi fills a close whole by default. */
    create: vi.fn(async (r: MarginOrderRequest, _o?: { mayStillSend?: () => boolean }): Promise<MarginCreateOutcome> => placed(r.count)),
  };
  const reads = {
    market: vi.fn(async (_ticker: string): Promise<PerpMarketView> => MARKET),
    /** The app's 3 contracts long, on isolated margin; a read that lags the close's fills keeps showing them. */
    positions: vi.fn(async (): Promise<PerpPosition[]> => [position()]),
  };
  const ordersKeyAllows = vi.fn((): boolean => true);
  const alarm = { note: vi.fn((): void => undefined) };
  const cancelEntries = vi.fn(async (_ticker: string): Promise<void> => undefined);
  const ownSubaccount = vi.fn((_ticker: string): number | undefined => undefined);
  const alert = vi.fn((_what: 'close-not-filling'): void => undefined);
  const clearTimer = vi.fn((x: unknown): void => {
    if (typeof x === 'object' && x !== null) (x as Timer).done = true;
  });
  const options: PerpsCloserOptions = {
    environment: 'production',
    synthetic: false,
    orders,
    reads,
    ordersKeyAllows,
    alarm,
    cancelEntries,
    ownSubaccount,
    alert,
    newOrderKey: () => (++keys === 1 ? KEY : `${KEY}-${keys}`),
    setTimer: (fn, ms) => {
      const x: Timer = { fn, ms, done: false };
      timers.push(x);
      return x;
    },
    clearTimer,
    log: (line) => void logs.push(line),
    ...over,
  };
  const closer = createPerpsCloser(options);
  const pending = (ms: number): Timer[] => timers.filter((x) => !x.done && x.ms === ms);
  /** Fires every timer of `ms` pending now (not those it starts), then lets what they start settle. */
  const fire = async (ms: number): Promise<void> => {
    for (const x of pending(ms)) {
      x.done = true;
      x.fn();
    }
    await flush();
  };
  /** Starts the owner's Close without waiting for it; its result lands in `result`. */
  const start = (ticker = TICKER): { promise: Promise<PerpsCloseResult>; result: () => PerpsCloseResult | undefined } => {
    let result: PerpsCloseResult | undefined;
    const promise = closer.close(ticker);
    void promise.then((r) => {
      result = r;
    });
    return { promise, result: () => result };
  };
  /** The tries made so far: each reads the market once. */
  const tries = (): number => reads.market.mock.calls.length;
  const sent = (): MarginOrderRequest[] => orders.create.mock.calls.map((c) => c[0]);
  return { closer, options, orders, reads, ordersKeyAllows, alarm, cancelEntries, ownSubaccount, alert, clearTimer, timers, logs, pending, fire, start, tries, sent };
}
type T = ReturnType<typeof setup>;

function expectNothingReadOrSent(t: T): void {
  expect(t.reads.market).not.toHaveBeenCalled();
  expect(t.reads.positions).not.toHaveBeenCalled();
  expect(t.orders.create).not.toHaveBeenCalled();
}

afterEach(() => {
  // Lines are fixed phrases with counts only (the header): never an order ID, a client order ID, a price, a count or a market.
  for (const logs of linesOfEachTest.splice(0)) {
    for (const line of logs) {
      expect(line).toMatch(/^perps closer: [^0-9]+$/);
      for (const id of [ORDER_ID, KEY, TICKER, OTHER_TICKER]) expect(line).not.toContain(id);
    }
  }
});

describe("the prices the tests use are limits.ts's", () => {
  it("a long's close at 1% under the bid, a short's at 1% over the ask, on the tick grid", () => {
    expect(CLOSE_SLIPPAGE_BPS).toBe(100);
    expect(closeLimitPrice('ask', MARKET)).toBe(LONG_CLOSE_PRICE);
    expect(closeLimitPrice('bid', MARKET)).toBe(SHORT_CLOSE_PRICE);
  });
});

describe('one close per market at a time', () => {
  it('a second ask while one runs joins it: one cancel, one read, one order; both answers are the close\'s; closing() is true only while it runs', async () => {
    const t = setup();
    const held = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(held.promise);
    expect(t.closer.closing(TICKER)).toBe(false);
    const first = t.closer.close(TICKER);
    expect(t.closer.closing(TICKER)).toBe(true);
    expect(t.closer.closing(OTHER_TICKER)).toBe(false);
    await flush();
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    const second = t.closer.close(TICKER);
    t.closer.closeAtOnce(TICKER, 'stop-refused');
    t.closer.closeAtOnce(TICKER, 'stop-unconfirmed');
    expect(second).toBe(first);
    await flush();
    expect(t.cancelEntries).toHaveBeenCalledTimes(1);
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expect(t.reads.positions).toHaveBeenCalledTimes(1);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.closer.closing(TICKER)).toBe(true);
    held.resolve(placed(300));
    expect(await first).toEqual({ kind: 'closed' });
    expect(await second).toEqual({ kind: 'closed' });
    expect(t.closer.closing(TICKER)).toBe(false);
    expect(t.logs.filter((l) => l === BEGINS)).toHaveLength(1);
  });

  it('an ask after a close ended starts a new close: its own cancels and reads', async () => {
    const t = setup();
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.cancelEntries).toHaveBeenCalledTimes(2);
    expect(t.orders.create).toHaveBeenCalledTimes(2);
  });

  it('a close at once starts a close too, and the owner\'s Close joins it', async () => {
    const t = setup();
    t.closer.closeAtOnce(TICKER, 'stop-refused');
    expect(t.closer.closing(TICKER)).toBe(true); // told as closing before anything of it runs
    expect(t.cancelEntries).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(t.cancelEntries).toHaveBeenCalledWith(TICKER);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.closer.closing(TICKER)).toBe(false);
  });

  it("each market's close is its own: another market's runs beside it, with its own cancels and reads", async () => {
    const t = setup();
    const held = deferred<void>();
    t.cancelEntries.mockImplementation((ticker) => (ticker === TICKER ? held.promise : Promise.resolve()));
    const btc = t.start(TICKER);
    const eth = t.start(OTHER_TICKER);
    expect(t.closer.closing(TICKER)).toBe(true);
    expect(t.closer.closing(OTHER_TICKER)).toBe(true);
    await flush();
    // The ETH close read its market and found no position of the app's there (the read holds BTC's): done.
    expect(t.reads.market).toHaveBeenCalledWith(OTHER_TICKER);
    expect(eth.result()).toEqual({ kind: 'closed' });
    expect(t.closer.closing(OTHER_TICKER)).toBe(false);
    expect(t.closer.closing(TICKER)).toBe(true);
    expect(btc.result()).toBeUndefined();
    held.resolve();
    expect(await btc.promise).toEqual({ kind: 'closed' });
    expect(t.cancelEntries.mock.calls).toEqual([[TICKER], [OTHER_TICKER]]);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]!.ticker).toBe(TICKER);
  });

  it.each([
    { name: 'empty', ticker: '' },
    { name: 'not text', ticker: 42 as unknown as string },
  ])('a ticker that is $name: the owner\'s Close is done at once and a close at once does nothing', async ({ ticker }) => {
    const t = setup();
    expect(() => t.closer.closeAtOnce(ticker, 'stop-refused')).not.toThrow();
    expect(await t.closer.close(ticker)).toEqual({ kind: 'closed' });
    await flush();
    expect(t.cancelEntries).not.toHaveBeenCalled();
    expectNothingReadOrSent(t);
    expect(t.logs).toEqual([]);
  });
});

describe('first, the resting entries (decision 37)', () => {
  it('the entry part cancels them for the market, and the close waits for it before any read', async () => {
    const t = setup();
    const held = deferred<void>();
    t.cancelEntries.mockReturnValueOnce(held.promise);
    const run = t.start();
    await flush();
    expect(t.cancelEntries).toHaveBeenCalledTimes(1);
    expect(t.cancelEntries).toHaveBeenCalledWith(TICKER);
    expectNothingReadOrSent(t);
    expect(t.closer.closing(TICKER)).toBe(true);
    held.resolve();
    expect(await run.promise).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.logs).toEqual([BEGINS, WHOLE, COVERED]);
  });

  it('cancels that never answer are cut off at CANCEL_WAIT_MS, and the close goes on', async () => {
    const t = setup();
    t.cancelEntries.mockReturnValueOnce(never());
    const run = t.start();
    await flush();
    expectNothingReadOrSent(t);
    expect(t.pending(CANCEL_WAIT_MS)).toHaveLength(1);
    await t.fire(CANCEL_WAIT_MS);
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expect(run.result()).toEqual({ kind: 'closed' });
  });

  it.each([
    { name: 'reject', cancel: (): Promise<void> => Promise.reject(new Error('boom ORDER-7f3a9c11')) },
    { name: 'throw', cancel: (): Promise<void> => boom() },
  ])('cancels that $name do not hold the close back: a line says so, and it goes on', async ({ cancel }) => {
    const t = setup();
    t.cancelEntries.mockImplementationOnce(cancel);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.logs).toEqual([BEGINS, CANCEL_FAILED, WHOLE, COVERED]);
  });
});

describe('a run that cannot trade (decision 41)', () => {
  it.each([
    { name: 'a synthetic run', over: { synthetic: true } },
    { name: 'synthetic given as text', over: { synthetic: 'false' } },
    { name: 'synthetic left out', over: { synthetic: undefined } },
    { name: 'the demo environment', over: { environment: 'demo' } },
    { name: 'production in capitals', over: { environment: 'Production' } },
    { name: 'no environment', over: { environment: undefined } },
  ] as { name: string; over: Partial<PerpsCloserOptions> }[])('$name: the close ends at once, refused simulated, with nothing cancelled, read or sent', async ({ over }) => {
    const t = setup(over);
    t.closer.closeAtOnce(TICKER, 'not-isolated');
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'refused', reason: 'simulated' });
    await flush();
    expect(t.cancelEntries).not.toHaveBeenCalled();
    expect(t.ownSubaccount).not.toHaveBeenCalled();
    expectNothingReadOrSent(t);
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closer.closing(TICKER)).toBe(false);
    expect(t.logs).toEqual([CANNOT_TRADE]);
  });
});

describe("the app's own position (decision 45)", () => {
  it("with the subaccount the feed named: only that subaccount's position is closed, whatever its kind", async () => {
    const t = setup();
    t.ownSubaccount.mockReturnValue(OWN_SUB);
    t.reads.positions.mockResolvedValue([position({ subaccount: HAND_SUB, position: 500 }), position({ subaccount: OWN_SUB, subaccountType: 'cross', position: -200 })]);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.ownSubaccount).toHaveBeenCalledWith(TICKER);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ side: 'bid', count: 200 });
  });

  it('subaccount 0 named is a subaccount like any other', async () => {
    const t = setup();
    t.ownSubaccount.mockReturnValue(0);
    t.reads.positions.mockResolvedValue([position({ subaccount: 1, position: 500 }), position({ subaccount: 0, position: 100 })]);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ side: 'ask', count: 100 });
  });

  it.each([
    { name: "the owner's Close", ask: (t: T): Promise<PerpsCloseResult> => t.closer.close(TICKER) },
    {
      name: 'a close at once for a position not on isolated margin',
      ask: (t: T): Promise<PerpsCloseResult> => {
        t.closer.closeAtOnce(TICKER, 'not-isolated');
        return t.closer.close(TICKER);
      },
    },
  ])("with the subaccount named, a hand position in another subaccount is never closed ($name): with only that, the close is done, nothing sent", async ({ ask }) => {
    const t = setup();
    t.ownSubaccount.mockReturnValue(OWN_SUB);
    t.reads.positions.mockResolvedValue([position({ subaccount: HAND_SUB, position: 500 }), position({ subaccount: HAND_SUB + 1, subaccountType: 'cross', position: -300 })]);
    expect(await ask(t)).toEqual({ kind: 'closed' });
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.logs).toEqual([BEGINS, FLAT]);
  });

  it('with none named: the isolated positions only, never one on cross (a hand position)', async () => {
    const t = setup();
    t.reads.positions.mockResolvedValue([position({ subaccount: HAND_SUB, subaccountType: 'cross', position: 500 }), position({ subaccount: 2, subaccountType: 'isolated', position: 300 })]);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ side: 'ask', count: 300 });
  });

  it.each([
    { name: "the owner's Close", ask: (t: T): void => void t.closer.close(TICKER) },
    { name: 'a close at once for a stop Kalshi refused', ask: (t: T): void => t.closer.closeAtOnce(TICKER, 'stop-refused') },
    { name: 'a close at once for a stop never confirmed', ask: (t: T): void => t.closer.closeAtOnce(TICKER, 'stop-unconfirmed') },
  ])('with none named, only positions on cross or another kind ($name): the close is done, nothing sent', async ({ ask }) => {
    const t = setup();
    t.reads.positions.mockResolvedValue([position({ subaccountType: 'cross', position: 500 }), position({ subaccount: 3, subaccountType: 'portfolio', position: 200 })]);
    ask(t);
    await flush();
    expect(t.closer.closing(TICKER)).toBe(false);
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.logs).toEqual([BEGINS, FLAT]);
  });

  it('with none named, a close asked for a position not on isolated margin (decision 38) closes one on cross too', async () => {
    const t = setup();
    t.reads.positions.mockResolvedValue([position({ subaccountType: 'cross', position: -500 })]);
    t.closer.closeAtOnce(TICKER, 'not-isolated');
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ side: 'bid', count: 500, price: SHORT_CLOSE_PRICE });
  });

  it("a 'not-isolated' ask that joins a running close widens it from its next read", async () => {
    const t = setup();
    t.reads.positions.mockResolvedValue([position({ subaccountType: 'cross', position: 500 })]);
    const held = deferred<void>();
    t.cancelEntries.mockReturnValueOnce(held.promise);
    const run = t.start();
    await flush();
    t.closer.closeAtOnce(TICKER, 'not-isolated');
    held.resolve();
    expect(await run.promise).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ side: 'ask', count: 500 });
  });

  it("a 'not-isolated' ask that joins between tries counts from the next try", async () => {
    const t = setup();
    // The first try's reads fail; by the next, the 'not-isolated' ask has joined, and the position on cross is the app's.
    t.reads.positions.mockRejectedValueOnce(new Error('boom')).mockResolvedValue([position({ subaccountType: 'cross', position: 200 })]);
    const run = t.start();
    await flush();
    expect(t.logs).toContain(TRY_FAILED);
    t.closer.closeAtOnce(TICKER, 'not-isolated');
    await t.fire(QUICK_GAP_MS);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ side: 'ask', count: 200 });
    expect(run.result()).toEqual({ kind: 'closed' });
  });

  it.each(['stop-refused', 'stop-unconfirmed'] as const)("a '%s' ask that joins a running close does not widen it", async (why) => {
    const t = setup();
    t.reads.positions.mockResolvedValue([position({ subaccountType: 'cross', position: 500 })]);
    const held = deferred<void>();
    t.cancelEntries.mockReturnValueOnce(held.promise);
    const run = t.start();
    await flush();
    t.closer.closeAtOnce(TICKER, why);
    held.resolve();
    expect(await run.promise).toEqual({ kind: 'closed' });
    expect(t.orders.create).not.toHaveBeenCalled();
  });

  it("only the market's own positions, and none at 0 or not a whole number of units", async () => {
    const t = setup();
    t.reads.positions.mockResolvedValue([
      position({ ticker: OTHER_TICKER, position: 500 }),
      position({ position: 0 }),
      position({ position: 1.5 }),
      position({ position: Number.NaN }),
      position({ position: Number.MAX_SAFE_INTEGER + 1 }),
    ]);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.logs).toEqual([BEGINS, FLAT]);
  });

  it("a subaccount look that throws counts as none named: the isolated positions only", async () => {
    const t = setup();
    t.ownSubaccount.mockImplementation(boom);
    t.reads.positions.mockResolvedValue([position({ subaccount: HAND_SUB, subaccountType: 'cross', position: 500 }), position({ subaccount: 2, position: 300 })]);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ count: 300 });
  });
});

describe('the order (decisions 37, 44 and 45)', () => {
  it('a long is closed by an ask: reduce-only, immediate-or-cancel, not post-only, maker, no cancel-on-pause, no group, no subaccount, 1% under the bid, its size', async () => {
    const t = setup();
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.orders.create.mock.calls[0]![0]).toStrictEqual({
      ticker: TICKER,
      side: 'ask',
      price: LONG_CLOSE_PRICE,
      count: 300,
      timeInForce: 'immediate_or_cancel',
      postOnly: false,
      reduceOnly: true,
      selfTradePrevention: 'maker',
      cancelOrderOnPause: false,
      clientOrderId: KEY,
    });
    expect(t.orders.create.mock.calls[0]![1]?.mayStillSend).toBeTypeOf('function');
  });

  it('a short is closed by a bid, 1% over the ask, for its size', async () => {
    const t = setup();
    t.reads.positions.mockResolvedValue([position({ position: -1_200 })]);
    await t.closer.close(TICKER);
    expect(t.orders.create.mock.calls[0]![0]).toStrictEqual({
      ticker: TICKER,
      side: 'bid',
      price: SHORT_CLOSE_PRICE,
      count: 1_200,
      timeInForce: 'immediate_or_cancel',
      postOnly: false,
      reduceOnly: true,
      selfTradePrevention: 'maker',
      cancelOrderOnPause: false,
      clientOrderId: KEY,
    });
  });

  it.each([
    { name: 'a long, with no ask in the book', held: 300, book: { bestAsk: null } },
    { name: 'a short, with no bid in the book', held: -300, book: { bestBid: null } },
  ])('only the opposite side prices it: $name still goes', async ({ held, book }) => {
    const t = setup();
    t.reads.positions.mockResolvedValue([position({ position: held })]);
    t.reads.market.mockResolvedValue({ ...MARKET, ...book });
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.sent()[0]!.price).toBe(held > 0 ? LONG_CLOSE_PRICE : SHORT_CLOSE_PRICE);
  });

  it('each try is priced on its own fresh book, with a fresh client order ID', async () => {
    const t = setup();
    t.reads.market.mockResolvedValueOnce(MARKET).mockResolvedValueOnce({ ...MARKET, bestBid: 6_000_000 });
    t.orders.create.mockResolvedValueOnce(placed(0));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.sent().map((r) => [r.price, r.clientOrderId])).toEqual([
      [LONG_CLOSE_PRICE, KEY],
      [closeLimitPrice('ask', { ...MARKET, bestBid: 6_000_000 }), `${KEY}-2`],
    ]);
    expect(t.sent()[1]!.price).toBe(5_940_000);
  });

  it('the client order ID is a new random UUID each try when none is injected', async () => {
    const t = setup({ newOrderKey: undefined });
    t.orders.create.mockResolvedValueOnce(placed(0));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    const [a, b] = t.sent().map((r) => r.clientOrderId);
    expect(a).toMatch(UUID);
    expect(b).toMatch(UUID);
    expect(a).not.toBe(b);
  });

  it("never more than the close's own fills haven't covered: a read that lags its fills is capped, and a read that shows less is followed", async () => {
    const t = setup();
    // Try 1: 3 held, 1 fills. Try 2: the read lags (still 3): 2 sent, a half fills. Try 3: the read shows 1.5 left: 1.5 sent, all fill.
    t.reads.positions.mockResolvedValueOnce([position()]).mockResolvedValueOnce([position()]).mockResolvedValueOnce([position({ position: 150 })]);
    t.orders.create.mockResolvedValueOnce(placed(100)).mockResolvedValueOnce(placed(50));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => r.count)).toEqual([300, 200, 150]);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('a read that shows the position smaller than what is left to close sizes the order to the read', async () => {
    const t = setup();
    t.reads.positions.mockResolvedValueOnce([position()]).mockResolvedValueOnce([position({ position: 100 })]).mockResolvedValue([]);
    t.orders.create.mockResolvedValueOnce(placed(0));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => r.count)).toEqual([300, 100]);
    // Its 1 filled whole, but the close set out to close 3: the next read says whether the position is flat.
    expect(run.result()).toBeUndefined();
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(2);
  });
});

describe('the outcomes (decision 37)', () => {
  it("a whole fill ends it: closed, with no read or order after, and no gap left", async () => {
    const t = setup();
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expect(t.reads.market).toHaveBeenCalledWith(TICKER);
    expect(t.reads.positions).toHaveBeenCalledTimes(1);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
    // Each deadline (the cancels' and the two reads') is cleared once its answer came: no 5-second timer is left.
    expect(t.pending(READ_DEADLINE_MS)).toHaveLength(0);
    expect(t.clearTimer).toHaveBeenCalledTimes(3);
    await t.fire(SLOW_GAP_MS);
    expect(t.tries()).toBe(1);
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.logs).toEqual([BEGINS, WHOLE, COVERED]);
  });

  it('a part fill is tried again after QUICK_GAP_MS, on a fresh read, for the rest', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(100, 0));
    const run = t.start();
    await flush();
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(run.result()).toBeUndefined();
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(1);
    expect(t.tries()).toBe(1);
    await t.fire(QUICK_GAP_MS);
    expect(t.tries()).toBe(2);
    expect(t.reads.positions).toHaveBeenCalledTimes(2);
    expect(t.sent()[1]).toMatchObject({ count: 200 });
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs).toEqual([BEGINS, PART, WHOLE, COVERED]);
  });

  it('the position flat on a read ends it: closed, nothing sent on that try', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0));
    t.reads.positions.mockResolvedValueOnce([position()]).mockResolvedValue([]);
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.logs).toEqual([BEGINS, NOTHING, FLAT]);
  });

  interface Unfilled {
    name: string;
    line: string;
    /** The alarm's notes per try. */
    notes: number;
    /** Whether the try sends an order. */
    sends: boolean;
    over?: Partial<PerpsCloserOptions>;
    arrange?: (t: T) => void;
  }
  const UNFILLED: Unfilled[] = [
    { name: "an empty book on the close's side (no bid for a long)", line: NO_BOOK, notes: 0, sends: false, arrange: (t) => t.reads.market.mockResolvedValue({ ...MARKET, bestBid: null }) },
    { name: "a book side that isn't a price", line: NO_BOOK, notes: 0, sends: false, arrange: (t) => t.reads.market.mockResolvedValue({ ...MARKET, bestBid: 6_041_650.5 }) },
    { name: 'a market read that rejects', line: TRY_FAILED, notes: 0, sends: false, arrange: (t) => t.reads.market.mockRejectedValue(new Error('boom ORDER-7f3a9c11')) },
    { name: 'a market read that is not one', line: TRY_FAILED, notes: 0, sends: false, arrange: (t) => t.reads.market.mockResolvedValue(null as unknown as PerpMarketView) },
    { name: 'a positions read that throws', line: TRY_FAILED, notes: 0, sends: false, arrange: (t) => t.reads.positions.mockImplementation(boom) },
    { name: 'a positions read that is not a list', line: READS_FAILED, notes: 0, sends: false, arrange: (t) => t.reads.positions.mockResolvedValue({ 0: position() } as unknown as PerpPosition[]) },
    { name: 'a positions read holding something that is not a position', line: TRY_FAILED, notes: 0, sends: false, arrange: (t) => t.reads.positions.mockResolvedValue([null as unknown as PerpPosition]) },
    { name: 'a key held for cancels only', line: CANCELS_ONLY, notes: 0, sends: false, arrange: (t) => t.ordersKeyAllows.mockReturnValue(false) },
    { name: "the key's answer not a plain true", line: CANCELS_ONLY, notes: 0, sends: false, arrange: (t) => t.ordersKeyAllows.mockReturnValue(notPlain('true')) },
    { name: "the key's look throwing", line: CANCELS_ONLY, notes: 0, sends: false, arrange: (t) => t.ordersKeyAllows.mockImplementation(boom) },
    { name: 'a client order ID that cannot be made', line: TRY_FAILED, notes: 0, sends: false, over: { newOrderKey: boom } },
    { name: 'an empty client order ID', line: TRY_FAILED, notes: 0, sends: false, over: { newOrderKey: () => '' } },
    { name: 'a refusal Kalshi gave', line: 'perps closer: a close was refused (trading_is_paused)', notes: 1, sends: true, arrange: (t) => t.orders.create.mockResolvedValue({ kind: 'refused', status: 400, code: 'trading_is_paused' }) },
    { name: "the order client's own refusal (status 0, nothing sent)", line: 'perps closer: a close was refused (withdrawn)', notes: 0, sends: true, arrange: (t) => t.orders.create.mockResolvedValue({ kind: 'refused', status: 0, code: 'withdrawn' }) },
    { name: 'an unknown outcome', line: UNKNOWN, notes: 1, sends: true, arrange: (t) => t.orders.create.mockResolvedValue({ kind: 'unknown' }) },
    { name: 'a create that rejects', line: UNKNOWN, notes: 1, sends: true, arrange: (t) => t.orders.create.mockRejectedValue(new Error('boom ORDER-7f3a9c11')) },
    { name: 'a create that throws', line: UNKNOWN, notes: 1, sends: true, arrange: (t) => t.orders.create.mockImplementation(boom) },
    { name: 'a create that filled nothing', line: NOTHING, notes: 0, sends: true, arrange: (t) => t.orders.create.mockResolvedValue(placed(0)) },
    { name: 'a create whose fill count is not a whole number', line: NOTHING, notes: 0, sends: true, arrange: (t) => t.orders.create.mockResolvedValue(placed(Number.NaN)) },
    { name: 'a part fill each time', line: PART, notes: 0, sends: true, arrange: (t) => t.orders.create.mockResolvedValue(placed(1)) },
  ];

  it.each(UNFILLED)(
    '$name: an unfilled try; QUICK_TRIES tries QUICK_GAP_MS apart, then the alert once, then a try every SLOW_GAP_MS while the position stands',
    async ({ line, notes, sends, over, arrange }) => {
      const t = setup(over);
      arrange?.(t);
      const run = t.start();
      await flush();
      expect(t.tries()).toBe(1);
      for (let i = 2; i <= QUICK_TRIES; i++) {
        expect(t.alert).not.toHaveBeenCalled();
        expect(t.pending(QUICK_GAP_MS)).toHaveLength(1);
        await t.fire(QUICK_GAP_MS);
        expect(t.tries()).toBe(i);
      }
      expect(t.alert).toHaveBeenCalledTimes(1);
      expect(t.alert).toHaveBeenCalledWith('close-not-filling');
      expect(t.logs).toContain(NOT_FILLING);
      // From now on the gap is the slow one: no quick gap is pending.
      expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
      await t.fire(SLOW_GAP_MS);
      expect(t.tries()).toBe(QUICK_TRIES + 1);
      await t.fire(SLOW_GAP_MS);
      expect(t.tries()).toBe(QUICK_TRIES + 2);
      expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
      expect(t.alert).toHaveBeenCalledTimes(1);
      expect(t.logs.filter((l) => l === NOT_FILLING)).toHaveLength(1);
      expect(t.logs.filter((l) => l === line)).toHaveLength(QUICK_TRIES + 2);
      expect(t.alarm.note).toHaveBeenCalledTimes(notes * (QUICK_TRIES + 2));
      expect(t.orders.create).toHaveBeenCalledTimes(sends ? QUICK_TRIES + 2 : 0);
      expect(run.result()).toBeUndefined();
      expect(t.closer.closing(TICKER)).toBe(true);
      t.closer.stop();
      expect(await run.promise).toEqual({ kind: 'stopped' });
      expect(t.closer.closing(TICKER)).toBe(false);
    },
  );

  it.each(['market', 'positions'] as const)('a %s read that never answers ends at READ_DEADLINE_MS: an unfilled try, tried again after QUICK_GAP_MS', async (read) => {
    const t = setup();
    (t.reads[read] as unknown as Mock<(...args: unknown[]) => Promise<unknown>>).mockReturnValueOnce(never());
    const run = t.start();
    await flush();
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
    await t.fire(READ_DEADLINE_MS);
    expect(t.logs).toContain(READS_FAILED);
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(1);
    await t.fire(QUICK_GAP_MS);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(run.result()).toEqual({ kind: 'closed' });
  });

  it('the alert after the third unfilled try; then a try every SLOW_GAP_MS until a read shows the position flat', async () => {
    const t = setup();
    t.orders.create.mockResolvedValue(placed(0));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    expect(t.alert).toHaveBeenCalledTimes(1);
    // A quick gap's worth of time brings nothing more.
    await t.fire(QUICK_GAP_MS);
    expect(t.tries()).toBe(QUICK_TRIES);
    for (let i = 1; i <= 3; i++) {
      await t.fire(SLOW_GAP_MS);
      expect(t.tries()).toBe(QUICK_TRIES + i);
    }
    t.reads.positions.mockResolvedValue([]);
    await t.fire(SLOW_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(QUICK_TRIES + 3);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.closer.closing(TICKER)).toBe(false);
    expect(t.logs.at(-1)).toBe(FLAT);
  });

  it('a slow try that fills whole ends the close', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0)).mockResolvedValueOnce(placed(0)).mockResolvedValueOnce(placed(0));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    await t.fire(SLOW_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(QUICK_TRIES + 1);
  });

  it('no alert when the third try fills the rest', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0)).mockResolvedValueOnce(placed(0));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.logs).not.toContain(NOT_FILLING);
  });

  it('a third try that fills whole what it sent (a read showing less) raises no alert; the next read says whether the position is flat', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0)).mockResolvedValueOnce(placed(0));
    t.reads.positions
      .mockResolvedValueOnce([position()])
      .mockResolvedValueOnce([position()])
      .mockResolvedValueOnce([position({ position: 100 })])
      .mockResolvedValue([]);
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => r.count)).toEqual([300, 300, 100]);
    expect(t.alert).not.toHaveBeenCalled();
    expect(run.result()).toBeUndefined();
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
    await t.fire(SLOW_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.alert).not.toHaveBeenCalled();
  });
});

/**
 * The entry part's side of a close (93a), as the gateway keeps it: its known position now, signed, which the close's own fills move
 * toward 0 once (here from the answer, as `noteCloseFill` does when the feed hasn't reported them).
 */
function entryPart(initial: number | undefined) {
  let known = initial;
  const applied = new Map<string, number>();
  const knownPosition = vi.fn((_ticker: string): number | undefined => known);
  const noteCloseOrder = vi.fn((_ticker: string, clientOrderId: string): void => {
    if (!applied.has(clientOrderId)) applied.set(clientOrderId, 0);
  });
  const noteCloseFill = vi.fn((clientOrderId: string, fillCount: number): void => {
    const a = applied.get(clientOrderId);
    if (a === undefined || known === undefined || !(fillCount > a)) return;
    applied.set(clientOrderId, fillCount);
    const by = fillCount - a;
    known = known > 0 ? Math.max(0, known - by) : Math.min(0, known + by);
  });
  return {
    options: { knownPosition, noteCloseOrder, noteCloseFill },
    knownPosition,
    noteCloseOrder,
    noteCloseFill,
    known: (): number | undefined => known,
    set: (k: number | undefined): void => {
      known = k;
    },
  };
}

describe("a read that lags (the entry part's 87a; the owner's 93a and 94a): none shown while the entry part knows of a position", () => {
  const CLOCK_MS = 1_764_590_400_123;

  it('is waited out, LAG_GAP_MS apart, with no order; a read that shows the position is closed as usual, and the fill ends it', async () => {
    const ep = entryPart(300);
    const t = setup({ ...ep.options, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValue([position()]);
    const run = t.start();
    await flush();
    expect(ep.knownPosition).toHaveBeenCalledWith(TICKER);
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(run.result()).toBeUndefined();
    expect(t.closer.closing(TICKER)).toBe(true);
    // The next read comes LAG_GAP_MS later, not after a try's gap.
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
    expect(t.pending(LAG_GAP_MS)).toHaveLength(1);
    await t.fire(LAG_GAP_MS);
    expect(t.orders.create).not.toHaveBeenCalled();
    await t.fire(LAG_GAP_MS);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({ side: 'ask', count: 300 });
    expect(ep.known()).toBe(0);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.logs).toEqual([BEGINS, NOT_YET, NOT_YET, WHOLE, COVERED]);
  });

  it('a pass that only waits is not a try (94a): no alert however long it waits, until LAG_MAX_MS', async () => {
    let clock = CLOCK_MS;
    const t = setup({ ...entryPart(300).options, now: () => clock });
    t.reads.positions.mockResolvedValue([]);
    const run = t.start();
    await flush();
    for (let i = 0; i < 10; i++) await t.fire(LAG_GAP_MS);
    expect(t.tries()).toBe(11);
    expect(t.logs.filter((l) => l === NOT_YET)).toHaveLength(11);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
    expect(run.result()).toBeUndefined();
    clock = CLOCK_MS + LAG_MAX_MS - 1;
    await t.fire(LAG_GAP_MS);
    expect(run.result()).toBeUndefined();
    expect(t.logs.at(-1)).toBe(NOT_YET);
    clock = CLOCK_MS + LAG_MAX_MS;
    await t.fire(LAG_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs.at(-1)).toBe(FLAT);
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
  });

  it("waits between tries don't count toward QUICK_TRIES: the alert comes at the third sent close that doesn't fill", async () => {
    const t = setup({ ...entryPart(300).options, now: () => CLOCK_MS });
    t.orders.create.mockResolvedValue(placed(0));
    t.reads.positions
      .mockResolvedValueOnce([position()])
      .mockResolvedValueOnce([position()])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([position()]);
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS); // the second try
    expect(t.orders.create).toHaveBeenCalledTimes(2);
    await t.fire(QUICK_GAP_MS); // a wait
    expect(t.pending(LAG_GAP_MS)).toHaveLength(1);
    await t.fire(LAG_GAP_MS); // a wait
    await t.fire(LAG_GAP_MS); // the third try
    expect(t.orders.create).toHaveBeenCalledTimes(3);
    expect(t.logs.filter((l) => l === NOT_YET)).toHaveLength(2);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.logs.at(-1)).toBe(NOT_FILLING);
    // From now on the gap is the slow one.
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
    expect(t.pending(LAG_GAP_MS)).toHaveLength(0);
    await t.fire(SLOW_GAP_MS);
    expect(t.orders.create).toHaveBeenCalledTimes(4);
    expect(run.result()).toBeUndefined();
    t.closer.stop();
    expect(await run.promise).toEqual({ kind: 'stopped' });
  });

  it('waits before the first send are not tries: after two, a send that fills nothing is the first try (no alert; the next gap a quick one), and the alert comes at the third send', async () => {
    const t = setup({ ...entryPart(300).options, now: () => CLOCK_MS });
    t.orders.create.mockResolvedValue(placed(0));
    t.reads.positions.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValue([position()]);
    const run = t.start();
    await flush(); // a wait
    await t.fire(LAG_GAP_MS); // a wait
    await t.fire(LAG_GAP_MS); // the first try: sent, nothing filled
    expect(t.logs.filter((l) => l === NOT_YET)).toHaveLength(2);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(1);
    expect(t.pending(SLOW_GAP_MS)).toHaveLength(0);
    await t.fire(QUICK_GAP_MS); // the second try
    expect(t.orders.create).toHaveBeenCalledTimes(2);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(1);
    await t.fire(QUICK_GAP_MS); // the third try
    expect(t.orders.create).toHaveBeenCalledTimes(3);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(0);
    t.closer.stop();
    expect(await run.promise).toEqual({ kind: 'stopped' });
  });

  it('a short the entry part knows of (below 0) is waited for too', async () => {
    const t = setup({ ...entryPart(-300).options, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValue([]);
    const run = t.start();
    await flush();
    expect(t.logs).toEqual([BEGINS, NOT_YET]);
    expect(run.result()).toBeUndefined();
    t.closer.stop();
    expect(await run.promise).toEqual({ kind: 'stopped' });
  });

  it.each([
    { name: 'knows none (undefined)', over: { knownPosition: (): number | undefined => undefined } },
    { name: 'knows 0', over: { knownPosition: (): number | undefined => 0 } },
    { name: 'answers a part of a unit', over: { knownPosition: (): number | undefined => 1.5 } },
    { name: 'answers not a number', over: { knownPosition: (): number | undefined => Number.NaN } },
    { name: 'answers text', over: { knownPosition: (): number | undefined => '300' as unknown as number } },
    { name: 'throws (counted as none)', over: { knownPosition: (): number | undefined => boom() } },
    { name: 'is left out', over: { knownPosition: undefined } },
  ] as { name: string; over: Partial<PerpsCloserOptions> }[])('the entry part $name: a read showing none ends the close at once, nothing sent', async ({ over }) => {
    const t = setup({ ...over, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValue([]);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.logs).toEqual([BEGINS, FLAT]);
  });

  it("a read showing none once the close's own fills have brought the known position to 0 ends it", async () => {
    // The entry part knows 2.5; the read shows 3, of which 2.5 fill: the entry part knows none left.
    const ep = entryPart(250);
    const t = setup({ ...ep.options, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValueOnce([position()]).mockResolvedValue([]);
    t.orders.create.mockResolvedValueOnce(placed(250));
    const run = t.start();
    await flush();
    expect(ep.known()).toBe(0);
    expect(t.logs).toEqual([BEGINS, PART]);
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs.at(-1)).toBe(FLAT);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });

  it('a part fill that leaves some of the known position: a read showing none is waited out, and the rest closed once a read shows it', async () => {
    const ep = entryPart(300);
    const t = setup({ ...ep.options, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValueOnce([position()]).mockResolvedValueOnce([]).mockResolvedValue([position({ position: 50 })]);
    t.orders.create.mockResolvedValueOnce(placed(250));
    const run = t.start();
    await flush();
    expect(ep.known()).toBe(50);
    await t.fire(QUICK_GAP_MS);
    expect(t.logs.at(-1)).toBe(NOT_YET);
    await t.fire(LAG_GAP_MS);
    expect(t.sent().map((r) => r.count)).toEqual([300, 50]);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(ep.known()).toBe(0);
  });

  it('LAG_MAX_MS counts from the close\'s start, before its cancels: cancels that took it all leave the read alone to decide', async () => {
    let clock = CLOCK_MS;
    const t = setup({ ...entryPart(300).options, now: () => clock });
    t.reads.positions.mockResolvedValue([]);
    const held = deferred<void>();
    t.cancelEntries.mockReturnValueOnce(held.promise);
    const run = t.start();
    await flush();
    clock = CLOCK_MS + LAG_MAX_MS;
    held.resolve();
    expect(await run.promise).toEqual({ kind: 'closed' });
    expect(t.logs).toEqual([BEGINS, FLAT]);
    expect(t.orders.create).not.toHaveBeenCalled();
  });

  it("a clock that throws counts as the PC's: the close goes on, and waits out a lagging read as it should", async () => {
    const t = setup({ ...entryPart(300).options, now: boom });
    t.reads.positions.mockResolvedValueOnce([]).mockResolvedValue([position({ position: 300 })]);
    const run = t.start();
    await flush();
    expect(t.logs).toEqual([BEGINS, NOT_YET]);
    await t.fire(LAG_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.sent().map((r) => r.count)).toEqual([300]);
  });
});

describe('a read that shows less than the position now (93a): the close goes on while the entry part knows of one', () => {
  const CLOCK_MS = 1_764_590_400_123;

  it('known 5, the read showing 3: a whole fill of 3 leaves 2 known, so it goes on; the next try (the read still showing 3) sends the 2, and that fill ends it', async () => {
    const ep = entryPart(500);
    const t = setup({ ...ep.options, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValue([position({ position: 300 })]);
    const run = t.start();
    await flush();
    expect(t.sent().map((r) => r.count)).toEqual([300]);
    expect(ep.known()).toBe(200);
    expect(run.result()).toBeUndefined();
    expect(t.logs).toEqual([BEGINS, WHOLE]);
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(1);
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => [r.side, r.count, r.price])).toEqual([
      ['ask', 300, LONG_CLOSE_PRICE],
      ['ask', 200, LONG_CLOSE_PRICE],
    ]);
    expect(ep.known()).toBe(0);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs).toEqual([BEGINS, WHOLE, WHOLE, COVERED]);
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('what is left is capped by the size the read shows (known 8, the read 3): 3, then 3, then the 2 left', async () => {
    const t = setup({ ...entryPart(800).options, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValue([position({ position: 300 })]);
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toBeUndefined();
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => r.count)).toEqual([300, 300, 200]);
    expect(run.result()).toEqual({ kind: 'closed' });
  });

  it('known 3 and the read 3: a whole fill ends it at once', async () => {
    const t = setup({ ...entryPart(300).options, now: () => CLOCK_MS });
    t.reads.positions.mockResolvedValue([position({ position: 300 })]);
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.sent().map((r) => r.count)).toEqual([300]);
    expect(t.logs).toEqual([BEGINS, WHOLE, COVERED]);
  });

  it('a known position that stays above 0 (the fills not told) keeps it going until LAG_MAX_MS, then the read alone decides: its 3 are covered, the close ends', async () => {
    let clock = CLOCK_MS;
    const t = setup({ knownPosition: () => 500, now: () => clock });
    t.reads.positions.mockResolvedValue([position({ position: 300 })]);
    const run = t.start();
    await flush();
    expect(t.sent().map((r) => r.count)).toEqual([300]);
    expect(run.result()).toBeUndefined();
    clock = CLOCK_MS + LAG_MAX_MS;
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(1);
    expect(t.logs).toEqual([BEGINS, WHOLE, COVERED]);
  });

  it('after LAG_MAX_MS a whole fill of what the read shows ends the close, though the entry part still knows of more', async () => {
    let clock = CLOCK_MS;
    const ep = entryPart(500);
    const t = setup({ ...ep.options, now: () => clock });
    t.reads.positions.mockResolvedValue([position({ position: 300 })]);
    t.orders.create.mockResolvedValueOnce(placed(0));
    const run = t.start();
    await flush();
    clock = CLOCK_MS + LAG_MAX_MS;
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => r.count)).toEqual([300, 300]);
    expect(ep.known()).toBe(200);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs).toEqual([BEGINS, NOTHING, WHOLE, COVERED]);
  });
});

describe("telling the entry part of the close's orders (93a)", () => {
  it("each order is noted, with the market and its client order ID, before it is sent; a placed answer's fill count follows it", async () => {
    const ep = entryPart(300);
    const t = setup({ ...ep.options });
    t.orders.create.mockResolvedValueOnce(placed(100));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(ep.noteCloseOrder.mock.calls).toEqual([
      [TICKER, KEY],
      [TICKER, `${KEY}-2`],
    ]);
    expect(t.sent().map((r) => r.clientOrderId)).toEqual([KEY, `${KEY}-2`]);
    expect(ep.noteCloseFill.mock.calls).toEqual([
      [KEY, 100],
      [`${KEY}-2`, 200],
    ]);
    const noted = ep.noteCloseOrder.mock.invocationCallOrder;
    const sentAt = t.orders.create.mock.invocationCallOrder;
    expect(noted[0]!).toBeLessThan(sentAt[0]!);
    expect(noted[1]!).toBeLessThan(sentAt[1]!);
    expect(sentAt[0]!).toBeLessThan(ep.noteCloseFill.mock.invocationCallOrder[0]!);
  });

  it.each([
    { name: 'that filled nothing', answer: placed(0), fill: 0 },
    { name: 'whose fill count is not a whole number', answer: placed(Number.NaN), fill: 0 },
  ])('a placed answer $name tells a fill of 0', async ({ answer, fill }) => {
    const ep = entryPart(300);
    const t = setup({ ...ep.options });
    t.orders.create.mockResolvedValueOnce(answer);
    const run = t.start();
    await flush();
    expect(ep.noteCloseFill).toHaveBeenCalledWith(KEY, fill);
    t.closer.stop();
    await run.promise;
  });

  it.each([
    { name: 'a refusal', answer: { kind: 'refused', status: 400, code: 'trading_is_paused' } as MarginCreateOutcome },
    { name: 'an unknown outcome', answer: { kind: 'unknown' } as MarginCreateOutcome },
  ])('$name tells no fill (the order was noted)', async ({ answer }) => {
    const ep = entryPart(300);
    const t = setup({ ...ep.options });
    t.orders.create.mockResolvedValueOnce(answer);
    const run = t.start();
    await flush();
    expect(ep.noteCloseOrder).toHaveBeenCalledTimes(1);
    expect(ep.noteCloseFill).not.toHaveBeenCalled();
    t.closer.stop();
    await run.promise;
  });

  it('no order without a client order ID: an empty one is a failed try, and nothing is noted or sent', async () => {
    const ep = entryPart(300);
    const t = setup({ ...ep.options, newOrderKey: () => '' });
    const run = t.start();
    await flush();
    expect(ep.noteCloseOrder).not.toHaveBeenCalled();
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.logs).toEqual([BEGINS, TRY_FAILED]);
    t.closer.stop();
    await run.promise;
  });

  it("a note that throws says so in a line, and the close goes on", async () => {
    const t = setup({ noteCloseOrder: boom, noteCloseFill: boom });
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.logs).toEqual([
      BEGINS,
      "perps closer: the entry part couldn't be told of a close order",
      "perps closer: the entry part couldn't be told of a close's fills",
      WHOLE,
      COVERED,
    ]);
  });
});

describe("several positions counted as the app's: closed in turn (decision 45)", () => {
  /** Two isolated positions and no subaccount named: both count as the app's. Reads that lag the close's fills keep showing both. */
  const BOTH = [position({ subaccount: 1, position: 300 }), position({ subaccount: 2, position: -200 })];

  it('the first, then the second; the close ends once its own fills cover both', async () => {
    const t = setup();
    t.reads.positions.mockResolvedValue(BOTH);
    const run = t.start();
    await flush();
    expect(t.sent().map((r) => [r.side, r.count])).toEqual([['ask', 300]]);
    // The first is covered, the second isn't: not done, and tried again after the quick gap.
    expect(run.result()).toBeUndefined();
    expect(t.pending(QUICK_GAP_MS)).toHaveLength(1);
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => [r.side, r.count, r.price])).toEqual([
      ['ask', 300, LONG_CLOSE_PRICE],
      ['bid', 200, SHORT_CLOSE_PRICE],
    ]);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs).toEqual([BEGINS, WHOLE, WHOLE, COVERED]);
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('the first is finished (after a part fill) before the second is started', async () => {
    const t = setup();
    t.reads.positions.mockResolvedValue(BOTH);
    t.orders.create.mockResolvedValueOnce(placed(100));
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    expect(t.sent().map((r) => [r.side, r.count])).toEqual([
      ['ask', 300],
      ['ask', 200],
      ['bid', 200],
    ]);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs).toEqual([BEGINS, PART, WHOLE, WHOLE, COVERED]);
  });

  it('a read showing none after the first is covered ends it', async () => {
    const t = setup();
    t.reads.positions.mockResolvedValueOnce(BOTH).mockResolvedValue([]);
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.sent()).toHaveLength(1);
    expect(t.logs).toEqual([BEGINS, WHOLE, FLAT]);
  });
});

describe("the order client's last look (decisions 41 and 45)", () => {
  it('is false after stop(), in a run that cannot trade, and with a key held for cancels only; nothing else holds a close back', async () => {
    const t = setup();
    let look: (() => boolean) | undefined;
    t.orders.create.mockImplementationOnce(async (r, o) => {
      look = o?.mayStillSend;
      return placed(r.count);
    });
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(look).toBeTypeOf('function');
    const may = look as () => boolean;
    expect(may()).toBe(true);
    const flips: [string, () => void, () => void][] = [
      ['key', () => t.ordersKeyAllows.mockReturnValue(false), () => t.ordersKeyAllows.mockReturnValue(true)],
      ['key not plain', () => t.ordersKeyAllows.mockReturnValue(notPlain(1)), () => t.ordersKeyAllows.mockReturnValue(true)],
      ['key throws', () => t.ordersKeyAllows.mockImplementation(boom), () => t.ordersKeyAllows.mockReturnValue(true)],
      ['synthetic', () => void (t.options.synthetic = true), () => void (t.options.synthetic = false)],
      ['demo', () => void (t.options.environment = 'demo'), () => void (t.options.environment = 'production')],
    ];
    for (const [what, on, off] of flips) {
      on();
      expect([what, may()]).toEqual([what, false]);
      off();
      expect([what, may()]).toEqual([what, true]);
    }
    t.closer.stop();
    expect(may()).toBe(false);
  });
});

describe('stop()', () => {
  it('during the cancels: the close ends stopped, with nothing read or sent, even when the cancels answer later', async () => {
    const t = setup();
    const held = deferred<void>();
    t.cancelEntries.mockReturnValueOnce(held.promise);
    const run = t.start();
    await flush();
    t.closer.stop();
    expect(await run.promise).toEqual({ kind: 'stopped' });
    held.resolve();
    await flush();
    expectNothingReadOrSent(t);
    expect(t.closer.closing(TICKER)).toBe(false);
  });

  it('during the reads: stopped, and nothing sent when they answer', async () => {
    const t = setup();
    const held = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(held.promise);
    const run = t.start();
    await flush();
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    t.closer.stop();
    expect(await run.promise).toEqual({ kind: 'stopped' });
    held.resolve(MARKET);
    await flush();
    expect(t.orders.create).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'a quick gap', slow: false },
    { name: 'a slow gap, after the alert', slow: true },
  ])('in $name: stopped, its timers cleared, and no read or order after it', async ({ slow }) => {
    const t = setup();
    t.orders.create.mockResolvedValue(placed(0));
    const run = t.start();
    await flush();
    if (slow) {
      await t.fire(QUICK_GAP_MS);
      await t.fire(QUICK_GAP_MS);
      expect(t.alert).toHaveBeenCalledTimes(1);
    }
    const tries = t.tries();
    const creates = t.orders.create.mock.calls.length;
    t.closer.stop();
    expect(await run.promise).toEqual({ kind: 'stopped' });
    expect(t.clearTimer).toHaveBeenCalled();
    expect(t.pending(slow ? SLOW_GAP_MS : QUICK_GAP_MS)).toHaveLength(0);
    // A timer that fires anyway does nothing.
    for (const x of t.timers) x.fn();
    await flush();
    expect(t.tries()).toBe(tries);
    expect(t.orders.create).toHaveBeenCalledTimes(creates);
  });

  it("during the create: its last look turns false, and once it answers nothing is read or sent after it", async () => {
    const t = setup();
    const held = deferred<MarginCreateOutcome>();
    let look: (() => boolean) | undefined;
    t.orders.create.mockImplementationOnce((_r, o) => {
      look = o?.mayStillSend;
      return held.promise;
    });
    const run = t.start();
    await flush();
    expect(look?.()).toBe(true);
    t.closer.stop();
    expect(look?.()).toBe(false);
    held.resolve(placed(0));
    expect(await run.promise).toEqual({ kind: 'stopped' });
    await t.fire(QUICK_GAP_MS);
    expect(t.tries()).toBe(1);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });

  it("ends every market's close", async () => {
    const t = setup();
    t.orders.create.mockResolvedValue(placed(0));
    t.reads.positions.mockResolvedValue([position(), position({ ticker: OTHER_TICKER })]);
    const btc = t.start(TICKER);
    const eth = t.start(OTHER_TICKER);
    await flush();
    t.closer.stop();
    expect(await btc.promise).toEqual({ kind: 'stopped' });
    expect(await eth.promise).toEqual({ kind: 'stopped' });
  });

  it('after it: a Close is refused stopped and a close at once does nothing, with nothing cancelled, read or sent', async () => {
    const t = setup();
    t.closer.stop();
    t.closer.closeAtOnce(TICKER, 'not-isolated');
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'refused', reason: 'stopped' });
    await flush();
    expect(t.closer.closing(TICKER)).toBe(false);
    expect(t.cancelEntries).not.toHaveBeenCalled();
    expectNothingReadOrSent(t);
  });

  // The close is registered at once and its first step runs a microtask later: a stop() in between must still end it before it begins
  // ("no read, order or timer after this"), and the Close must resolve then, not after CANCEL_WAIT_MS.
  it('right after a Close is asked, before its first step runs: nothing cancelled, read or sent, no timer, and it resolves stopped at once', async () => {
    const t = setup();
    t.cancelEntries.mockReturnValue(never());
    const run = t.start();
    t.closer.stop();
    await flush();
    expect(t.cancelEntries).not.toHaveBeenCalled();
    expect(t.timers).toHaveLength(0);
    expect(t.logs).not.toContain(BEGINS);
    expect(run.result()).toEqual({ kind: 'stopped' });
    expectNothingReadOrSent(t);
  });
});

describe('nothing throws, and close never rejects', () => {
  it('a log that throws harms nothing: the close goes on and ends', async () => {
    const t = setup({ log: boom });
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });

  it('an alarm note and an alert that throw: each says so in a line, and the close goes on trying', async () => {
    const t = setup();
    t.orders.create.mockResolvedValue({ kind: 'unknown' });
    t.alarm.note.mockImplementation(boom);
    t.alert.mockImplementation(boom);
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    await t.fire(SLOW_GAP_MS);
    expect(t.tries()).toBe(QUICK_TRIES + 1);
    expect(t.logs.filter((l) => l === 'perps closer: the error alarm could not be told')).toHaveLength(QUICK_TRIES + 1);
    expect(t.logs).toContain('perps closer: the alert could not be raised');
    expect(t.alert).toHaveBeenCalledTimes(1);
    t.closer.stop();
    expect(await run.promise).toEqual({ kind: 'stopped' });
  });

  it('every fake throwing at once: a close at once never throws, the Close never rejects, and stop() ends it', async () => {
    const t = setup({ log: boom, newOrderKey: boom, clearTimer: boom });
    t.cancelEntries.mockImplementation(boom);
    t.ownSubaccount.mockImplementation(boom);
    t.reads.market.mockImplementation(boom);
    t.reads.positions.mockImplementation(boom);
    t.ordersKeyAllows.mockImplementation(boom);
    t.orders.create.mockImplementation(boom);
    t.alarm.note.mockImplementation(boom);
    t.alert.mockImplementation(boom);
    expect(() => t.closer.closeAtOnce(TICKER, 'not-isolated')).not.toThrow();
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    expect(t.tries()).toBe(QUICK_TRIES);
    expect(() => t.closer.stop()).not.toThrow();
    await expect(run.promise).resolves.toEqual({ kind: 'stopped' });
  });

  it('with the default timers: a close that fills whole ends, and stop() after it clears what is left', async () => {
    const t = setup({ setTimer: undefined, clearTimer: undefined });
    expect(await t.closer.close(TICKER)).toEqual({ kind: 'closed' });
    expect(t.closer.closing(TICKER)).toBe(false);
    t.closer.stop();
  });
});

describe('lines: fixed phrases with counts only', () => {
  it("every line of a close's life, in order: never an ID, a price, a count or a market", async () => {
    const t = setup();
    t.orders.create
      .mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'trading_is_paused' })
      .mockResolvedValueOnce({ kind: 'unknown' })
      .mockResolvedValueOnce(placed(100));
    t.reads.positions.mockResolvedValueOnce([position()]).mockResolvedValueOnce([position()]).mockResolvedValueOnce([position()]).mockResolvedValue([]);
    const run = t.start();
    await flush();
    await t.fire(QUICK_GAP_MS);
    await t.fire(QUICK_GAP_MS);
    await t.fire(SLOW_GAP_MS);
    expect(run.result()).toEqual({ kind: 'closed' });
    expect(t.logs).toEqual([BEGINS, 'perps closer: a close was refused (trading_is_paused)', UNKNOWN, PART, NOT_FILLING, FLAT]);
  });
});

describe('the closes wired to the real entry part (the review of 5d-2; 93a)', () => {
  const SUB = 70;
  const GROUP = 'GROUP-c42d9';
  const NOW_MS = 1_764_590_400_123;
  /** 2 contracts long, taken at the ask, the stop-loss at $5.90. */
  const ENTRY: PerpEntryIntent = { ticker: TICKER, side: 'bid', count: 200, price: 6_042_000, take: true, stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null } };
  /** The app's position in its subaccount, on isolated margin. */
  const own = (n: number): PerpPosition => position({ subaccount: SUB, position: n });
  const triggerOf = (r: ExitTriggerRequest): KalshiExitTrigger => ({
    id: 'TRIGGER-a',
    ticker: r.ticker,
    kind: r.kind,
    status: 'active',
    count: 0,
    filledCount: 0,
    createdMs: null,
    updatedMs: null,
    ...(r.kind === 'bracket' ? { stopLossPrice: r.stopLossPrice ?? undefined, takeProfitPrice: r.takeProfitPrice ?? undefined } : { trailAmount: r.trailAmount, trailBps: r.trailBps }),
  });
  const fillOf = (o: Partial<MarginFill>): MarginFill => ({
    tradeId: 'TRADE-a',
    orderId: 'ORDER-entry-a',
    clientOrderId: 'ENTRY-KEY-a',
    ticker: TICKER,
    isTaker: true,
    side: 'bid',
    tsMs: 0,
    price: 6_042_000,
    count: 200,
    feeCost: 0,
    postPosition: 200,
    subaccount: SUB,
    subaccountType: 'isolated',
    orderSource: 'user',
    ...o,
  });

  it("2 held in subaccount 70, an add fills 1 (the feed: 3), the owner's Close: the lagging read shows 2; its 2 fill (the feed: 1 left), so it isn't done; the 1 left is sent, and its fill (flat) ends it", async () => {
    const timers: Timer[] = [];
    const setTimer = (fn: () => void, ms: number): unknown => {
      const x: Timer = { fn, ms, done: false };
      timers.push(x);
      return x;
    };
    const clearTimer = (x: unknown): void => {
      if (typeof x === 'object' && x !== null) (x as Timer).done = true;
    };
    const fire = async (ms: number): Promise<void> => {
      for (const x of timers.filter((y) => !y.done && y.ms === ms)) {
        x.done = true;
        x.fn();
      }
      await flush();
    };
    const gatewayLines: string[] = [];
    const closerLines: string[] = [];
    linesOfEachTest.push(closerLines);

    // What Kalshi holds, and what its positions read shows the entry part.
    let held = 0;
    let shown: PerpPosition[] = [];
    let lastStop: ExitTriggerRequest | undefined;
    let entryKeys = 0;
    const entryCreate = vi.fn(async (r: MarginOrderRequest, _o?: { mayStillSend?: () => boolean }): Promise<MarginCreateOutcome> => {
      held += r.count;
      shown = [own(held)];
      return { kind: 'placed', orderId: r.clientOrderId === 'ENTRY-KEY-a' ? 'ORDER-entry-a' : 'ORDER-entry-b', clientOrderId: r.clientOrderId, fillCount: r.count, remainingCount: 0 };
    });
    let closer!: PerpsCloser;
    const gw = createPerpsGateway({
      environment: 'production',
      synthetic: false,
      orders: {
        create: entryCreate,
        getOrder: vi.fn(async (_orderId: string): Promise<MarginOrderRead> => ({ kind: 'not-found' })),
        getOrders: vi.fn(async (_q: { ticker?: string; minTs?: number; limit?: number }): Promise<MarginOrdersRead> => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 })),
        cancel: vi.fn(async (_orderId: string, _q?: { priority?: 'cancel' | 'kill' }): Promise<MarginCancelOutcome> => ({ kind: 'not-found' })),
        setExitTrigger: vi.fn(async (r: ExitTriggerRequest): Promise<ExitTriggerSetOutcome> => {
          lastStop = r;
          return { kind: 'set', trigger: triggerOf(r) };
        }),
        getExitTriggers: vi.fn(async (_ticker: string, _kind?: unknown): Promise<ExitTriggersRead> => ({ kind: 'ok', triggers: lastStop !== undefined ? [triggerOf(lastStop)] : [], skipped: 0 })),
      },
      reads: {
        market: async () => MARKET,
        positions: async () => shown,
        resting: async () => [],
        takerRate: async () => '0.0012',
        dayLoss: async () => 0,
        settledFunds: async () => 50_000_000,
      },
      stopping: { isStopping: () => false },
      tradingLocked: () => false,
      ordersKeyAllows: () => true,
      alarm: { on: () => false, note: () => undefined },
      groupId: () => GROUP,
      feedLive: () => true,
      closeAtOnce: (ticker, why) => closer.closeAtOnce(ticker, why),
      alert: vi.fn(),
      closing: (ticker) => closer.closing(ticker),
      newOrderKey: () => (++entryKeys === 1 ? 'ENTRY-KEY-a' : 'ENTRY-KEY-b'),
      now: () => NOW_MS,
      setTimer,
      clearTimer,
      log: (line) => void gatewayLines.push(line),
    });

    // The close's orders: Kalshi fills each whole, and the feed reports the fill, with the position after it, before the answer comes.
    let closeOrders = 0;
    const closeCreate = vi.fn(async (r: MarginOrderRequest, _o?: { mayStillSend?: () => boolean }): Promise<MarginCreateOutcome> => {
      closeOrders++;
      held -= r.count;
      const orderId = closeOrders === 1 ? 'ORDER-close-a' : 'ORDER-close-b';
      gw.onFill(fillOf({ tradeId: orderId, orderId, clientOrderId: r.clientOrderId, side: 'ask', price: r.price, count: r.count, postPosition: held }));
      return { kind: 'placed', orderId, clientOrderId: r.clientOrderId, fillCount: r.count, remainingCount: 0 };
    });
    let closeKeys = 0;
    const closerAlert = vi.fn((_what: 'close-not-filling'): void => undefined);
    // The close's positions read lags: it shows the 2 held before the add, all through.
    closer = createPerpsCloser({
      environment: 'production',
      synthetic: false,
      orders: { create: closeCreate },
      reads: { market: async () => MARKET, positions: async () => [own(200)] },
      ordersKeyAllows: () => true,
      alarm: { note: () => undefined },
      cancelEntries: (ticker) => gw.cancelEntriesIn(ticker),
      ownSubaccount: (ticker) => gw.subaccountOf(ticker),
      alert: closerAlert,
      knownPosition: (ticker) => gw.knownPosition(ticker),
      noteCloseOrder: (ticker, clientOrderId) => gw.noteCloseOrder(ticker, clientOrderId),
      noteCloseFill: (clientOrderId, fillCount) => gw.noteCloseFill(clientOrderId, fillCount),
      newOrderKey: () => (++closeKeys === 1 ? 'CLOSE-KEY-a' : 'CLOSE-KEY-b'),
      now: () => NOW_MS,
      setTimer,
      clearTimer,
      log: (line) => void closerLines.push(line),
    });

    // The app's entry: 2, filled at once; the feed names its subaccount, 70.
    expect(await gw.place(ENTRY)).toMatchObject({ kind: 'placed', filled: 200 });
    await flush();
    gw.onFill(fillOf({}));
    await flush();
    expect(gw.subaccountOf(TICKER)).toBe(SUB);
    expect(gw.knownPosition(TICKER)).toBe(200);
    // The add: 1 more, judged on a read showing the 2 (and a hand position on cross, which isn't the app's); the feed says 3.
    shown = [own(200), position({ subaccount: 8, subaccountType: 'cross', position: 500 })];
    expect(await gw.place({ ...ENTRY, count: 100 })).toMatchObject({ kind: 'placed', filled: 100 });
    await flush();
    gw.onFill(fillOf({ tradeId: 'TRADE-b', orderId: 'ORDER-entry-b', clientOrderId: 'ENTRY-KEY-b', count: 100, postPosition: 300 }));
    await flush();
    expect(gw.knownPosition(TICKER)).toBe(300);
    expect(held).toBe(300);

    // The owner's Close. Entries in the market are refused while it runs.
    let result: PerpsCloseResult | undefined;
    void closer.close(TICKER).then((r) => {
      result = r;
    });
    const entryMeanwhile = gw.place(ENTRY);
    await flush();
    // The lagging read shows 2: the close sends 2, which fill; the feed says 1 is left. It isn't done.
    expect(closeCreate).toHaveBeenCalledTimes(1);
    expect(closeCreate.mock.calls[0]![0]).toMatchObject({ side: 'ask', count: 200, reduceOnly: true });
    expect(gw.knownPosition(TICKER)).toBe(100);
    expect(result).toBeUndefined();
    expect(closer.closing(TICKER)).toBe(true);
    // The read still shows 2: the close sends the 1 left, whose fill leaves the position flat, and that ends it.
    await fire(QUICK_GAP_MS);
    expect(closeCreate).toHaveBeenCalledTimes(2);
    expect(closeCreate.mock.calls[1]![0]).toMatchObject({ side: 'ask', count: 100, reduceOnly: true });
    expect(held).toBe(0);
    expect(gw.knownPosition(TICKER)).toBe(0);
    expect(gw.subaccountOf(TICKER)).toBeUndefined();
    expect(result).toEqual({ kind: 'closed' });
    expect(closer.closing(TICKER)).toBe(false);
    expect(await entryMeanwhile).toEqual<PerpsPlaceResult>({ kind: 'refused', reason: 'closing' });
    expect(entryCreate).toHaveBeenCalledTimes(2);
    expect(closerAlert).not.toHaveBeenCalled();
    for (const line of gatewayLines) expect(line).toMatch(/^perps gateway: [^0-9]+$/);
    closer.stop();
    gw.stop();
  });
});
