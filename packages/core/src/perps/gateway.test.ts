/**
 * The perps gateway, part 5d-1 (gateway.ts; docs/perps-gateway.md, "5d-1: an entry and its stop" and "5f-2"; decisions 33 to 44, 49 and 50): a behaviour
 * test for every check, read, limit word, outcome and fail-closed branch. The order client, the reads, the shared stops and the margin
 * feed are fakes, and every timer is fired by hand. Synthetic data only: the market numbers are limits.test.ts's KXBTCPERP.
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PerpPosition } from '../kalshi/margin-account';
import type {
  ExitTriggerKind,
  ExitTriggerRequest,
  ExitTriggerSetOutcome,
  ExitTriggersRead,
  KalshiExitTrigger,
  KalshiMarginOrder,
  MarginCancelOutcome,
  MarginCreateOutcome,
  MarginOrderRead,
  MarginOrderRequest,
  MarginOrdersRead,
} from '../kalshi/orders-margin';
import type { MarginFill, MarginOrderUpdate } from '../live/private-margin-messages';
import {
  CONFIRM_GAP_MS,
  CONFIRM_TRIES,
  createPerpsGateway,
  LOOKUP_TRIES,
  READ_DEADLINE_MS,
  SETTLE_MAX_MS,
  STOP_SET_GAP_MS,
  STOP_SET_TRIES,
  WATCH_MS,
  type CloseWhy,
  type PerpsGatewayOptions,
  type PerpsGatewayRefusal,
  type PerpsPlaceResult,
} from './gateway';
import { MAX_DAY_LOSS, MAX_MARGIN_BALANCE, type PerpEntryIntent, type PerpMarketView, type PerpRestingView } from './limits';

const TICKER = 'KXBTCPERP';
// IDs with digits in them: a line holding one fails the no-digit check as well as the no-ID check.
const ORDER_ID = 'ORDER-7f3a9c11';
const OTHER_ORDER_ID = 'ORDER-0d5e6b22';
const KEY = 'CLIENT-KEY-b81e2';
const GROUP = 'GROUP-c42d9';
/** The app's perps subaccount (decision 50), and another one (a hand position, say). */
const SUB = 7;
const ACCOUNT = { subaccount: SUB };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// limits.test.ts's KXBTCPERP: $6.0413 mark, $6.0416 bid, $6.0420 ask, a $0.0001 tick, whole contracts, 1 at least.
const MARKET: PerpMarketView = { ticker: TICKER, active: true, tickSize: 100, minimumQuantity: 100, fractional: false, markPrice: 6_041_300, bestBid: 6_041_600, bestAsk: 6_042_000 };
/** 3 contracts long, taken at the ask, the stop-loss at $5.90: within every limit. */
const TAKE: PerpEntryIntent = { ticker: TICKER, side: 'bid', count: 300, price: 6_042_000, take: true, stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null } };
/** The same, resting a tick under the ask. */
const REST: PerpEntryIntent = { ...TAKE, take: false, price: 6_041_900 };

const position = (o: Partial<PerpPosition> = {}): PerpPosition => ({
  subaccount: SUB,
  subaccountType: 'cross',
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
/** A trigger as Kalshi reads it; a bracket carries TAKE's stop-loss (no take-profit), a trailing stop no trail unless given. */
const trigger = (kind: ExitTriggerKind, status: KalshiExitTrigger['status'], ticker = TICKER, legs: Partial<KalshiExitTrigger> = kind === 'bracket' ? { stopLossPrice: 5_900_000 } : {}): KalshiExitTrigger => ({
  id: 'TRIGGER-a',
  ticker,
  kind,
  status,
  count: 0,
  filledCount: 0,
  createdMs: null,
  updatedMs: null,
  ...legs,
});
/** The trigger Kalshi would hold for a set request: its legs or trail as sent, a cleared leg (null) read as absent. */
const triggerOf = (r: ExitTriggerRequest, status: KalshiExitTrigger['status'] = 'active'): KalshiExitTrigger =>
  trigger(r.kind, status, r.ticker, r.kind === 'bracket' ? { stopLossPrice: r.stopLossPrice ?? undefined, takeProfitPrice: r.takeProfitPrice ?? undefined } : { trailAmount: r.trailAmount, trailBps: r.trailBps });
/** The fake clock: the lookup reads the orders from a minute before the create was sent. */
const NOW_MS = 1_764_590_400_123;
const LOOKUP_QUERY = { ticker: TICKER, minTs: Math.floor(NOW_MS / 1000) - 60, limit: 1000 };
const triggersRead = (triggers: KalshiExitTrigger[], skipped = 0): ExitTriggersRead => ({ kind: 'ok', triggers, skipped });
const order = (o: Partial<KalshiMarginOrder> = {}): KalshiMarginOrder => ({ orderId: ORDER_ID, clientOrderId: KEY, ticker: TICKER, side: 'bid', price: 6_041_900, fillCount: 0, remainingCount: 300, lastUpdateReason: '', createdMs: null, ...o });
const ordersRead = (orders: KalshiMarginOrder[]): MarginOrdersRead => ({ kind: 'ok', orders, cursor: '', skipped: 0 });
const placed = (fillCount: number, remainingCount: number, orderId = ORDER_ID): MarginCreateOutcome => ({ kind: 'placed', orderId, clientOrderId: KEY, fillCount, remainingCount });
const fillOf = (o: Partial<MarginFill> = {}): MarginFill => ({
  tradeId: 'TRADE-a',
  orderId: ORDER_ID,
  clientOrderId: KEY,
  ticker: TICKER,
  isTaker: false,
  side: 'bid',
  tsMs: 0,
  price: 6_041_900,
  count: 100,
  feeCost: 0,
  postPosition: 100,
  orderSource: 'user',
  ...o,
});
const updateOf = (o: Partial<MarginOrderUpdate> = {}): MarginOrderUpdate => ({
  orderId: ORDER_ID,
  clientOrderId: KEY,
  ticker: TICKER,
  side: 'bid',
  price: 6_041_900,
  fillCount: 0,
  remainingCount: 300,
  createdTsMs: null,
  orderSource: 'user',
  ...o,
});
const restingOrder = (o: Partial<PerpRestingView> = {}): PerpRestingView => ({ ticker: TICKER, side: 'bid', price: 5_990_000, remaining: 100, ...o });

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

interface Timer {
  fn: () => void;
  ms: number;
  done: boolean;
}

/** Each test's lines, checked after it: fixed phrases only. */
const linesOfEachTest: string[][] = [];

function setup(over: Partial<PerpsGatewayOptions> = {}) {
  const timers: Timer[] = [];
  const logs: string[] = [];
  linesOfEachTest.push(logs);
  let keys = 0;
  /** The positions read before the create (the entry's) and after it (the subaccount check's). */
  const pos = {
    before: vi.fn(async (): Promise<PerpPosition[]> => []),
    after: vi.fn(async (): Promise<PerpPosition[]> => [position()]),
  };
  const setCrossExitTrigger = vi.fn(async (r: ExitTriggerRequest, _q?: { subaccount: number }): Promise<ExitTriggerSetOutcome> => ({
    kind: 'set',
    trigger: triggerOf(r),
  }));
  const orders = {
    create: vi.fn(async (_r: MarginOrderRequest, _o?: { mayStillSend?: () => boolean }): Promise<MarginCreateOutcome> => placed(300, 0)),
    getOrder: vi.fn(async (_orderId: string): Promise<MarginOrderRead> => ({ kind: 'ok', order: order() })),
    getOrders: vi.fn(async (_q: { ticker?: string; minTs?: number; limit?: number }): Promise<MarginOrdersRead> => ordersRead([])),
    cancel: vi.fn(async (_orderId: string, _q?: { subaccount?: number; priority?: 'cancel' | 'kill' }): Promise<MarginCancelOutcome> => ({
      kind: 'canceled',
      reducedBy: 300,
    })),
    setCrossExitTrigger,
    /** Kalshi's read: the last stop set, active as sent; before any set, TAKE's (a position's stop set earlier). */
    getCrossExitTriggers: vi.fn(async (ticker: string, _q?: { subaccount: number }, kind?: ExitTriggerKind): Promise<ExitTriggersRead> => {
      const last = setCrossExitTrigger.mock.calls.at(-1)?.[0];
      const held = last !== undefined ? triggerOf(last) : trigger('bracket', 'active', ticker);
      return triggersRead(kind === undefined || held.kind === kind ? [held] : []);
    }),
  };
  const reads = {
    market: vi.fn(async (_ticker: string): Promise<PerpMarketView> => MARKET),
    positions: vi.fn((): Promise<PerpPosition[]> => (orders.create.mock.calls.length > 0 ? pos.after() : pos.before())),
    resting: vi.fn(async (): Promise<PerpRestingView[]> => []),
    takerRate: vi.fn(async (_ticker: string): Promise<string | undefined> => '0.0012'),
    dayLoss: vi.fn(async (): Promise<number> => 0),
    settledFunds: vi.fn(async (): Promise<number | null> => 50_000_000),
  };
  const isStopping = vi.fn((): boolean => false);
  const tradingLocked = vi.fn((): boolean => false);
  const ordersKeyAllows = vi.fn((): boolean => true);
  const alarm = { on: vi.fn((): boolean => false), note: vi.fn((): void => undefined) };
  const groupId = vi.fn((): string | undefined => GROUP);
  const subaccount = vi.fn((): number | undefined => SUB);
  const feedLive = vi.fn((): boolean => true);
  const closeAtOnce = vi.fn((_ticker: string, _why: CloseWhy): void => undefined);
  const alert = vi.fn((_what: 'outside-subaccount'): void => undefined);
  const clearTimer = vi.fn((x: unknown): void => {
    if (typeof x === 'object' && x !== null) (x as Timer).done = true;
  });
  const gw = createPerpsGateway({
    environment: 'production',
    synthetic: false,
    orders,
    reads,
    stopping: { isStopping },
    tradingLocked,
    ordersKeyAllows,
    alarm,
    groupId,
    subaccount,
    feedLive,
    closeAtOnce,
    alert,
    newOrderKey: () => (++keys === 1 ? KEY : `${KEY}-${keys}`),
    now: () => NOW_MS,
    setTimer: (fn, ms) => {
      const x: Timer = { fn, ms, done: false };
      timers.push(x);
      return x;
    },
    clearTimer,
    log: (line) => void logs.push(line),
    ...over,
  });
  const pending = (ms: number): Timer[] => timers.filter((x) => !x.done && x.ms === ms);
  /** Fires every timer of `ms` pending now (not those it starts), then lets what they start settle. */
  const fire = async (ms: number): Promise<void> => {
    for (const x of pending(ms)) {
      x.done = true;
      x.fn();
    }
    await flush();
  };
  /**
   * For a take only (no watch, whose period is a read's deadline too): every deadline and gap, until none is left. It settles what is
   * under way first, so only a read that hangs reaches its deadline.
   */
  const drain = async (): Promise<void> => {
    await flush();
    for (let i = 0; i < 20 && (pending(READ_DEADLINE_MS).length > 0 || pending(CONFIRM_GAP_MS).length > 0 || pending(STOP_SET_GAP_MS).length > 0); i++) {
      await fire(READ_DEADLINE_MS);
      await fire(CONFIRM_GAP_MS);
      await fire(STOP_SET_GAP_MS);
    }
  };
  /** Places `intent` without waiting for its answer, which lands in `result`. */
  const start = (intent: PerpEntryIntent): { result: () => PerpsPlaceResult | undefined } => {
    let result: PerpsPlaceResult | undefined;
    void gw.place(intent).then((r) => {
      result = r;
    });
    return { result: () => result };
  };
  return {
    gw,
    orders,
    reads,
    pos,
    isStopping,
    tradingLocked,
    ordersKeyAllows,
    alarm,
    groupId,
    subaccount,
    feedLive,
    closeAtOnce,
    alert,
    clearTimer,
    timers,
    logs,
    pending,
    fire,
    drain,
    start,
  };
}
type T = ReturnType<typeof setup>;

const refused = (reason: PerpsGatewayRefusal): PerpsPlaceResult => ({ kind: 'refused', reason });
const READ_NAMES = ['market', 'positions', 'resting', 'takerRate', 'dayLoss', 'settledFunds'] as const;

function expectNothingRead(t: T): void {
  for (const name of READ_NAMES) expect(t.reads[name]).not.toHaveBeenCalled();
  expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
  expect(t.orders.getOrders).not.toHaveBeenCalled();
  expect(t.orders.getOrder).not.toHaveBeenCalled();
}
function expectNothingSent(t: T): void {
  expect(t.orders.create).not.toHaveBeenCalled();
  expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
  expect(t.orders.cancel).not.toHaveBeenCalled();
}
/** A resting entry, placed with nothing filled: 3 contracts rest. */
async function restingEntry(t: T): Promise<void> {
  t.orders.create.mockResolvedValueOnce(placed(0, 300));
  expect(await t.gw.place(REST)).toEqual({ kind: 'placed', orderKey: KEY, orderId: ORDER_ID, filled: 0, resting: 300 });
  await flush();
}

afterEach(() => {
  // Lines are fixed phrases with counts only (the header): never an order ID, a client order ID, a group, a price or a count.
  for (const logs of linesOfEachTest.splice(0)) {
    for (const line of logs) {
      expect(line).toMatch(/^perps gateway: [^0-9]+$/);
      for (const id of [ORDER_ID, OTHER_ORDER_ID, KEY, GROUP]) expect(line).not.toContain(id);
    }
  }
});

describe('the checks before the reads (each fails closed)', () => {
  interface CheckCase {
    name: string;
    word: PerpsGatewayRefusal;
    intent?: PerpEntryIntent;
    over?: Partial<PerpsGatewayOptions>;
    arrange?: (t: T) => void;
  }
  const CHECKS: CheckCase[] = [
    { name: 'a stop of the gateway', word: 'stopped', arrange: (t) => t.gw.stop() },
    { name: 'a synthetic run', word: 'simulated', over: { synthetic: true } },
    { name: 'synthetic given as text', word: 'simulated', over: { synthetic: 'false' } },
    { name: 'synthetic left out', word: 'simulated', over: { synthetic: undefined } },
    { name: 'the demo environment', word: 'simulated', over: { environment: 'demo' } },
    { name: 'production in capitals', word: 'simulated', over: { environment: 'Production' } },
    { name: 'no environment', word: 'simulated', over: { environment: undefined } },
    { name: 'a key held for cancels only', word: 'cancels-only', arrange: (t) => t.ordersKeyAllows.mockReturnValue(false) },
    { name: "the key's answer not a plain true", word: 'cancels-only', arrange: (t) => t.ordersKeyAllows.mockReturnValue(notPlain('true')) },
    { name: "the key's look throwing", word: 'cancels-only', arrange: (t) => t.ordersKeyAllows.mockImplementation(boom) },
    { name: 'a press of the kill switch', word: 'stopping', arrange: (t) => t.isStopping.mockReturnValue(true) },
    { name: "the press's answer not a plain false", word: 'stopping', arrange: (t) => t.isStopping.mockReturnValue(notPlain(undefined)) },
    { name: "the press's look throwing", word: 'stopping', arrange: (t) => t.isStopping.mockImplementation(boom) },
    { name: 'the error alarm', word: 'error-alarm', arrange: (t) => t.alarm.on.mockReturnValue(true) },
    { name: "the alarm's answer not a plain false", word: 'error-alarm', arrange: (t) => t.alarm.on.mockReturnValue(notPlain(0)) },
    { name: "the alarm's look throwing", word: 'error-alarm', arrange: (t) => t.alarm.on.mockImplementation(boom) },
    { name: 'the trading lock', word: 'locked', arrange: (t) => t.tradingLocked.mockReturnValue(true) },
    { name: "the lock's answer not a plain false", word: 'locked', arrange: (t) => t.tradingLocked.mockReturnValue(notPlain(null)) },
    { name: "the lock's look throwing", word: 'locked', arrange: (t) => t.tradingLocked.mockImplementation(boom) },
    { name: "no subaccount of the app's", word: 'no-subaccount', arrange: (t) => t.subaccount.mockReturnValue(undefined) },
    { name: 'subaccount 0 (the primary account)', word: 'no-subaccount', arrange: (t) => t.subaccount.mockReturnValue(0) },
    { name: 'subaccount 64 (past the numbered ones)', word: 'no-subaccount', arrange: (t) => t.subaccount.mockReturnValue(64) },
    { name: 'a subaccount that is not whole', word: 'no-subaccount', arrange: (t) => t.subaccount.mockReturnValue(1.5) },
    { name: "the subaccount's look throwing", word: 'no-subaccount', arrange: (t) => t.subaccount.mockImplementation(boom) },
    { name: 'no margin group', word: 'no-order-group', arrange: (t) => t.groupId.mockReturnValue(undefined) },
    { name: 'an empty group', word: 'no-order-group', arrange: (t) => t.groupId.mockReturnValue('') },
    { name: 'a group that is not text', word: 'no-order-group', arrange: (t) => t.groupId.mockReturnValue(42 as unknown as string) },
    { name: "the group's look throwing", word: 'no-order-group', arrange: (t) => t.groupId.mockImplementation(boom) },
    { name: 'a resting entry while the feed is down', word: 'feed-not-live', intent: REST, arrange: (t) => t.feedLive.mockReturnValue(false) },
    { name: "a resting entry, the feed's answer not a plain true", word: 'feed-not-live', intent: REST, arrange: (t) => t.feedLive.mockReturnValue(notPlain(1)) },
    { name: "a resting entry, the feed's look throwing", word: 'feed-not-live', intent: REST, arrange: (t) => t.feedLive.mockImplementation(boom) },
  ];

  it.each(CHECKS)('$name: refused $word, with nothing read or sent', async ({ word, intent, over, arrange }) => {
    const t = setup(over);
    arrange?.(t);
    expect(await t.gw.place(intent ?? TAKE)).toEqual(refused(word));
    expectNothingRead(t);
    expectNothingSent(t);
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.logs).toEqual([`perps gateway: an entry was refused (${word})`]);
  });

  it("names the first check that refuses, in the spec's order: the key, the press, the alarm, the lock, the subaccount, the group, the feed", async () => {
    const t = setup();
    t.ordersKeyAllows.mockReturnValue(false);
    t.isStopping.mockReturnValue(true);
    t.alarm.on.mockReturnValue(true);
    t.tradingLocked.mockReturnValue(true);
    t.subaccount.mockReturnValue(undefined);
    t.groupId.mockReturnValue(undefined);
    t.feedLive.mockReturnValue(false);
    const word = async (): Promise<string> => {
      const r = await t.gw.place(REST);
      return r.kind === 'refused' ? r.reason : r.kind;
    };
    expect(await word()).toBe('cancels-only');
    t.ordersKeyAllows.mockReturnValue(true);
    expect(await word()).toBe('stopping');
    t.isStopping.mockReturnValue(false);
    expect(await word()).toBe('error-alarm');
    t.alarm.on.mockReturnValue(false);
    expect(await word()).toBe('locked');
    t.tradingLocked.mockReturnValue(false);
    expect(await word()).toBe('no-subaccount');
    t.subaccount.mockReturnValue(SUB);
    expect(await word()).toBe('no-order-group');
    t.groupId.mockReturnValue(GROUP);
    expect(await word()).toBe('feed-not-live');
    t.feedLive.mockReturnValue(true);
    expect(await word()).toBe('placed');
  });

  it('a stop of the gateway comes before the environment, and the environment before every other look', async () => {
    const t = setup({ synthetic: true, environment: 'demo' });
    t.ordersKeyAllows.mockReturnValue(false);
    t.tradingLocked.mockReturnValue(true);
    expect(await t.gw.place(TAKE)).toEqual(refused('simulated'));
    expect(t.ordersKeyAllows).not.toHaveBeenCalled();
    t.gw.stop();
    expect(await t.gw.place(TAKE)).toEqual(refused('stopped'));
  });

  it('a take does not need the margin feed: it goes while the feed is down, and the feed is never asked', async () => {
    const t = setup();
    t.feedLive.mockReturnValue(false);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    expect(t.feedLive).not.toHaveBeenCalled();
  });

  it('a resting entry goes while the feed is live', async () => {
    const t = setup();
    await restingEntry(t);
    expect(t.feedLive).toHaveBeenCalled();
  });

  it.each([
    { name: 'by amount', stop: { kind: 'trailing', trailAmount: 50_000 } },
    { name: 'by basis points', stop: { kind: 'trailing', trailBps: 50 } },
  ] as { name: string; stop: PerpEntryIntent['stop'] }[])(
    'a trailing stop ($name) is refused trailing-stop before the reads: the cross stop is a bracket (119a)',
    async ({ stop }) => {
      const t = setup();
      expect(await t.gw.place({ ...TAKE, stop })).toEqual(refused('trailing-stop'));
      expect(await t.gw.place({ ...REST, stop })).toEqual(refused('trailing-stop'));
      expectNothingRead(t);
      expectNothingSent(t);
      expect(t.logs).toEqual(['perps gateway: an entry was refused (trailing-stop)', 'perps gateway: an entry was refused (trailing-stop)']);
    },
  );

  it('an intent that is not one is refused bad-intent, with nothing read', async () => {
    const t = setup();
    expect(await t.gw.place(null as unknown as PerpEntryIntent)).toEqual(refused('bad-intent'));
    expect(await t.gw.place({ ...TAKE, ticker: 7 } as unknown as PerpEntryIntent)).toEqual(refused('bad-intent'));
    expectNothingRead(t);
    expectNothingSent(t);
  });
});

describe('the reads, fresh, each within its deadline', () => {
  const HOW = ['rejects', 'throws', 'times out'] as const;
  const CASES = READ_NAMES.flatMap((read) => HOW.map((how) => ({ read, how })));

  it.each(CASES)('the $read read $how: refused reads-failed, nothing sent', async ({ read, how }) => {
    const t = setup();
    const m = t.reads[read] as unknown as Mock<(...args: unknown[]) => Promise<unknown>>;
    if (how === 'rejects') m.mockImplementation(() => Promise.reject(new Error('boom')));
    else if (how === 'throws') m.mockImplementation(boom);
    else m.mockImplementation(() => never());
    const run = t.start(TAKE);
    await flush();
    if (how === 'times out') {
      // Only the hanging read's deadline is left, and it is READ_DEADLINE_MS.
      expect(run.result()).toBeUndefined();
      expect(t.pending(READ_DEADLINE_MS)).toHaveLength(1);
      await t.fire(READ_DEADLINE_MS);
    }
    expect(run.result()).toEqual(refused('reads-failed'));
    expectNothingSent(t);
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
  });

  it.each(['positions', 'resting'] as const)('a %s read that is not a list refuses reads-failed', async (read) => {
    const t = setup();
    if (read === 'positions') t.pos.before.mockResolvedValue(null as unknown as PerpPosition[]);
    else t.reads.resting.mockResolvedValue({} as unknown as PerpRestingView[]);
    expect(await t.gw.place(TAKE)).toEqual(refused('reads-failed'));
    expectNothingSent(t);
  });

  it("reads each once, the market's and the fee rate's for the intent's market, and clears every deadline once read", async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0, 0));
    await t.gw.place(TAKE);
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expect(t.reads.market).toHaveBeenCalledWith(TICKER);
    expect(t.reads.takerRate).toHaveBeenCalledWith(TICKER);
    for (const name of ['resting', 'dayLoss', 'settledFunds'] as const) expect(t.reads[name]).toHaveBeenCalledTimes(1);
    expect(t.pos.before).toHaveBeenCalledTimes(1);
    expect(t.pending(READ_DEADLINE_MS)).toHaveLength(0);
  });

  interface LimitCase {
    word: PerpsGatewayRefusal;
    intent?: PerpEntryIntent;
    arrange?: (t: T) => void;
  }
  const LIMITS: LimitCase[] = [
    { word: 'over-notional', intent: { ...TAKE, count: 2500, stop: { kind: 'bracket', stopLossPrice: 6_000_000, takeProfitPrice: null } } },
    { word: 'over-loss-to-stop', intent: { ...TAKE, count: 1000, stop: { kind: 'bracket', stopLossPrice: 5_042_000, takeProfitPrice: null } } },
    { word: 'over-slippage', intent: { ...TAKE, price: 6_054_100 } },
    { word: 'would-cross', intent: { ...REST, price: 6_042_000 } },
    { word: 'not-a-perps-market', intent: { ...TAKE, ticker: 'KXSOLPERP' }, arrange: (t) => t.reads.market.mockResolvedValue({ ...MARKET, ticker: 'KXSOLPERP' }) },
    { word: 'another-market-open', arrange: (t) => t.pos.before.mockResolvedValue([position({ ticker: 'KXETHPERP', position: 100, entryPrice: 1_700_000 })]) },
    { word: 'opposite-position', arrange: (t) => t.pos.before.mockResolvedValue([position({ position: -100 })]) },
    { word: 'too-many-resting', intent: REST, arrange: (t) => t.reads.resting.mockResolvedValue([restingOrder(), restingOrder()]) },
    { word: 'no-fee-rate', arrange: (t) => t.reads.takerRate.mockResolvedValue(undefined) },
    { word: 'day-loss-reached', arrange: (t) => t.reads.dayLoss.mockResolvedValue(MAX_DAY_LOSS) },
    { word: 'balance-unreadable', arrange: (t) => t.reads.settledFunds.mockResolvedValue(null) },
    { word: 'over-margin-balance', arrange: (t) => t.reads.settledFunds.mockResolvedValue(MAX_MARGIN_BALANCE + 1) },
    { word: 'market-not-active', arrange: (t) => t.reads.market.mockResolvedValue({ ...MARKET, active: false }) },
    { word: 'bad-reads', arrange: (t) => t.reads.dayLoss.mockResolvedValue(Number.NaN) },
  ];

  it.each(LIMITS)("judgeEntry's word comes through: $word, nothing sent", async ({ word, intent, arrange }) => {
    const t = setup();
    arrange?.(t);
    expect(await t.gw.place(intent ?? TAKE)).toEqual(refused(word));
    expectNothingSent(t);
    expect(t.logs).toEqual([`perps gateway: an entry was refused (${word})`]);
  });
});

describe('an add: a position open in the market (decisions 34 and 39)', () => {
  it("goes while the market's trigger read shows one active and skipped none; the read names the market", async () => {
    const t = setup();
    t.pos.before.mockResolvedValue([position()]);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    expect(t.orders.getCrossExitTriggers).toHaveBeenNthCalledWith(1, TICKER, ACCOUNT);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });

  it('a trailing stop active on the position counts too', async () => {
    const t = setup();
    t.pos.before.mockResolvedValue([position()]);
    t.orders.getCrossExitTriggers.mockResolvedValueOnce(triggersRead([trigger('bracket', 'canceled'), trigger('trailing', 'active')]));
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it('an active bracket with a stop-loss and a take-profit counts, beside a take-profit-only one', async () => {
    const t = setup();
    t.pos.before.mockResolvedValue([position()]);
    t.orders.getCrossExitTriggers.mockResolvedValueOnce(
      triggersRead([trigger('bracket', 'active', TICKER, { takeProfitPrice: 6_200_000 }), trigger('bracket', 'active', TICKER, { stopLossPrice: 5_900_000, takeProfitPrice: 6_200_000 })]),
    );
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  const NO_STOP: { name: string; arrange: (t: T) => void; timesOut?: boolean }[] = [
    { name: 'no trigger', arrange: (t) => t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([])) },
    { name: 'one pending on entry', arrange: (t) => t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([trigger('bracket', 'pending_on_entry')])) },
    { name: 'one cancelled', arrange: (t) => t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([trigger('bracket', 'canceled')])) },
    // A take-profit alone protects nothing: no stop-loss leg.
    {
      name: 'an active bracket with a take-profit only',
      arrange: (t) => t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([trigger('bracket', 'active', TICKER, { takeProfitPrice: 6_200_000 })])),
    },
    {
      name: "another market's active one",
      arrange: (t) => t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([trigger('bracket', 'active', 'KXETHPERP')])),
    },
    {
      name: 'an active one in a read that skipped one',
      arrange: (t) => t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([trigger('bracket', 'active')], 1)),
    },
    { name: 'a failed read', arrange: (t) => t.orders.getCrossExitTriggers.mockResolvedValue({ kind: 'failed', code: 'unreadable' }) },
    { name: 'a rejected read', arrange: (t) => t.orders.getCrossExitTriggers.mockRejectedValue(new Error('boom')) },
    { name: 'a read that throws', arrange: (t) => t.orders.getCrossExitTriggers.mockImplementation(boom) },
    { name: 'a read that times out', arrange: (t) => t.orders.getCrossExitTriggers.mockImplementation(() => never()), timesOut: true },
  ];

  it.each(NO_STOP)('$name: refused no-active-stop, nothing sent', async ({ arrange, timesOut }) => {
    const t = setup();
    t.pos.before.mockResolvedValue([position()]);
    arrange(t);
    const run = t.start(TAKE);
    await flush();
    if (timesOut === true) {
      expect(run.result()).toBeUndefined();
      expect(t.pending(READ_DEADLINE_MS)).toHaveLength(1);
      await t.fire(READ_DEADLINE_MS);
    }
    expect(run.result()).toEqual(refused('no-active-stop'));
    expectNothingSent(t);
  });

  it("a position of 0 in the market, or one in another market, is no add: no trigger read", async () => {
    const t = setup();
    t.pos.before.mockResolvedValue([position({ position: 0, entryPrice: 0 })]);
    t.orders.create.mockResolvedValue(placed(0, 0));
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    const u = setup();
    u.pos.before.mockResolvedValue([position({ ticker: 'KXETHPERP', position: 100, entryPrice: 1_700_000 })]);
    expect(await u.gw.place(TAKE)).toEqual(refused('another-market-open'));
    expect(u.orders.getCrossExitTriggers).not.toHaveBeenCalled();
  });
});

describe('the looks again, right before the send', () => {
  const AGAIN: { name: string; word: PerpsGatewayRefusal; intent?: PerpEntryIntent; flip: (t: T) => void }[] = [
    { name: 'the gateway stopped', word: 'stopped', flip: (t) => t.gw.stop() },
    { name: 'the key held for cancels only', word: 'cancels-only', flip: (t) => t.ordersKeyAllows.mockReturnValue(false) },
    { name: 'a press of the kill switch', word: 'stopping', flip: (t) => t.isStopping.mockReturnValue(true) },
    { name: 'the error alarm', word: 'error-alarm', flip: (t) => t.alarm.on.mockReturnValue(true) },
    { name: 'the trading lock', word: 'locked', flip: (t) => t.tradingLocked.mockReturnValue(true) },
    { name: 'the margin group gone', word: 'no-order-group', flip: (t) => t.groupId.mockReturnValue(undefined) },
    { name: 'the subaccount gone', word: 'no-subaccount', flip: (t) => t.subaccount.mockReturnValue(undefined) },
    { name: 'the subaccount changed to another', word: 'no-subaccount', flip: (t) => t.subaccount.mockReturnValue(8) },
    { name: "the feed dropping, for a resting entry", word: 'feed-not-live', intent: REST, flip: (t) => t.feedLive.mockReturnValue(false) },
  ];

  it.each(AGAIN)('$name during the reads: refused $word, nothing sent', async ({ word, intent, flip }) => {
    const t = setup();
    const held = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(held.promise);
    const run = t.start(intent ?? TAKE);
    await flush();
    expect(t.reads.settledFunds).toHaveBeenCalledTimes(1);
    expect(run.result()).toBeUndefined();
    flip(t);
    held.resolve(MARKET);
    await flush();
    expect(run.result()).toEqual(refused(word));
    expectNothingSent(t);
  });

  it("the feed dropping during a take's reads does not refuse it", async () => {
    const t = setup();
    const held = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(held.promise);
    const run = t.start(TAKE);
    await flush();
    t.feedLive.mockReturnValue(false);
    held.resolve(MARKET);
    await flush();
    expect(run.result()).toMatchObject({ kind: 'placed' });
  });

  it("the create's own last look (mayStillSend) is false once any check turns on, or the group or the subaccount is not the one sent", async () => {
    const t = setup();
    let look: (() => boolean) | undefined;
    t.orders.create.mockImplementationOnce(async (_r, o) => {
      look = o?.mayStillSend;
      return placed(0, 300);
    });
    await t.gw.place(REST);
    expect(look).toBeTypeOf('function');
    const may = look as () => boolean;
    expect(may()).toBe(true);
    const flips: [string, () => void, () => void][] = [
      ['key', () => t.ordersKeyAllows.mockReturnValue(false), () => t.ordersKeyAllows.mockReturnValue(true)],
      ['key throws', () => t.ordersKeyAllows.mockImplementation(boom), () => t.ordersKeyAllows.mockReturnValue(true)],
      ['press', () => t.isStopping.mockReturnValue(true), () => t.isStopping.mockReturnValue(false)],
      ['alarm', () => t.alarm.on.mockReturnValue(true), () => t.alarm.on.mockReturnValue(false)],
      ['lock', () => t.tradingLocked.mockReturnValue(true), () => t.tradingLocked.mockReturnValue(false)],
      ['no group', () => t.groupId.mockReturnValue(undefined), () => t.groupId.mockReturnValue(GROUP)],
      ['another group', () => t.groupId.mockReturnValue('GROUP-other'), () => t.groupId.mockReturnValue(GROUP)],
      ['group throws', () => t.groupId.mockImplementation(boom), () => t.groupId.mockReturnValue(GROUP)],
      ['no subaccount', () => t.subaccount.mockReturnValue(undefined), () => t.subaccount.mockReturnValue(SUB)],
      ['another subaccount', () => t.subaccount.mockReturnValue(8), () => t.subaccount.mockReturnValue(SUB)],
      ['subaccount throws', () => t.subaccount.mockImplementation(boom), () => t.subaccount.mockReturnValue(SUB)],
      ['feed', () => t.feedLive.mockReturnValue(false), () => t.feedLive.mockReturnValue(true)],
    ];
    for (const [what, on, off] of flips) {
      on();
      expect([what, may()]).toEqual([what, false]);
      off();
      expect([what, may()]).toEqual([what, true]);
    }
    t.gw.stop();
    expect(may()).toBe(false);
  });

  it('the group sent is read once after the looks: a group gone by then refuses no-order-group, and nothing goes without one', async () => {
    const t = setup();
    // The look before the reads and the look again see the group; the read of the group to send finds none.
    t.groupId.mockReturnValueOnce(GROUP).mockReturnValueOnce(GROUP).mockReturnValue(undefined);
    expect(await t.gw.place(TAKE)).toEqual(refused('no-order-group'));
    expect(t.groupId).toHaveBeenCalledTimes(3);
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expectNothingSent(t);
  });

  it('a subaccount that changes while the create waits withdraws it at the last look: the create names the one judged', async () => {
    const t = setup();
    t.orders.create.mockImplementationOnce(async (r, o) => {
      expect(r.subaccount).toBe(SUB);
      t.subaccount.mockReturnValue(8);
      expect(o?.mayStillSend?.()).toBe(false);
      return { kind: 'refused', status: 0, code: 'withdrawn' };
    });
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
  });

  it("a take's last look does not ask the feed", async () => {
    const t = setup();
    let look: (() => boolean) | undefined;
    t.orders.create.mockImplementationOnce(async (_r, o) => {
      look = o?.mayStillSend;
      return placed(0, 0);
    });
    await t.gw.place(TAKE);
    t.feedLive.mockReturnValue(false);
    expect(look?.()).toBe(true);
  });
});

describe('the create', () => {
  it("a take: limit at its price and count, immediate-or-cancel, not post-only, no cancel-on-pause, never reduce-only, taker_at_cross, the group, the key, the app's subaccount", async () => {
    const t = setup();
    await t.gw.place(TAKE);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.orders.create.mock.calls[0]![0]).toStrictEqual({
      ticker: TICKER,
      side: 'bid',
      price: 6_042_000,
      count: 300,
      timeInForce: 'immediate_or_cancel',
      postOnly: false,
      reduceOnly: false,
      selfTradePrevention: 'taker_at_cross',
      cancelOrderOnPause: false,
      clientOrderId: KEY,
      orderGroupId: GROUP,
      subaccount: SUB,
    });
  });

  it('a resting entry: good-till-cancelled, post-only, cancel-on-pause, never reduce-only', async () => {
    const t = setup();
    await restingEntry(t);
    expect(t.orders.create.mock.calls[0]![0]).toStrictEqual({
      ticker: TICKER,
      side: 'bid',
      price: 6_041_900,
      count: 300,
      timeInForce: 'good_till_canceled',
      postOnly: true,
      reduceOnly: false,
      selfTradePrevention: 'taker_at_cross',
      cancelOrderOnPause: true,
      clientOrderId: KEY,
      orderGroupId: GROUP,
      subaccount: SUB,
    });
  });

  it("a short take goes on the ask side at its own price and count", async () => {
    const t = setup();
    const short: PerpEntryIntent = { ...TAKE, side: 'ask', price: 6_041_600, count: 200, stop: { kind: 'bracket', stopLossPrice: 6_200_000, takeProfitPrice: 5_800_000 } };
    expect(await t.gw.place(short)).toMatchObject({ kind: 'placed' });
    expect(t.orders.create.mock.calls[0]![0]).toMatchObject({ side: 'ask', price: 6_041_600, count: 200, reduceOnly: false });
  });

  it('the order key is a new random UUID when none is injected, and the result names it', async () => {
    const t = setup({ newOrderKey: undefined });
    t.orders.create.mockResolvedValue(placed(0, 0));
    const a = await t.gw.place(TAKE);
    const b = await t.gw.place(TAKE);
    const [ka, kb] = t.orders.create.mock.calls.map((c) => c[0].clientOrderId);
    expect(ka).toMatch(UUID);
    expect(kb).toMatch(UUID);
    expect(ka).not.toBe(kb);
    expect(a).toMatchObject({ orderKey: ka });
    expect(b).toMatchObject({ orderKey: kb });
  });
});

describe('the outcomes', () => {
  it('placed, a take that filled: its result, the stop set at once, nothing left to watch', async () => {
    const t = setup();
    expect(await t.gw.place(TAKE)).toEqual({ kind: 'placed', orderKey: KEY, orderId: ORDER_ID, filled: 300, resting: 0 });
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.logs).toContain('perps gateway: a take was placed');
  });

  it('placed, a take that filled nothing: no stop, nothing watched', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0, 0));
    expect(await t.gw.place(TAKE)).toEqual({ kind: 'placed', orderKey: KEY, orderId: ORDER_ID, filled: 0, resting: 0 });
    await flush();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.pending(WATCH_MS)).toHaveLength(0);
  });

  it('placed, resting: read every WATCH_MS by getOrder; its first fill sets the stop once; its end stops the watch', async () => {
    const t = setup();
    await restingEntry(t);
    expect(t.logs).toContain('perps gateway: an entry was placed');
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.orders.getOrder).not.toHaveBeenCalled();
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 100, remainingCount: 200 }) });
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 300, remainingCount: 0 }) });
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).toHaveBeenCalledTimes(3);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).toHaveBeenCalledTimes(3);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it('placed, resting with a part filled at once: the stop is set and the rest is watched', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(100, 200));
    expect(await t.gw.place(REST)).toEqual({ kind: 'placed', orderKey: KEY, orderId: ORDER_ID, filled: 100, resting: 200 });
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
  });

  it.each([
    { name: 'not found', read: (): Promise<MarginOrderRead> => Promise.resolve({ kind: 'not-found' }) },
    { name: 'failed', read: (): Promise<MarginOrderRead> => Promise.resolve({ kind: 'failed', code: 'unreadable' }) },
    { name: 'rejected', read: (): Promise<MarginOrderRead> => Promise.reject(new Error('boom')) },
  ])('a watch read $name changes nothing, and the watch goes on', async ({ read }) => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockImplementationOnce(read);
    await t.fire(WATCH_MS);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    t.orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order({ fillCount: 100, remainingCount: 200 }) });
    await t.fire(WATCH_MS);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it('a watch read that times out ends at its deadline, and the watch goes on', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockImplementationOnce(() => never());
    await t.fire(WATCH_MS);
    // The read's deadline is pending, not a new watch.
    expect(t.pending(READ_DEADLINE_MS)).toHaveLength(1);
    await t.fire(READ_DEADLINE_MS);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    t.orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order({ fillCount: 100, remainingCount: 200 }) });
    await t.fire(WATCH_MS);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it('refused by Kalshi: not-placed with its code, the alarm noted once, nothing watched or looked up', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    expect(await t.gw.place(REST)).toEqual({ kind: 'not-placed', orderKey: KEY, code: 'insufficient_balance' });
    await flush();
    expect(t.alarm.note).toHaveBeenCalledTimes(1);
    expect(t.logs).toContain('perps gateway: an entry was not placed (insufficient_balance)');
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    expect(t.orders.getOrders).not.toHaveBeenCalled();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });

  it("refused by the order client itself (status 0, nothing sent): not-placed, the alarm not noted", async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(await t.gw.place(TAKE)).toEqual({ kind: 'not-placed', orderKey: KEY, code: 'not-sent' });
    await flush();
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.pending(WATCH_MS)).toHaveLength(0);
  });

  it('unknown: the alarm noted once, looked up by its client order ID at once and at each watch; found, it is tracked and its fill sets the stop', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    t.orders.getOrders.mockResolvedValue(ordersRead([order({ orderId: OTHER_ORDER_ID, clientOrderId: 'SOMEONE-ELSE' })]));
    expect(await t.gw.place(REST)).toEqual({ kind: 'unknown', orderKey: KEY });
    await flush();
    expect(t.alarm.note).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrders).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrders).toHaveBeenCalledWith(LOOKUP_QUERY);
    // The lookup names no subaccount: it reads every subaccount's orders, so the order is found wherever it landed (decision 50).
    expect(t.orders.getOrders.mock.calls[0]![0]).not.toHaveProperty('subaccount');
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    t.orders.getOrders.mockResolvedValue(ordersRead([order({ orderId: OTHER_ORDER_ID, clientOrderId: 'SOMEONE-ELSE' }), order({ fillCount: 100, remainingCount: 200 })]));
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders).toHaveBeenCalledTimes(3);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.logs).toContain('perps gateway: an entry of unknown outcome was found');
    // Found, it is read by its order ID from now on.
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders).toHaveBeenCalledTimes(3);
    expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(t.alarm.note).toHaveBeenCalledTimes(1);
  });

  it('unknown, found filled whole at once: the stop is set and nothing is watched', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    t.orders.getOrders.mockResolvedValue(ordersRead([order({ fillCount: 300, remainingCount: 0 })]));
    expect(await t.gw.place(TAKE)).toEqual({ kind: 'unknown', orderKey: KEY });
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
  });

  it('unknown, never found: LOOKUP_TRIES lookups (failed ones counted), then it is no longer looked for; it is never sent again', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    t.orders.getOrders.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    await t.gw.place(REST);
    await flush();
    const gaveUp = 'perps gateway: an entry of unknown outcome was not found; it is no longer looked for';
    for (let i = 1; i < LOOKUP_TRIES; i++) {
      expect(t.orders.getOrders).toHaveBeenCalledTimes(i);
      expect(t.pending(WATCH_MS)).toHaveLength(1);
      expect(t.logs).not.toContain(gaveUp);
      await t.fire(WATCH_MS);
    }
    expect(t.orders.getOrders).toHaveBeenCalledTimes(LOOKUP_TRIES);
    expect(t.logs).toContain(gaveUp);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders).toHaveBeenCalledTimes(LOOKUP_TRIES);
    expect(t.orders.getOrder).not.toHaveBeenCalled();
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });

  it('unknown, no longer looked for: a fill the feed names by its client order ID still sets the stop', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    t.gw.onFill(fillOf());
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it('a lookup that times out counts as one, and the watch goes on', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    t.orders.getOrders.mockImplementationOnce(() => never());
    await t.gw.place(REST);
    await flush();
    expect(t.pending(WATCH_MS)).toHaveLength(1); // the lookup's deadline, which is WATCH_MS long too
    await t.fire(READ_DEADLINE_MS);
    expect(t.pending(WATCH_MS)).toHaveLength(1); // now the watch
    t.orders.getOrders.mockResolvedValueOnce(ordersRead([order({ fillCount: 100, remainingCount: 200 })]));
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'throws', create: (): Promise<MarginCreateOutcome> => boom() },
    { name: 'rejects', create: (): Promise<MarginCreateOutcome> => Promise.reject(new Error('boom')) },
  ])('a create that $name counts as unknown: the alarm noted, looked up at once', async ({ create }) => {
    const t = setup();
    t.orders.create.mockImplementationOnce(create);
    expect(await t.gw.place(TAKE)).toEqual({ kind: 'unknown', orderKey: KEY });
    await flush();
    expect(t.alarm.note).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrders).toHaveBeenCalledWith(LOOKUP_QUERY);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });
});

describe('one intent at a time', () => {
  it("a second place waits for the first's create to answer, and its fresh reads come after", async () => {
    const t = setup();
    const held = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(held.promise);
    // The first rests with nothing filled: no stop is being set, so nothing is settling when the second's checks run.
    const first = t.start(REST);
    const second = t.start(TAKE);
    await flush();
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    expect(first.result()).toBeUndefined();
    expect(second.result()).toBeUndefined();
    held.resolve(placed(0, 300));
    await flush();
    expect(first.result()).toEqual({ kind: 'placed', orderKey: KEY, orderId: ORDER_ID, filled: 0, resting: 300 });
    expect(t.reads.market).toHaveBeenCalledTimes(2);
    expect(t.orders.create).toHaveBeenCalledTimes(2);
    expect(t.orders.create.mock.calls[1]![0].clientOrderId).toBe(`${KEY}-2`);
    expect(second.result()).toMatchObject({ kind: 'placed', orderKey: `${KEY}-2` });
  });

  it('a refused entry, or one whose run threw, does not hold the next', async () => {
    const t = setup();
    t.tradingLocked.mockReturnValueOnce(true);
    expect(await t.gw.place(TAKE)).toEqual(refused('locked'));
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });
});

describe('nothing throws, and place never rejects', () => {
  it('a run that throws (a key that cannot be made) is refused, and the next entry goes', async () => {
    let n = 0;
    const t = setup({
      newOrderKey: () => {
        if (++n === 1) boom();
        return KEY;
      },
    });
    expect(await t.gw.place(TAKE)).toEqual(refused('failed'));
    expect(t.orders.create).not.toHaveBeenCalled();
    expect(t.logs).toEqual(['perps gateway: an entry failed; refused']);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it('a positions read holding something that is not a position: the run throws, so it is refused failed, not thrown', async () => {
    const t = setup();
    t.pos.before.mockResolvedValue([null as unknown as PerpPosition]);
    expect(await t.gw.place(TAKE)).toEqual(refused('failed'));
    expectNothingSent(t);
  });

  it('a log that throws, an alarm note that throws, a close or an alert that throws: nothing escapes', async () => {
    const t = setup({ log: boom });
    t.alarm.note.mockImplementation(boom);
    t.closeAtOnce.mockImplementation(boom);
    t.alert.mockImplementation(boom);
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'not-placed' });
    t.pos.after.mockResolvedValue([position({ subaccount: 8 })]);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    await t.drain();
    // The alert threw, and the close was still asked for.
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
  });

  it('feed messages that are not ones are ignored', async () => {
    const t = setup();
    await restingEntry(t);
    expect(() => {
      t.gw.onFill(null as unknown as MarginFill);
      t.gw.onFill(undefined as unknown as MarginFill);
      t.gw.onOrderUpdate(null as unknown as MarginOrderUpdate);
      t.gw.onOrderUpdate('x' as unknown as MarginOrderUpdate);
      t.gw.onFeedState(notPlain('yes'));
    }).not.toThrow();
  });
});

describe('the stop at the first fill (decision 33)', () => {
  it('a feed fill by order ID sets it once; the later fill re-checks it (one read) and, active as sent, sets nothing again', async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf());
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledWith({ ticker: TICKER, kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null }, ACCOUNT);
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b' }));
    await flush();
    // A feed fill never adds to the count, so the update's 200 is a later fill to the reads: one more re-check, which sets nothing; the
    // watch's read of the same 200 is no later fill.
    t.gw.onOrderUpdate(updateOf({ fillCount: 200, remainingCount: 100 }));
    await flush(); // its re-check's read answers before the watch's timers are fired (its deadline is as long as the watch's period)
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 200, remainingCount: 100 }) });
    await t.fire(WATCH_MS);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(2);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledWith(TICKER, ACCOUNT, 'bracket');
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.logs.filter((l) => l === 'perps gateway: an entry filled; setting its stop')).toHaveLength(1);
  });

  // The feed's fill can come before the create's answer (a take's especially): the market's stop is adopted before the send, so the
  // fill's stop is the new entry's.
  it('a feed fill by client order ID before the create answers (the first entry in its market): its stop goes on at once, and no close', async () => {
    const t = setup();
    const held = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(held.promise);
    const run = t.start(REST);
    await flush();
    t.gw.onFill(fillOf({ orderId: ORDER_ID, clientOrderId: KEY }));
    await flush();
    held.resolve(placed(0, 300));
    await flush();
    expect(run.result()).toMatchObject({ kind: 'placed', orderId: ORDER_ID });
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledWith({ ticker: TICKER, kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null }, ACCOUNT);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it("a feed fill before the create answers (an older entry's stop known): the market keeps the new entry's stop, not the older one's (86a)", async () => {
    const t = setup();
    await restingEntry(t); // A: stop-loss $5.90, nothing filled
    const held = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(held.promise);
    const sb: PerpEntryIntent['stop'] = { kind: 'bracket', stopLossPrice: 5_950_000, takeProfitPrice: null };
    const run = t.start({ ...TAKE, stop: sb });
    await flush();
    t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: `${KEY}-2`, count: 300, isTaker: true }));
    await flush();
    held.resolve(placed(300, 0, OTHER_ORDER_ID));
    await flush();
    expect(run.result()).toMatchObject({ kind: 'placed' });
    expect(t.orders.setCrossExitTrigger.mock.calls.at(-1)?.[0]).toStrictEqual({
      ticker: TICKER,
      kind: 'bracket',
      stopLossPrice: 5_950_000,
      takeProfitPrice: null,
    });
  });

  it('unknown, then the feed names it by its client order ID: the stop goes on, and it is read by that order ID from then on', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    expect(t.orders.getOrders).toHaveBeenCalledTimes(1);
    t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrder).toHaveBeenCalledWith(OTHER_ORDER_ID);
  });

  it('unknown, then an order update names it by its client order ID with nothing filled: tracked, no stop', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY }));
    await t.fire(WATCH_MS);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.orders.getOrders).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrder).toHaveBeenCalledWith(OTHER_ORDER_ID);
  });

  it('a feed order update with a fill sets it; one with nothing filled does not; one with nothing resting ends the watch', async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onOrderUpdate(updateOf({ fillCount: 0, remainingCount: 300 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 200 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 0 }));
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).not.toHaveBeenCalled();
  });

  it('a cancel the feed reports (nothing filled, nothing resting) ends the entry with no stop', async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onOrderUpdate(updateOf({ fillCount: 0, remainingCount: 0 }));
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).not.toHaveBeenCalled();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
  });

  it.each([0, -100, 1.5, Number.NaN])('a feed fill of count %s sets nothing', async (count) => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ count }));
    await flush();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
  });

  it("a fill or an update of an order that is not the gateway's sets nothing", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: undefined }));
    t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: 'SOMEONE-ELSE' }));
    t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: undefined, fillCount: 100, remainingCount: 0 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.pending(WATCH_MS)).toHaveLength(1);
  });

  it('goes on whatever the press, the lock or the alarm say: it only protects', async () => {
    const t = setup();
    await restingEntry(t);
    t.isStopping.mockReturnValue(true);
    t.tradingLocked.mockReturnValue(true);
    t.alarm.on.mockReturnValue(true);
    t.feedLive.mockReturnValue(false);
    t.gw.onFill(fillOf());
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'a bracket with its take-profit',
      stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: 6_200_000 },
      request: { ticker: TICKER, kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: 6_200_000 },
    },
    {
      name: 'a bracket with no take-profit',
      stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null },
      request: { ticker: TICKER, kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null },
    },
  ] as { name: string; stop: PerpEntryIntent['stop']; request: ExitTriggerRequest }[])(
    "$name: the set is the intent's stop in the app's subaccount, and its confirm reads ask there for its kind",
    async ({ stop, request }) => {
      const t = setup();
      t.orders.setCrossExitTrigger.mockResolvedValueOnce({ kind: 'set', trigger: trigger(request.kind, 'pending_on_entry') });
      expect(await t.gw.place({ ...TAKE, stop })).toMatchObject({ kind: 'placed' });
      await flush();
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
      expect(t.orders.setCrossExitTrigger.mock.calls[0]![0]).toStrictEqual(request);
      expect(t.orders.setCrossExitTrigger.mock.calls[0]![1]).toStrictEqual(ACCOUNT);
      expect(t.orders.getCrossExitTriggers).toHaveBeenCalledWith(TICKER, ACCOUNT, request.kind);
      expect(t.closeAtOnce).not.toHaveBeenCalled();
    },
  );
});

describe("the stop's confirmation", () => {
  it("the set's answer active: no trigger read; then the subaccount read, and done", async () => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.logs).toEqual([
      'perps gateway: a take was placed',
      'perps gateway: an entry filled; setting its stop',
      'perps gateway: the stop is active',
      "perps gateway: the position is in the app's subaccount",
    ]);
  });

  it('set but not active, and never read active: CONFIRM_TRIES reads CONFIRM_GAP_MS apart, then a close at once (stop-unconfirmed)', async () => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'set', trigger: trigger('bracket', 'pending_on_entry') });
    t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([trigger('bracket', 'pending_on_entry')]));
    await t.gw.place(TAKE);
    await flush();
    for (let i = 1; i < CONFIRM_TRIES; i++) {
      expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(i);
      expect(t.pending(CONFIRM_GAP_MS)).toHaveLength(1);
      expect(t.closeAtOnce).not.toHaveBeenCalled();
      await t.fire(CONFIRM_GAP_MS);
    }
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(CONFIRM_TRIES);
    expect(t.orders.getCrossExitTriggers).toHaveBeenLastCalledWith(TICKER, ACCOUNT, 'bracket');
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-unconfirmed');
    expect(t.pending(CONFIRM_GAP_MS)).toHaveLength(0);
    // A failed stop asks its close only: no positions read after it, no alert (decision 50's 120a).
    expect(t.pos.after).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.logs).toContain('perps gateway: the position is closed at once (stop-unconfirmed)');
  });

  it('set but not active, read active on the last try: confirmed, then the subaccount read', async () => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'set', trigger: trigger('bracket', 'pending_on_entry') });
    const notYet = triggersRead([trigger('bracket', 'pending_on_entry')]);
    for (let i = 1; i < CONFIRM_TRIES; i++) t.orders.getCrossExitTriggers.mockResolvedValueOnce(notYet);
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(CONFIRM_TRIES);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
  });

  const UNCONFIRMING: { name: string; read: () => Promise<ExitTriggersRead> }[] = [
    { name: 'an active one of the other kind', read: async () => triggersRead([trigger('trailing', 'active')]) },
    { name: 'an active one in a read that skipped one', read: async () => triggersRead([trigger('bracket', 'active')], 1) },
    { name: "another market's active one", read: async () => triggersRead([trigger('bracket', 'active', 'KXETHPERP')]) },
    { name: 'an active bracket with another stop-loss', read: async () => triggersRead([trigger('bracket', 'active', TICKER, { stopLossPrice: 5_800_000 })]) },
    { name: 'an active bracket with a take-profit the stop has not', read: async () => triggersRead([trigger('bracket', 'active', TICKER, { stopLossPrice: 5_900_000, takeProfitPrice: 6_200_000 })]) },
    { name: 'an active bracket with no stop-loss', read: async () => triggersRead([trigger('bracket', 'active', TICKER, {})]) },
    { name: 'the stop as sent, but filled', read: async () => triggersRead([trigger('bracket', 'filled')]) },
    { name: 'a failed read', read: async () => ({ kind: 'failed', code: 'unreadable' }) },
    { name: 'a rejected read', read: () => Promise.reject(new Error('boom')) },
    { name: 'a read that throws', read: boom },
    { name: 'a read that times out', read: () => never() },
  ];

  it.each(UNCONFIRMING)('$name confirms nothing: after CONFIRM_TRIES, a close at once (stop-unconfirmed)', async ({ read }) => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'set', trigger: trigger('bracket', 'pending_on_entry') });
    t.orders.getCrossExitTriggers.mockImplementation(read);
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(CONFIRM_TRIES);
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-unconfirmed');
    expect(t.pos.after).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'refused', set: { kind: 'refused', status: 400, code: 'stop_loss_past_liquidation' }, why: 'stop-refused' },
    { name: 'never confirmed', set: { kind: 'set', trigger: trigger('bracket', 'pending_on_entry') }, why: 'stop-unconfirmed' },
  ] as { name: string; set: ExitTriggerSetOutcome; why: CloseWhy }[])(
    'a stop $name asks its close ($why) only: no positions read after it and no alert, even with the position outside the subaccount',
    async ({ set, why }) => {
      const t = setup();
      t.orders.setCrossExitTrigger.mockResolvedValue(set);
      t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([]));
      t.pos.after.mockResolvedValue([position({ subaccount: 8 })]);
      await t.gw.place(TAKE);
      await t.drain();
      expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
      expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, why);
      expect(t.pos.after).not.toHaveBeenCalled();
      expect(t.alert).not.toHaveBeenCalled();
    },
  );

  it('refused by Kalshi: a close at once (stop-refused), the alarm noted once, no trigger read', async () => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'refused', status: 400, code: 'stop_loss_past_liquidation' });
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-refused');
    expect(t.alarm.note).toHaveBeenCalledTimes(1);
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    expect(t.pos.after).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.logs).toContain('perps gateway: Kalshi refused the stop');
  });

  it('refused by the order client itself (status 0): a close at once (stop-refused), the alarm not noted, never sent again', async () => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'refused', status: 0, code: 'no-trading-key' });
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-refused');
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.logs).not.toContain('perps gateway: Kalshi refused the stop; it is sent again');
  });

  describe("Kalshi's refusal is sent again (decision 51's 134a: check 5f-2 saw a stop sent at the fill refused and taken 0.1 s later)", () => {
    const REFUSED: ExitTriggerSetOutcome = { kind: 'refused', status: 400, code: 'other' };
    const AGAIN = 'perps gateway: Kalshi refused the stop; it is sent again';

    it('5 tries in all, 250 ms apart (134a)', () => {
      expect(STOP_SET_TRIES).toBe(5);
      expect(STOP_SET_GAP_MS).toBe(250);
    });

    it(`the same stop goes again ${STOP_SET_GAP_MS} ms later, not sooner; taken then: no close, the alarm not told, the stop active`, async () => {
      const t = setup();
      t.orders.setCrossExitTrigger.mockResolvedValueOnce(REFUSED);
      await t.gw.place(TAKE);
      await flush();
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
      expect(t.logs).toContain(AGAIN);
      expect(t.pending(STOP_SET_GAP_MS)).toHaveLength(1);
      await t.fire(STOP_SET_GAP_MS);
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
      // The same request, in the same subaccount.
      expect(t.orders.setCrossExitTrigger.mock.calls[1]).toEqual(t.orders.setCrossExitTrigger.mock.calls[0]);
      await t.drain();
      expect(t.closeAtOnce).not.toHaveBeenCalled();
      expect(t.alarm.note).not.toHaveBeenCalled();
      expect(t.logs).toContain('perps gateway: the stop is active');
      expect(t.logs).not.toContain('perps gateway: Kalshi refused the stop');
    });

    it(`refused on all ${STOP_SET_TRIES} tries: then the close at once (stop-refused), the alarm told once`, async () => {
      const t = setup();
      t.orders.setCrossExitTrigger.mockResolvedValue(REFUSED);
      await t.gw.place(TAKE);
      await flush();
      for (let i = 1; i < STOP_SET_TRIES; i++) {
        expect(t.closeAtOnce).not.toHaveBeenCalled();
        expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(i);
        await t.fire(STOP_SET_GAP_MS);
      }
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(STOP_SET_TRIES);
      expect(t.pending(STOP_SET_GAP_MS)).toHaveLength(0);
      expect(t.closeAtOnce.mock.calls).toEqual([[TICKER, 'stop-refused']]);
      expect(t.alarm.note).toHaveBeenCalledTimes(1);
      expect(t.logs.filter((l) => l === AGAIN)).toHaveLength(STOP_SET_TRIES - 1);
      expect(t.logs).toContain('perps gateway: Kalshi refused the stop');
    });

    it.each(['stop_loss_already_breached', 'take_profit_already_breached', 'stop_loss_past_liquidation'] as const)(
      '%s, which a resend cannot clear: never sent again, the close at once on the first, the alarm told once (138a)',
      async (code) => {
        const t = setup();
        t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'refused', status: 400, code });
        await t.gw.place(TAKE);
        await flush();
        expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
        expect(t.pending(STOP_SET_GAP_MS)).toHaveLength(0);
        expect(t.closeAtOnce.mock.calls).toEqual([[TICKER, 'stop-refused']]);
        expect(t.alarm.note).toHaveBeenCalledTimes(1);
        expect(t.logs).not.toContain(AGAIN);
      },
    );

    it('an unknown outcome is not sent again: the reads decide', async () => {
      const t = setup();
      t.orders.setCrossExitTrigger.mockResolvedValueOnce({ kind: 'unknown' });
      await t.gw.place(TAKE);
      await t.drain();
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
      expect(t.logs).not.toContain(AGAIN);
    });

    it('a stop of the gateway during the gap: nothing more is sent, and no close', async () => {
      const t = setup();
      t.orders.setCrossExitTrigger.mockResolvedValue(REFUSED);
      await t.gw.place(TAKE);
      await flush();
      t.gw.stop();
      await t.fire(STOP_SET_GAP_MS);
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
      expect(t.closeAtOnce).not.toHaveBeenCalled();
    });
  });

  it.each([
    { name: 'unknown', set: (): Promise<ExitTriggerSetOutcome> => Promise.resolve({ kind: 'unknown' }) },
    { name: 'rejected', set: (): Promise<ExitTriggerSetOutcome> => Promise.reject(new Error('boom')) },
    { name: 'thrown', set: (): Promise<ExitTriggerSetOutcome> => boom() },
  ])('a set $name: the alarm noted once, then the reads decide (active: no close)', async ({ set }) => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockImplementation(set);
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.alarm.note).toHaveBeenCalledTimes(1);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
  });

  it('a set of unknown outcome that the reads never show active: a close at once (stop-unconfirmed)', async () => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'unknown' });
    t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([]));
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.alarm.note).toHaveBeenCalledTimes(1);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(CONFIRM_TRIES);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-unconfirmed');
  });

  it.each([
    { name: 'no answer at all', answer: undefined },
    { name: 'a set with no trigger', answer: { kind: 'set' } },
  ])('a throw inside the stop\'s set path ($name): a close at once (stop-unconfirmed)', async ({ answer }) => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue(answer as unknown as ExitTriggerSetOutcome);
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-unconfirmed');
    expect(t.logs).toContain('perps gateway: setting the stop failed');
  });
});

describe("the app's subaccount after an active stop (decision 50's 120a)", () => {
  const IN = "perps gateway: the position is in the app's subaccount";
  const OUTSIDE = "perps gateway: the position is not in the app's subaccount";
  const UNCONFIRMED = "perps gateway: the position could not be confirmed in the app's subaccount";

  it("a read showing the market's position open in the app's subaccount confirms it: no close, no alert", async () => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.logs).toContain(IN);
  });

  it("a position in another subaccount beside the app's own decides nothing: the app's confirms it", async () => {
    const t = setup();
    t.pos.after.mockResolvedValue([position({ subaccount: 8, position: 100 }), position()]);
    await t.gw.place(TAKE);
    await flush();
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it('found on the second read (the reads lag the fill): done, no close', async () => {
    const t = setup();
    t.pos.after.mockResolvedValueOnce([]).mockResolvedValueOnce([position()]);
    await t.gw.place(TAKE);
    await flush();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.pending(CONFIRM_GAP_MS)).toHaveLength(1);
    await t.fire(CONFIRM_GAP_MS);
    expect(t.pos.after).toHaveBeenCalledTimes(2);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.logs).toContain(IN);
  });

  it.each([
    { name: 'no position at all', after: [] as PerpPosition[] },
    { name: "only another market's", after: [position({ ticker: 'KXETHPERP' })] },
    { name: 'a position of 0', after: [position({ position: 0 })] },
    { name: 'the position only in another subaccount', after: [position({ subaccount: 8 })] },
  ])('$name in every read: CONFIRM_TRIES reads CONFIRM_GAP_MS apart, then the alert and a close at once (outside-subaccount)', async ({ after }) => {
    const t = setup();
    t.pos.after.mockResolvedValue(after);
    await t.gw.place(TAKE);
    await flush();
    for (let i = 1; i < CONFIRM_TRIES; i++) {
      expect(t.pos.after).toHaveBeenCalledTimes(i);
      expect(t.closeAtOnce).not.toHaveBeenCalled();
      expect(t.alert).not.toHaveBeenCalled();
      await t.fire(CONFIRM_GAP_MS);
    }
    expect(t.pos.after).toHaveBeenCalledTimes(CONFIRM_TRIES);
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
    expect(t.logs).toContain(UNCONFIRMED);
    expect(t.logs).toContain(OUTSIDE);
  });

  it.each([
    { name: 'rejects', after: (): Promise<PerpPosition[]> => Promise.reject(new Error('boom')) },
    { name: 'throws', after: (): Promise<PerpPosition[]> => boom() },
    { name: 'times out', after: (): Promise<PerpPosition[]> => never() },
    { name: 'is not a list', after: (): Promise<PerpPosition[]> => Promise.resolve({} as unknown as PerpPosition[]) },
  ])('a positions read that $name every time: the alert and a close at once (outside-subaccount)', async ({ after }) => {
    const t = setup();
    t.pos.after.mockImplementation(after);
    await t.gw.place(TAKE);
    await t.drain();
    expect(t.pos.after).toHaveBeenCalledTimes(CONFIRM_TRIES);
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
    expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
  });

  // A take's fill often reaches its create's answer before the feed: its stop is set with no word from the feed, and confirmed by reads
  // that may lag. The feed's fill that comes meanwhile counts before the next read, once.
  /** The take's fill as the feed reports it after the create's answer, naming where it landed. */
  const takeFill = (subaccount: number): MarginFill =>
    fillOf({ count: 300, isTaker: true, price: 6_042_000, postPosition: 300, subaccount, subaccountType: 'cross' });
  /** A take filled by its create's answer, its stop set and active, and the first confirm read lagging: the second waits on its gap. */
  async function takeOnFirstConfirmRead(t: T): Promise<void> {
    t.pos.after.mockResolvedValue([]); // the reads lag: they never show the position
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', filled: 300, resting: 0 });
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.logs).toContain('perps gateway: the stop is active');
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.pending(CONFIRM_GAP_MS)).toHaveLength(1);
  }

  it("the feed's fill naming the app's subaccount between the confirm reads: confirmed at once, no close, no alert, no more reads", async () => {
    const t = setup();
    await takeOnFirstConfirmRead(t);
    t.gw.onFill(takeFill(SUB));
    await t.fire(CONFIRM_GAP_MS);
    await t.drain();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.logs).toContain(IN);
    expect(t.logs).not.toContain(UNCONFIRMED);
    expect(t.logs).not.toContain(OUTSIDE);
    // The feed's fill is a later fill of a protected entry: one re-check of the stop, and no second set.
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it("the feed's fill naming another subaccount between the confirm reads: at the next read's turn, the alert and a close at once (outside-subaccount), not after the reads", async () => {
    const t = setup();
    await takeOnFirstConfirmRead(t);
    t.gw.onFill(takeFill(8));
    expect(t.alert).not.toHaveBeenCalled();
    await t.fire(CONFIRM_GAP_MS);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
    expect(t.logs).toContain(OUTSIDE);
    expect(t.logs).not.toContain(UNCONFIRMED);
    expect(t.logs).not.toContain(IN);
  });

  it("... and nothing after it: the run the fill queued is dropped, so no second set of the stop, no more reads, no second alert or close", async () => {
    // The feed's fill is a later fill of a protected entry: it queues the stop's run again ('set'). The confirm's verdict covers the
    // market, so that run is dropped; else it would set the stop again, read CONFIRM_TRIES more times, and alert and close again.
    const t = setup();
    await takeOnFirstConfirmRead(t);
    t.gw.onFill(takeFill(8));
    await t.fire(CONFIRM_GAP_MS);
    await t.drain();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
    expect(t.logs.filter((l) => l === 'perps gateway: the stop is active')).toHaveLength(1);
  });

  it("a set that starts on the feed's outside word drops the run the same fill queued: one alert, one close, no stop set, nothing read", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ subaccount: SUB })); // the first fill, in the app's subaccount: the stop set, confirmed by the feed's word
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    // A later fill outside: its re-check of the stop starts (the read held), and it queues the stop's run again ('set').
    const read = deferred<ExitTriggersRead>();
    t.orders.getCrossExitTriggers.mockReturnValueOnce(read.promise);
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', subaccount: 8, postPosition: 200 }));
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.alert).not.toHaveBeenCalled();
    // The stop is gone (it fired, say): the re-check's set starts on the outside word, closes, and the queued run is dropped.
    read.resolve(triggersRead([]));
    await t.drain();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pos.after).not.toHaveBeenCalled();
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
    expect(t.logs).toContain(OUTSIDE);
  });

  it("the feed's word is used up by the confirm that took it: a later set in the market reads the positions again", async () => {
    const t = setup();
    await takeOnFirstConfirmRead(t);
    t.gw.onFill(takeFill(SUB));
    await t.fire(CONFIRM_GAP_MS);
    await t.drain();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    // A second take in the market, filled by its create's answer with no word from the feed: its entry read, then its confirm read.
    t.pos.after.mockResolvedValue([position({ position: 300 })]);
    t.orders.create.mockResolvedValueOnce(placed(300, 0, OTHER_ORDER_ID));
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', filled: 300 });
    await t.drain();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.pos.after).toHaveBeenCalledTimes(3);
    expect(t.logs.filter((l) => l === IN)).toHaveLength(2);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });
});

describe('the margin feed dropping (decision 44)', () => {
  const CANCELLED = 'perps gateway: a resting entry was cancelled (the margin feed dropped); reading it';
  const NOT_CANCELLED = 'perps gateway: a resting entry could not be cancelled (the margin feed dropped); its watch goes on';
  const GONE: MarginOrderRead = { kind: 'ok', order: order({ fillCount: 0, remainingCount: 0 }) };

  it("an entry's cancel names the subaccount its create named, even after the app's subaccount changed", async () => {
    const t = setup();
    await restingEntry(t);
    t.subaccount.mockReturnValue(9);
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
  });

  it('cancels a resting entry at cancel priority, then reads it: a read showing nothing resting ends it (no more watch, no second cancel)', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockResolvedValue(GONE);
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
    expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(t.logs).toContain(CANCELLED);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    t.gw.onFeedState(false);
    await t.fire(WATCH_MS);
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'cancelled', answer: { kind: 'canceled', reducedBy: 300 }, line: CANCELLED },
    { name: 'not found', answer: { kind: 'not-found' }, line: CANCELLED },
    { name: 'refused by Kalshi', answer: { kind: 'refused', status: 400, code: 'other' }, line: NOT_CANCELLED },
    { name: 'of unknown outcome', answer: { kind: 'unknown' }, line: NOT_CANCELLED },
  ] as { name: string; answer: MarginCancelOutcome; line: string }[])(
    'a cancel answered $name ends nothing by itself: it is read, stays watched while the read shows it resting, and ends when a read shows nothing resting',
    async ({ answer, line }) => {
      const t = setup();
      await restingEntry(t);
      t.orders.cancel.mockResolvedValue(answer);
      t.gw.onFeedState(false);
      await flush();
      expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
      expect(t.logs).toContain(line);
      expect(t.pending(WATCH_MS)).toHaveLength(1);
      // The next drop cancels again, and this time the read shows nothing resting.
      t.orders.getOrder.mockResolvedValue(GONE);
      t.gw.onFeedState(false);
      await flush();
      expect(t.orders.cancel).toHaveBeenCalledTimes(2);
      expect(t.orders.getOrder).toHaveBeenCalledTimes(2);
      expect(t.pending(WATCH_MS)).toHaveLength(0);
      t.gw.onFeedState(false);
      await flush();
      expect(t.orders.cancel).toHaveBeenCalledTimes(2);
      expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: 'rejects', cancel: (): Promise<MarginCancelOutcome> => Promise.reject(new Error('boom')) },
    { name: 'throws', cancel: (): Promise<MarginCancelOutcome> => boom() },
  ])('a cancel that $name leaves the entry watched, unread, and the next drop cancels again', async ({ cancel }) => {
    const t = setup();
    await restingEntry(t);
    t.orders.cancel.mockImplementationOnce(cancel);
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.getOrder).not.toHaveBeenCalled();
    expect(t.logs).toContain(NOT_CANCELLED);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'answers not-found', read: (): Promise<MarginOrderRead> => Promise.resolve({ kind: 'not-found' }) },
    { name: 'fails', read: (): Promise<MarginOrderRead> => Promise.resolve({ kind: 'failed', code: 'unreadable' }) },
    { name: 'rejects', read: (): Promise<MarginOrderRead> => Promise.reject(new Error('boom')) },
    { name: 'times out', read: (): Promise<MarginOrderRead> => never() },
  ])('the read after a cancel that $name settles nothing: the entry stays watched, and the next drop cancels again', async ({ name, read }) => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockImplementationOnce(read);
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
    if (name === 'times out') {
      // The read's deadline and the watch are both pending (both 5 s): the deadline ends the read, and the watch reads on.
      expect(t.pending(READ_DEADLINE_MS)).toHaveLength(2);
      await t.fire(READ_DEADLINE_MS);
    }
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
  });

  it('the read after the cancel shows a part filled and the rest still resting (reads lag): the stop goes on, and the entry stays watched', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order({ fillCount: 100, remainingCount: 200 }) });
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
  });

  it('stop() while a cancel is in flight: no read after it', async () => {
    const t = setup();
    await restingEntry(t);
    const held = deferred<MarginCancelOutcome>();
    t.orders.cancel.mockReturnValueOnce(held.promise);
    t.gw.onFeedState(false);
    await flush();
    t.gw.stop();
    held.resolve({ kind: 'canceled', reducedBy: 300 });
    await flush();
    expect(t.orders.getOrder).not.toHaveBeenCalled();
  });

  it('cancels only resting entries: not a filled take, an ended entry or one not yet found', async () => {
    const t = setup();
    // A take that filled whole (its stop set before the next entry: no entry goes while one is being set).
    t.orders.create.mockResolvedValueOnce(placed(300, 0, 'ORDER-take'));
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    await flush();
    // A resting entry whose order update says nothing rests.
    t.orders.create.mockResolvedValueOnce(placed(0, 300, 'ORDER-ended'));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed' });
    t.gw.onOrderUpdate(updateOf({ orderId: 'ORDER-ended', clientOrderId: `${KEY}-2`, fillCount: 0, remainingCount: 0 }));
    // A resting entry that is.
    t.orders.create.mockResolvedValueOnce(placed(0, 300, 'ORDER-resting'));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed' });
    // A resting entry of unknown outcome, not yet found (the last: no entry goes while one is looked up).
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'unknown' });
    await flush();
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith('ORDER-resting', { priority: 'cancel', subaccount: SUB });
  });

  it('the feed going live does nothing', async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFeedState(true);
    await flush();
    expect(t.orders.cancel).not.toHaveBeenCalled();
    expect(t.pending(WATCH_MS)).toHaveLength(1);
  });

  // Decision 44 (81a): "a missed fill would be a position with no stop"; the order client's header: a not-found "proves nothing alone
  // either: read the order before counting it gone". With the feed down, the read after the cancel is what learns the fill.
  it('a cancel answered not-found (the order filled whole while the feed was dropping) is read before it is counted gone, and its fill gets the stop', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.cancel.mockResolvedValue({ kind: 'not-found' });
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 300, remainingCount: 0 }) });
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
  });

  it('a cancel that took off less than rested (a part filled unseen while the feed was dropping): the read after it learns that fill, and it gets the stop', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.cancel.mockResolvedValue({ kind: 'canceled', reducedBy: 200 });
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 100, remainingCount: 0 }) });
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
  });

  it("the feed dropping while a resting entry's create is in flight: the entry is cancelled at once when it is placed, then read", async () => {
    const t = setup();
    const held = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(held.promise);
    const run = t.start(REST);
    await flush();
    t.feedLive.mockReturnValue(false);
    t.gw.onFeedState(false);
    expect(t.orders.cancel).not.toHaveBeenCalled(); // no order ID yet
    held.resolve(placed(0, 300));
    await flush();
    expect(run.result()).toMatchObject({ kind: 'placed' });
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
    expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
  });

  it('an entry placed while the feed is live, or a take filled whole while it is down, is not cancelled', async () => {
    const t = setup();
    await restingEntry(t);
    t.feedLive.mockReturnValue(false);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', resting: 0 });
    await flush();
    expect(t.orders.cancel).not.toHaveBeenCalled();
  });

  it('an entry of unknown outcome found resting while the feed is down is cancelled at once', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    expect(t.orders.getOrders).toHaveBeenCalledTimes(1);
    t.feedLive.mockReturnValue(false);
    t.orders.getOrders.mockResolvedValue(ordersRead([order()]));
    await t.fire(WATCH_MS);
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
  });

  it('an entry of unknown outcome found resting while the feed is live is not cancelled', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    t.orders.getOrders.mockResolvedValue(ordersRead([order()]));
    await t.gw.place(REST);
    await flush();
    expect(t.logs).toContain('perps gateway: an entry of unknown outcome was found');
    expect(t.orders.cancel).not.toHaveBeenCalled();
    expect(t.pending(WATCH_MS)).toHaveLength(1);
  });
});

describe('stop()', () => {
  it('clears the watches; one that fires anyway reads nothing; then no entry, fill, update or drop does anything', async () => {
    const t = setup();
    await restingEntry(t);
    const [w] = t.pending(WATCH_MS);
    t.gw.stop();
    expect(t.clearTimer).toHaveBeenCalledWith(w);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    w!.fn();
    await flush();
    expect(t.orders.getOrder).not.toHaveBeenCalled();
    expect(t.timers.filter((x) => !x.done)).toHaveLength(0);
    t.gw.onFill(fillOf());
    t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 200 }));
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.orders.cancel).not.toHaveBeenCalled();
    expect(await t.gw.place(TAKE)).toEqual(refused('stopped'));
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
  });

  // The header: stop() "Ends it: no entry, read, set or timer after this", a gap's sleep included.
  it("during the stop's confirm reads (in a gap): no read after it, and no close", async () => {
    const t = setup();
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'set', trigger: trigger('bracket', 'pending_on_entry') });
    t.orders.getCrossExitTriggers.mockResolvedValue(triggersRead([]));
    await t.gw.place(TAKE);
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    t.gw.stop();
    await t.drain();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it('during the subaccount reads (in a gap): no read after it, and no close', async () => {
    const t = setup();
    t.pos.after.mockResolvedValue([]);
    await t.gw.place(TAKE);
    await flush();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    t.gw.stop();
    await t.drain();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it("while the stop's set is in flight: its refusal asks for no close", async () => {
    const t = setup();
    const held = deferred<ExitTriggerSetOutcome>();
    t.orders.setCrossExitTrigger.mockReturnValueOnce(held.promise);
    await t.gw.place(TAKE);
    await flush();
    t.gw.stop();
    held.resolve({ kind: 'refused', status: 400, code: 'stop_loss_past_liquidation' });
    await flush();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it('during the reads: the entry is refused stopped, nothing sent', async () => {
    const t = setup();
    const held = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(held.promise);
    const run = t.start(TAKE);
    await flush();
    t.gw.stop();
    held.resolve(MARKET);
    await flush();
    expect(run.result()).toEqual(refused('stopped'));
    expectNothingSent(t);
  });

  it('a take placed after a stop during its create: no stop set (the gateway is ended)', async () => {
    const t = setup();
    const held = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(held.promise);
    const run = t.start(TAKE);
    await flush();
    t.gw.stop();
    held.resolve(placed(300, 0));
    await flush();
    expect(run.result()).toMatchObject({ kind: 'placed' });
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.timers.filter((x) => !x.done)).toHaveLength(0);
  });

  // The header: stop() "Ends it: no entry, read, set or timer after this."
  it('a create of unknown outcome that answers after stop() is not looked up (no read after it)', async () => {
    const t = setup();
    const held = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(held.promise);
    const run = t.start(REST);
    await flush();
    t.gw.stop();
    held.resolve({ kind: 'unknown' });
    await flush();
    expect(run.result()).toMatchObject({ kind: 'unknown' });
    expect(t.orders.getOrders).not.toHaveBeenCalled();
    expect(t.timers.filter((x) => !x.done)).toHaveLength(0);
  });
});

describe('lines: fixed phrases with counts only', () => {
  const FIXED = new Set([
    'perps gateway: a take was placed',
    'perps gateway: an entry was placed',
    'perps gateway: an entry filled; setting its stop',
    'perps gateway: the stop is active',
    'perps gateway: the stop could not be confirmed active',
    'perps gateway: Kalshi refused the stop',
    'perps gateway: Kalshi refused the stop; it is sent again',
    "perps gateway: an entry ended with nothing filled; the market's stop is the one before it",
    'perps gateway: an entry ended with nothing filled; the app holds no stop for the market, as before it',
    'perps gateway: the app holds no stop for the market; none is set',
    "perps gateway: an entry that had ended filled; the market's stop is its own again",
    "perps gateway: the position is in the app's subaccount",
    "perps gateway: the position is not in the app's subaccount",
    "perps gateway: the position could not be confirmed in the app's subaccount",
    'perps gateway: an entry has an unknown outcome; looking it up',
    'perps gateway: an entry of unknown outcome was found',
    'perps gateway: a resting entry was cancelled (the margin feed dropped); reading it',
    'perps gateway: a resting entry could not be cancelled (the margin feed dropped); its watch goes on',
    'perps gateway: setting the stop failed',
    'perps gateway: an entry failed; refused',
    'perps gateway: a fill came with no stop known for its market',
    "perps gateway: the market's stop isn't active after a later fill; setting it again",
    'perps gateway: a resting entry was cancelled (its position closed); reading it',
    'perps gateway: a resting entry could not be cancelled (its position closed); its watch goes on',
    "perps gateway: a system fill left the position open; setting the market's stop again",
    'perps gateway: an entry Kalshi no longer finds is no longer counted',
  ]);
  const WORDED = [
    /^perps gateway: an entry was refused \([a-z-]+\)$/,
    /^perps gateway: an entry was not placed \([a-z_-]+\)$/,
    /^perps gateway: the position is closed at once \((stop-refused|stop-unconfirmed|outside-subaccount)\)$/,
    /^perps gateway: a fill of the app's is on ((cross|isolated|auto_rebalance|managed_isolated|swaps) margin|an unnamed kind of margin), in (the primary account|a numbered subaccount|a market's isolated subaccount|an unknown subaccount|no subaccount named)$/,
  ];

  it("every line of an entry's life is a fixed phrase, or one naming only a word: never an ID, a price or a count", async () => {
    const t = setup();
    t.tradingLocked.mockReturnValueOnce(true);
    await t.gw.place(TAKE);
    // A resting entry fills on the feed and lands outside the app's subaccount; then the feed drops twice, the first cancel failing.
    t.orders.create.mockResolvedValueOnce(placed(0, 300));
    await t.gw.place(REST);
    t.gw.onFill(fillOf({ subaccount: 8, subaccountType: 'cross' }));
    await flush();
    t.orders.cancel.mockResolvedValueOnce({ kind: 'unknown' });
    t.gw.onFeedState(false);
    await flush();
    t.gw.onFeedState(false);
    await flush();
    // Kalshi refuses an entry (the second key; the locked refusal made none), then one of unknown outcome (the third) is found filled,
    // and its stop is refused.
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    await t.gw.place(TAKE);
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    t.orders.getOrders.mockResolvedValueOnce(ordersRead([order({ clientOrderId: `${KEY}-3`, fillCount: 300, remainingCount: 0 })]));
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'refused', status: 400, code: 'other' });
    await t.gw.place(TAKE);
    await flush();
    for (let i = 1; i < STOP_SET_TRIES; i++) await t.fire(STOP_SET_GAP_MS);
    expect(t.logs).toContain('perps gateway: Kalshi refused the stop; it is sent again');
    expect(t.closeAtOnce.mock.calls).toEqual([
      [TICKER, 'outside-subaccount'],
      [TICKER, 'stop-refused'],
    ]);
    expect(t.logs).toContain('perps gateway: a resting entry was cancelled (the margin feed dropped); reading it');
    expect(t.logs).toContain('perps gateway: a resting entry could not be cancelled (the margin feed dropped); its watch goes on');
    expect(t.logs.length).toBeGreaterThan(12);
    for (const line of t.logs) expect(FIXED.has(line) || WORDED.some((w) => w.test(line)), line).toBe(true);
  });
});

describe('one stop per market (86a)', () => {
  /** REST's stop, and a nearer one a later entry brings. */
  const SA = { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null } as const;
  const SB: PerpEntryIntent['stop'] = { kind: 'bracket', stopLossPrice: 5_950_000, takeProfitPrice: null };

  it("the latest entry's stop is the market's: an older entry's first fill sets the newer one's", async () => {
    const t = setup();
    await restingEntry(t); // A, with SA: nothing filled
    t.orders.create.mockResolvedValueOnce(placed(300, 0, OTHER_ORDER_ID));
    expect(await t.gw.place({ ...TAKE, stop: SB })).toMatchObject({ kind: 'placed', filled: 300 });
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger.mock.calls[0]![0]).toStrictEqual({ ticker: TICKER, ...SB });
    t.gw.onFill(fillOf()); // A's first fill
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger.mock.calls[1]![0]).toStrictEqual({ ticker: TICKER, ...SB });
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it("an entry Kalshi refused gives the market back the stop it had (decision 52's 155a): the resting entry's fill sets that one", async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    expect(await t.gw.place({ ...TAKE, stop: SB })).toMatchObject({ kind: 'not-placed' });
    expect(t.logs).toContain("perps gateway: an entry ended with nothing filled; the market's stop is the one before it");
    t.gw.onFill(fillOf());
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger.mock.calls[0]![0]).toStrictEqual({ ticker: TICKER, ...REST.stop });
  });

  it("155a: a take that fills nothing gives the stop back; one that fills keeps its own; a later entry's stop is never undone; the market's first entry has none to give back", async () => {
    // A take that fills nothing, after a resting entry: the resting entry's stop again.
    const t = setup();
    await restingEntry(t);
    t.orders.create.mockResolvedValueOnce(placed(0, 0, OTHER_ORDER_ID));
    await t.gw.place({ ...TAKE, stop: SB });
    t.gw.onFill(fillOf()); // the resting entry's
    await flush();
    expect(t.orders.setCrossExitTrigger.mock.calls.at(-1)![0]).toStrictEqual({ ticker: TICKER, ...REST.stop });
    // A take that fills keeps its stop.
    const u = setup();
    await restingEntry(u);
    await u.gw.place({ ...TAKE, stop: SB });
    await u.drain();
    expect(u.orders.setCrossExitTrigger.mock.calls.at(-1)![0]).toStrictEqual({ ticker: TICKER, ...SB });
    // A later entry set another stop before an earlier one ended with nothing: the resting entry, cancelled unfilled after a take
    // filled with its own stop, gives nothing back, so a press's end sets the take's stop.
    const v = setup();
    const SA: PerpEntryIntent['stop'] = { kind: 'bracket', stopLossPrice: 5_940_000, takeProfitPrice: null };
    await v.gw.place(TAKE); // the market's stop: TAKE's
    await v.drain();
    v.orders.create.mockResolvedValueOnce(placed(0, 300));
    expect(await v.gw.place({ ...REST, stop: SA })).toMatchObject({ kind: 'placed', resting: 300 }); // its stop before: TAKE's
    await v.gw.place({ ...TAKE, stop: SB }); // fills: the market's stop is SB
    await v.drain();
    v.orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order({ fillCount: 0, remainingCount: 0 }) });
    await v.gw.cancelEntriesIn(TICKER); // the resting entry ends with nothing filled
    await v.drain();
    v.orders.getCrossExitTriggers.mockResolvedValueOnce(triggersRead([]));
    v.gw.afterPress([TICKER]);
    await v.drain();
    expect(v.orders.setCrossExitTrigger.mock.calls.at(-1)![0]).toStrictEqual({ ticker: TICKER, ...SB });
    expect(v.logs).not.toContain("perps gateway: an entry ended with nothing filled; the market's stop is the one before it");
  });

  it("157a: an add refused on a position from an earlier run leaves the app no stop there: a press's end answers it unheld and reads or sets nothing; a system fill sets nothing", async () => {
    const t = setup();
    t.pos.before.mockResolvedValue([position()]); // from an earlier run, with Kalshi's stop (the fake read's)
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    expect(await t.gw.place({ ...TAKE, stop: SB })).toMatchObject({ kind: 'not-placed' });
    expect(t.logs).toContain('perps gateway: an entry ended with nothing filled; the app holds no stop for the market, as before it');
    const reads = t.orders.getCrossExitTriggers.mock.calls.length; // the add's own look at the stop
    expect(t.gw.afterPress([TICKER])).toEqual([TICKER]);
    await t.drain();
    t.gw.onFill(fillOf({ orderId: 'ORDER-stop', clientOrderId: undefined, orderSource: 'system', side: 'ask', count: 100, postPosition: 200, subaccount: SUB }));
    await t.drain();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(reads);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.logs).not.toContain("perps gateway: a press ended; the open positions' stops are read");
    expect(t.logs).not.toContain("perps gateway: a system fill left the position open; setting the market's stop again");
  });

  it("157a: a press's read under way when the market's only entry ends with nothing filled: the run queued after it sets nothing, and nothing is closed", async () => {
    const t = setup();
    const create = deferred<MarginCreateOutcome>();
    t.orders.create.mockReturnValueOnce(create.promise);
    const run = t.start({ ...TAKE, stop: SB });
    await flush();
    const read = deferred<ExitTriggersRead>();
    t.orders.getCrossExitTriggers.mockReturnValueOnce(read.promise);
    expect(t.gw.afterPress([TICKER])).toEqual([]);
    expect(t.gw.afterPress([TICKER])).toEqual([]); // a second press's end while the first's read runs: once more after it
    create.resolve({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    await flush();
    expect(run.result()).toMatchObject({ kind: 'not-placed' });
    read.resolve(triggersRead([triggerOf({ ticker: TICKER, kind: 'bracket', stopLossPrice: 5_950_000, takeProfitPrice: null })]));
    await t.drain();
    expect(t.logs).toContain('perps gateway: the app holds no stop for the market; none is set');
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it('158a: an entry found filled after its lookups gave up takes its own stop back, unless a later entry set another', async () => {
    const GAVE_UP = 'perps gateway: an entry of unknown outcome was not found; it is no longer looked for';
    const TAKES_BACK = "perps gateway: an entry that had ended filled; the market's stop is its own again";
    const lateFill = (postPosition: number): MarginFill => fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: `${KEY}-2`, count: 300, postPosition });
    // After a resting entry: the lookups gave the resting entry's stop back; the add found filled sets its own.
    const t = setup();
    await restingEntry(t);
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    expect(await t.gw.place({ ...TAKE, stop: SB })).toMatchObject({ kind: 'unknown' });
    await flush();
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    expect(t.logs).toContain(GAVE_UP);
    expect(t.logs).toContain("perps gateway: an entry ended with nothing filled; the market's stop is the one before it");
    t.gw.onFill(lateFill(300));
    await flush();
    expect(t.logs).toContain(TAKES_BACK);
    expect(t.orders.setCrossExitTrigger.mock.calls.at(-1)![0]).toStrictEqual({ ticker: TICKER, ...SB });
    // A later entry set another meanwhile: the late fill keeps it.
    const SC: PerpEntryIntent['stop'] = { kind: 'bracket', stopLossPrice: 5_960_000, takeProfitPrice: null };
    const u = setup();
    await restingEntry(u);
    u.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await u.gw.place({ ...TAKE, stop: SB });
    await flush();
    for (let i = 1; i < LOOKUP_TRIES; i++) await u.fire(WATCH_MS);
    expect(u.logs).toContain(GAVE_UP);
    u.orders.create.mockResolvedValueOnce(placed(300, 0, 'ORDER-c'));
    expect(await u.gw.place({ ...TAKE, stop: SC })).toMatchObject({ kind: 'placed', filled: 300 });
    await flush();
    u.gw.onFill(lateFill(600));
    await flush();
    await flush();
    expect(u.orders.setCrossExitTrigger.mock.calls.at(-1)![0]).toStrictEqual({ ticker: TICKER, ...SC });
    expect(u.logs).not.toContain(TAKES_BACK);
    // The market's first entry: there was no stop before it (157a); found filled, its own is set, and nothing is closed.
    const v = setup();
    v.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await v.gw.place({ ...TAKE, stop: SB });
    await flush();
    for (let i = 1; i < LOOKUP_TRIES; i++) await v.fire(WATCH_MS);
    expect(v.logs).toContain('perps gateway: an entry ended with nothing filled; the app holds no stop for the market, as before it');
    v.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, count: 300, postPosition: 300 }));
    await flush();
    expect(v.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(v.orders.setCrossExitTrigger.mock.calls[0]![0]).toStrictEqual({ ticker: TICKER, ...SB });
    expect(v.closeAtOnce).not.toHaveBeenCalled();
  });

  it("an entry of unknown outcome becomes the market's stop", async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    expect(await t.gw.place({ ...TAKE, stop: SB })).toMatchObject({ kind: 'unknown' });
    t.gw.onFill(fillOf());
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger.mock.calls[0]![0]).toStrictEqual({ ticker: TICKER, ...SB });
  });

  it('the entry keeps its own copy of the intent: changing it during the reads, or after, changes nothing', async () => {
    const t = setup();
    const mine: PerpEntryIntent = { ...REST, stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null } };
    const held = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(held.promise);
    t.orders.create.mockResolvedValueOnce(placed(0, 300));
    const run = t.start(mine);
    await flush();
    // Changed during the reads: a price that would cross, a stop on the wrong side, another market.
    mine.price = 6_042_000;
    (mine.stop as { stopLossPrice: number }).stopLossPrice = 6_100_000;
    mine.ticker = 'KXETHPERP';
    held.resolve(MARKET);
    await flush();
    expect(run.result()).toMatchObject({ kind: 'placed' });
    expect(t.orders.create.mock.calls[0]![0]).toMatchObject({ ticker: TICKER, price: 6_041_900, count: 300 });
    // And after.
    (mine.stop as { stopLossPrice: number }).stopLossPrice = 6_200_000;
    t.gw.onFill(fillOf());
    await flush();
    expect(t.orders.setCrossExitTrigger.mock.calls[0]![0]).toStrictEqual({ ticker: TICKER, ...SA });
  });
});

describe('a later fill (85a)', () => {
  const AGAIN = "perps gateway: the market's stop isn't active after a later fill; setting it again";

  it("re-checks with one read of the market's triggers of its kind; the stop active as sent, nothing is set", async () => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    t.gw.onFill(fillOf({ count: 100, isTaker: true }));
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledWith(TICKER, ACCOUNT, 'bracket');
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.logs).not.toContain(AGAIN);
  });

  const NOT_AS_SENT: { name: string; read: () => Promise<ExitTriggersRead> }[] = [
    { name: 'no trigger', read: async () => triggersRead([]) },
    { name: 'the stop cancelled', read: async () => triggersRead([trigger('bracket', 'canceled')]) },
    { name: 'the stop filled (it fired)', read: async () => triggersRead([trigger('bracket', 'filled')]) },
    { name: 'an active one with another stop-loss', read: async () => triggersRead([trigger('bracket', 'active', TICKER, { stopLossPrice: 5_800_000 })]) },
    { name: 'the stop active in a read that skipped one', read: async () => triggersRead([trigger('bracket', 'active')], 1) },
    { name: 'a failed read', read: async () => ({ kind: 'failed', code: 'unreadable' }) },
    { name: 'a rejected read', read: () => Promise.reject(new Error('boom')) },
    { name: 'a read that times out', read: () => never() },
  ];

  it.each(NOT_AS_SENT)('a re-check read showing $name: the stop is set again (one read only), and confirmed', async ({ read }) => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    t.orders.getCrossExitTriggers.mockImplementationOnce(read);
    t.gw.onFill(fillOf({ count: 100, isTaker: true }));
    await t.drain();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger.mock.calls[1]![0]).toStrictEqual(t.orders.setCrossExitTrigger.mock.calls[0]![0]);
    expect(t.logs).toContain(AGAIN);
    // Set again and active: the subaccount check after it, and no close.
    expect(t.pos.after).toHaveBeenCalledTimes(2);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it('a stop set again after a later fill and refused: a close at once (stop-refused)', async () => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    t.orders.getCrossExitTriggers.mockResolvedValueOnce(triggersRead([]));
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'refused', status: 400, code: 'stop_loss_already_breached' });
    t.gw.onFill(fillOf({ count: 100, isTaker: true }));
    await t.drain();
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-refused');
  });

  it('an order update or a watch read with more filled re-checks; the same fill count does not', async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 200 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 200 }));
    await flush();
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    t.gw.onOrderUpdate(updateOf({ fillCount: 150, remainingCount: 150 }));
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 200, remainingCount: 100 }) });
    await t.fire(WATCH_MS);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(2);
    await t.fire(WATCH_MS);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it('fills while the stop is being set are looked at once more after it: one re-check', async () => {
    const t = setup();
    await restingEntry(t);
    const held = deferred<ExitTriggerSetOutcome>();
    t.orders.setCrossExitTrigger.mockReturnValueOnce(held.promise);
    t.gw.onFill(fillOf());
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b' }));
    t.gw.onFill(fillOf({ tradeId: 'TRADE-c' }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    held.resolve({ kind: 'set', trigger: triggerOf({ ticker: TICKER, ...REST.stop }) });
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it('a first fill while a re-check runs: the set wins, and runs once after it (a later fill meanwhile adds nothing)', async () => {
    const t = setup();
    await restingEntry(t); // A
    t.gw.onFill(fillOf());
    await flush();
    t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed', orderKey: `${KEY}-2` }); // B (an add: its check read the triggers)
    await flush();
    const before = t.orders.getCrossExitTriggers.mock.calls.length;
    const read = deferred<ExitTriggersRead>();
    t.orders.getCrossExitTriggers.mockReturnValueOnce(read.promise);
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b' })); // A's later fill: a re-check
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(before + 1);
    t.gw.onFill(fillOf({ tradeId: 'TRADE-c', orderId: OTHER_ORDER_ID, clientOrderId: `${KEY}-2` })); // B's first fill
    t.gw.onFill(fillOf({ tradeId: 'TRADE-d' })); // A again
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    read.resolve(triggersRead([triggerOf({ ticker: TICKER, ...REST.stop })]));
    await flush();
    // The set ran after the re-check, and no re-check read came after it.
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(before + 1);
  });
});

describe('a position that closes (85a)', () => {
  const STOP_FILL = { orderId: 'ORDER-stop', clientOrderId: undefined, postPosition: 0, orderSource: 'system' as const, side: 'ask' as const };

  it("a feed fill leaving the market's position at 0 cancels the app's resting entries there, then reads them", async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 0, remainingCount: 0 }) });
    t.gw.onFill(fillOf(STOP_FILL));
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
    expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(t.logs).toContain('perps gateway: a resting entry was cancelled (its position closed); reading it');
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
  });

  it("an entry whose create was in flight when its position closed is cancelled, then read, once it is placed resting", async () => {
    const t = setup();
    const create = deferred<Awaited<ReturnType<typeof t.orders.create>>>();
    t.orders.create.mockReturnValueOnce(create.promise);
    const result = t.gw.place(REST);
    await flush();
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    t.gw.onFill(fillOf(STOP_FILL)); // the position closes while the create is in flight: nothing to cancel yet
    await flush();
    expect(t.orders.cancel).not.toHaveBeenCalled();
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 0, remainingCount: 0 }) });
    create.resolve(placed(0, 300));
    expect(await result).toMatchObject({ kind: 'placed', resting: 300 });
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
    expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(t.logs).toContain('perps gateway: a resting entry was cancelled (its position closed); reading it');
  });

  it("an entry sent after the position closed is not cancelled for it", async () => {
    const t = setup();
    t.gw.onFill(fillOf(STOP_FILL));
    await flush();
    await restingEntry(t);
    expect(t.orders.cancel).not.toHaveBeenCalled();
  });

  it("a fill leaving the position open, or another market's at 0, cancels nothing", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ ...STOP_FILL, postPosition: 100 }));
    t.gw.onFill(fillOf({ ...STOP_FILL, ticker: 'KXETHPERP' }));
    await flush();
    expect(t.orders.cancel).not.toHaveBeenCalled();
  });

  it('a cancel there that fails says so, and the entry stays watched', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.cancel.mockResolvedValueOnce({ kind: 'unknown' });
    t.gw.onFill(fillOf(STOP_FILL));
    await flush();
    expect(t.logs).toContain('perps gateway: a resting entry could not be cancelled (its position closed); its watch goes on');
    expect(t.pending(WATCH_MS)).toHaveLength(1);
  });
});

describe('settling (no entry judged on reads that may not show the one before)', () => {
  it('no entry while a stop is being set, with nothing read; once it is set, entries go again', async () => {
    const t = setup();
    await restingEntry(t);
    const held = deferred<ExitTriggerSetOutcome>();
    t.orders.setCrossExitTrigger.mockReturnValueOnce(held.promise);
    t.gw.onFill(fillOf());
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    expect(t.reads.market).toHaveBeenCalledTimes(1);
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    held.resolve({ kind: 'set', trigger: triggerOf({ ticker: TICKER, ...REST.stop }) });
    await flush();
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("no entry while a later fill's re-check runs", async () => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    const read = deferred<ExitTriggersRead>();
    t.orders.getCrossExitTriggers.mockReturnValueOnce(read.promise);
    t.gw.onFill(fillOf({ count: 100, isTaker: true }));
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    read.resolve(triggersRead([triggerOf({ ticker: TICKER, ...TAKE.stop })]));
    await flush();
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it('no entry while one of unknown outcome is looked up; once found, entries go again', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    t.orders.getOrders.mockResolvedValue(ordersRead([order()]));
    await t.fire(WATCH_MS);
    expect(t.logs).toContain('perps gateway: an entry of unknown outcome was found');
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it('no entry while one of unknown outcome is looked up; once it is given up, entries go again', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("settling that starts during the reads refuses at the looks again; the create's last look is false while it lasts", async () => {
    const t = setup();
    let look: (() => boolean) | undefined;
    t.orders.create.mockImplementationOnce(async (_r, o) => {
      look = o?.mayStillSend;
      return placed(0, 300);
    });
    await t.gw.place(REST);
    await flush();
    expect(look?.()).toBe(true);
    const market = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(market.promise);
    const run = t.start(TAKE);
    await flush();
    const set = deferred<ExitTriggerSetOutcome>();
    t.orders.setCrossExitTrigger.mockReturnValueOnce(set.promise);
    t.gw.onFill(fillOf());
    expect(look?.()).toBe(false);
    market.resolve(MARKET);
    await flush();
    expect(run.result()).toEqual(refused('settling'));
    expect(t.orders.create).toHaveBeenCalledTimes(1);
    set.resolve({ kind: 'set', trigger: triggerOf({ ticker: TICKER, ...REST.stop }) });
    await flush();
    // The settling ended, but a fill came after that entry's reads (`fillEpoch` moved): its last look stays false.
    expect(look?.()).toBe(false);
  });

  it('settling is looked at after the group and before the feed', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.setCrossExitTrigger.mockReturnValueOnce(never());
    t.gw.onFill(fillOf());
    t.groupId.mockReturnValue(undefined);
    t.feedLive.mockReturnValue(false);
    expect(await t.gw.place(REST)).toEqual(refused('no-order-group'));
    t.groupId.mockReturnValue(GROUP);
    expect(await t.gw.place(REST)).toEqual(refused('settling'));
  });
});

describe("the resting read and the app's own entries", () => {
  it("an app entry resting but missing from the read counts toward the resting orders' limit; one the read shows counts once", async () => {
    const t = setup();
    await restingEntry(t); // 3 contracts rest at $6.0419
    // A hand order the read shows, but not the app's: the app's is added, 3 with this one.
    t.reads.resting.mockResolvedValueOnce([restingOrder()]);
    expect(await t.gw.place(REST)).toEqual(refused('too-many-resting'));
    // The read shows the app's, by its order ID: 2 with this one.
    t.reads.resting.mockResolvedValueOnce([restingOrder({ price: 6_041_900, remaining: 300, orderId: ORDER_ID })]);
    t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed' });
  });

  it("a hand order as large as the app's, on the same side, doesn't hide the app's order the read doesn't show yet (matched by order ID)", async () => {
    const t = setup();
    await restingEntry(t); // 3 contracts rest at $6.0419
    t.reads.resting.mockResolvedValueOnce([restingOrder({ price: 6_041_900, remaining: 300, orderId: 'ORDER-hand' })]);
    expect(await t.gw.place(REST)).toEqual(refused('too-many-resting'));
  });

  it("an app order the read gives no order ID for counts twice (the safe side)", async () => {
    const t = setup();
    await restingEntry(t);
    t.reads.resting.mockResolvedValueOnce([restingOrder({ price: 6_041_900, remaining: 300 })]);
    expect(await t.gw.place(REST)).toEqual(refused('too-many-resting'));
  });

  it('an app entry resting but missing from the read counts toward the notional; once it ends, it no longer does', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0, 2000));
    expect(await t.gw.place({ ...REST, count: 2000 })).toMatchObject({ kind: 'placed', resting: 2000 });
    await flush();
    // 20 resting, 3 held, 5 more: over $150; without the 20, about $48.
    expect(await t.gw.place({ ...TAKE, count: 500 })).toEqual(refused('over-notional'));
    t.gw.onOrderUpdate(updateOf({ fillCount: 0, remainingCount: 0 }));
    expect(await t.gw.place({ ...TAKE, count: 500 })).toMatchObject({ kind: 'placed' });
  });
});

describe('the lookup of an unknown outcome', () => {
  it("reads the market's orders from a minute before the create was sent, up to 1000, at once and at each watch", async () => {
    let clock = NOW_MS;
    const t = setup({ now: () => clock });
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    clock += 120_000;
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders.mock.calls).toEqual([[LOOKUP_QUERY], [LOOKUP_QUERY]]);
  });

  it('a clock under a minute reads from 0', async () => {
    const t = setup({ now: () => 30_000 });
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    expect(t.orders.getOrders).toHaveBeenCalledWith({ ticker: TICKER, minTs: 0, limit: 1000 });
  });

  it("the default clock is the PC's", async () => {
    const t = setup({ now: undefined });
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    const before = Math.floor(Date.now() / 1000) - 60;
    await t.gw.place(REST);
    const after = Math.floor(Date.now() / 1000) - 60;
    const minTs = t.orders.getOrders.mock.calls[0]![0].minTs!;
    expect(minTs).toBeGreaterThanOrEqual(before);
    expect(minTs).toBeLessThanOrEqual(after);
  });
});

describe('the feed staying down (decision 44)', () => {
  it('each watch read of an entry still resting cancels it again; once the feed is live, the watch only reads', async () => {
    const t = setup();
    await restingEntry(t);
    t.feedLive.mockReturnValue(false);
    t.orders.cancel.mockResolvedValue({ kind: 'unknown' });
    await t.fire(WATCH_MS);
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    await t.fire(WATCH_MS);
    expect(t.orders.cancel).toHaveBeenCalledTimes(2);
    t.feedLive.mockReturnValue(true);
    await t.fire(WATCH_MS);
    expect(t.orders.cancel).toHaveBeenCalledTimes(2);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
  });
});

/** A fill the feed reports leaving the market's position at 0 (the stop fired, say): not an app entry's. */
const CLOSING_FILL: Partial<MarginFill> = { orderId: 'ORDER-stop', clientOrderId: undefined, postPosition: 0, orderSource: 'system', side: 'ask' };

describe('the wait after a fill (87a)', () => {
  const FILLED_ONE: { name: string; fill: (t: T) => Promise<void> }[] = [
    {
      name: "the create's answer",
      fill: async (t) => {
        t.orders.create.mockResolvedValueOnce(placed(100, 0));
        await t.gw.place(TAKE);
      },
    },
    {
      name: 'an order update',
      fill: async (t) => {
        await restingEntry(t);
        t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 200 }));
      },
    },
    {
      name: 'a watch read',
      fill: async (t) => {
        await restingEntry(t);
        t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ fillCount: 100, remainingCount: 200 }) });
        await t.fire(WATCH_MS);
      },
    },
    {
      name: 'a feed fill',
      fill: async (t) => {
        await restingEntry(t);
        t.gw.onFill(fillOf({ count: 100, postPosition: 100 }));
      },
    },
  ];

  it.each(FILLED_ONE)(
    'after a fill from $name, a new entry is refused settling while the positions read shows less; it goes once the read shows it',
    async ({ fill }) => {
      const t = setup();
      await fill(t);
      await flush(); // the stop set, and confirmed in the app's subaccount by a read that showed the position
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
      const creates = t.orders.create.mock.calls.length;
      t.pos.after.mockResolvedValue([]);
      expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
      t.pos.after.mockResolvedValue([position({ position: 99 })]);
      expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
      expect(t.orders.create).toHaveBeenCalledTimes(creates);
      t.pos.after.mockResolvedValue([position({ position: 100 })]);
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    },
  );

  it.each([
    { name: 'a long add: 3 held and 3 more', held: 300, intent: TAKE },
    {
      name: 'a short add: 3 short and 3 more',
      held: -300,
      intent: { ...TAKE, side: 'ask', price: 6_041_600, stop: { kind: 'bracket', stopLossPrice: 6_200_000, takeProfitPrice: 5_800_000 } } as PerpEntryIntent,
    },
  ])('the size counts the position the entry was judged on ($name): the read must show 6', async ({ held, intent }) => {
    const t = setup();
    t.pos.before.mockResolvedValue([position({ position: held })]);
    expect(await t.gw.place(intent)).toMatchObject({ kind: 'placed', filled: 300 });
    await flush();
    t.pos.after.mockResolvedValue([position({ position: held })]);
    expect(await t.gw.place(intent)).toEqual(refused('settling'));
    t.pos.after.mockResolvedValue([position({ position: 2 * held })]);
    expect(await t.gw.place(intent)).toMatchObject({ kind: 'placed' });
  });

  it('the wait ends after SETTLE_MAX_MS, though no read shows the fill', async () => {
    let clock = NOW_MS;
    const t = setup({ now: () => clock });
    await t.gw.place(TAKE);
    await flush();
    t.pos.after.mockResolvedValue([]);
    clock = NOW_MS + SETTLE_MAX_MS - 1;
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    clock = NOW_MS + SETTLE_MAX_MS;
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  /** The subaccount the app's fills come in, and another (a hand position on cross, say). */
  const OWN_SUB = 7;
  const OTHER_SUB = 8;
  /** A resting entry filled through the feed, in the app's own subaccount: the wait's size is the feed's position after the fill. */
  async function ownFill(t: T, count: number, postPosition: number): Promise<void> {
    await restingEntry(t);
    // The subaccount check reads only the app's subaccount's position (decision 50).
    t.pos.after.mockResolvedValue([position({ subaccount: OWN_SUB, position: postPosition })]);
    t.gw.onFill(fillOf({ count, subaccount: OWN_SUB, postPosition }));
    await flush();
  }

  it("a fill leaving the position at 0 in the app's own subaccount ends the wait", async () => {
    const t = setup();
    await ownFill(t, 100, 100);
    t.pos.after.mockResolvedValue([]);
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    t.gw.onFill(fillOf({ ...CLOSING_FILL, subaccount: OWN_SUB }));
    await flush();
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("with no subaccount of the app's known yet, a fill that is not the app's leaving 0 doesn't end the wait", async () => {
    const t = setup();
    await t.gw.place(TAKE); // filled from the create's answer: no subaccount named
    await flush();
    t.pos.after.mockResolvedValue([]);
    t.gw.onFill(fillOf({ ...CLOSING_FILL, subaccount: OTHER_SUB }));
    await flush();
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
  });

  it("a fill that is not the app's in another subaccount moves nothing: not the wait's size, nor its end; a close there still cancels and reopens", async () => {
    const t = setup();
    await ownFill(t, 100, 100);
    // A hand position on cross in the same market: its fills say nothing of the app's position.
    t.gw.onFill(fillOf({ orderId: 'ORDER-hand', clientOrderId: undefined, subaccount: OTHER_SUB, subaccountType: 'cross', postPosition: 50 }));
    t.pos.after.mockResolvedValue([position({ position: 50 })]);
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    t.gw.onFill(fillOf({ ...CLOSING_FILL, subaccount: OTHER_SUB }));
    await flush();
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    // It still cancels the app's resting entry there, and the next fill's stop is set with no re-check read.
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
    t.gw.onOrderUpdate(updateOf({ fillCount: 200, remainingCount: 100 }));
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(2); // the two refused entries' add checks only
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
  });

  it("a later feed fill's position after it raises what the read must show", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ count: 100, postPosition: 100 }));
    await flush();
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', count: 100, postPosition: 200 }));
    await flush();
    t.pos.after.mockResolvedValue([position({ position: 100 })]);
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    t.pos.after.mockResolvedValue([position({ position: 200 })]);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("a fill that is not the app's in its own subaccount (a stop's partial exit) moves the wait down to the feed's position: the entry goes once the read shows it", async () => {
    const t = setup();
    await ownFill(t, 300, 300); // the read must show 3
    t.pos.after.mockResolvedValue([position({ subaccount: OWN_SUB, position: 100 })]);
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    // The stop sells 2 of the 3: the feed says 1 is left.
    t.gw.onFill(fillOf({ ...CLOSING_FILL, subaccount: OWN_SUB, count: 200, postPosition: 100 }));
    await flush(); // the market's stop set again (a system fill left the position open)
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("a fill that is not the app's in its own subaccount keeps the wait's deadline", async () => {
    let clock = NOW_MS;
    const t = setup({ now: () => clock });
    await ownFill(t, 300, 300); // the wait lasts until NOW_MS + SETTLE_MAX_MS
    clock = NOW_MS + 10_000;
    t.gw.onFill(fillOf({ ...CLOSING_FILL, subaccount: OWN_SUB, count: 100, postPosition: 200 }));
    await flush();
    t.pos.after.mockResolvedValue([position({ subaccount: OWN_SUB, position: 100 })]);
    clock = NOW_MS + SETTLE_MAX_MS - 1;
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    clock = NOW_MS + SETTLE_MAX_MS;
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it('one known position per market: every fill of the app\'s own adds to it, whichever entry it came from (an order update, a read)', async () => {
    const t = setup();
    await restingEntry(t); // A, judged on no position
    t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 200 })); // A: 1 filled
    await flush();
    // B is judged on a read showing 1: that is the market's known position now.
    t.pos.after.mockResolvedValue([position({ position: 100 })]);
    t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed', orderKey: `${KEY}-2` });
    // B fills 1 (an order update), then A 1 more (its watch read): 3 known, though each entry alone accounts for 2.
    t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: `${KEY}-2`, fillCount: 100, remainingCount: 200 }));
    await flush();
    t.orders.getOrder.mockImplementation(async (id: string) =>
      id === ORDER_ID ? { kind: 'ok', order: order({ fillCount: 200, remainingCount: 100 }) } : { kind: 'ok', order: order({ orderId: OTHER_ORDER_ID, clientOrderId: `${KEY}-2`, fillCount: 100, remainingCount: 200 }) },
    );
    await t.fire(WATCH_MS);
    t.pos.after.mockResolvedValue([position({ position: 200 })]);
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    t.pos.after.mockResolvedValue([position({ position: 300 })]);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it('the read an entry is judged on becomes the known position: a shrink the app saw no fill for counts from there', async () => {
    const t = setup();
    await t.gw.place(TAKE); // 3 filled: known 3
    await flush();
    // A read showing 3 clears the wait; this entry is refused after it, by the book.
    t.pos.after.mockResolvedValue([position({ position: 300 })]);
    expect(await t.gw.place({ ...TAKE, price: 6_054_100 })).toEqual(refused('over-slippage'));
    // The position shrinks with no fill the app sees: B is judged on a read of 1 (known 1) and fills 1 from its create's answer (known 2).
    t.pos.after.mockResolvedValue([position({ position: 100 })]);
    t.orders.create.mockResolvedValueOnce(placed(100, 0, OTHER_ORDER_ID));
    expect(await t.gw.place({ ...TAKE, count: 100 })).toMatchObject({ kind: 'placed', filled: 100 });
    await flush();
    // The read shows 2: the next entry goes (known 3 kept, the wait would be 4).
    t.pos.after.mockResolvedValue([position({ position: 200 })]);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("an app feed fill's position after it replaces what the app counted", async () => {
    const t = setup();
    await ownFill(t, 100, 50); // 1 filled, but the feed says the position is 0.5
    t.pos.after.mockResolvedValue([position({ subaccount: OWN_SUB, position: 50 })]);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("a fill that is not the app's sets no wait", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ orderId: 'ORDER-hand', clientOrderId: undefined, postPosition: 500 }));
    t.pos.after.mockResolvedValue([]);
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });
});

describe('a position that reopens', () => {
  it("after the feed reports the position closed, the next fill's stop is set, with no re-check read first; the fill after is re-checked again", async () => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    t.gw.onFill(fillOf(CLOSING_FILL));
    await flush();
    // The take's order fills again: a re-check would find the old stop still active in the (lagging) read, so it is set.
    t.gw.onFill(fillOf({ count: 100, isTaker: true, postPosition: 100 }));
    await flush();
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', count: 100, isTaker: true, postPosition: 200 }));
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
  });
});

describe('an entry of unknown outcome, and the feed', () => {
  /** A resting entry of unknown outcome, not found by its first lookup. */
  async function unknownEntry(t: T): Promise<void> {
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'unknown' });
    await flush();
  }

  it("found by a lookup after its market's position closed: cancelled (its position closed), and again at each watch read while it rests", async () => {
    const t = setup();
    await unknownEntry(t);
    t.gw.onFill(fillOf(CLOSING_FILL));
    await flush();
    expect(t.orders.cancel).not.toHaveBeenCalled(); // no order ID yet
    t.orders.getOrders.mockResolvedValue(ordersRead([order()]));
    t.orders.cancel.mockResolvedValue({ kind: 'unknown' });
    await t.fire(WATCH_MS);
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
    await t.fire(WATCH_MS);
    expect(t.orders.cancel).toHaveBeenCalledTimes(2);
    expect(t.logs).toContain('perps gateway: a resting entry could not be cancelled (its position closed); its watch goes on');
  });

  it("found by the feed after its market's position closed: cancelled at once", async () => {
    const t = setup();
    await unknownEntry(t);
    t.gw.onFill(fillOf(CLOSING_FILL));
    t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY }));
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledWith(OTHER_ORDER_ID, { priority: 'cancel', subaccount: SUB });
    expect(t.logs).toContain('perps gateway: a resting entry was cancelled (its position closed); reading it');
  });

  it('found by the feed after its lookups gave up: watched again, its stop set, entries waiting until it is read, then counted', async () => {
    const t = setup();
    await unknownEntry(t);
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY, count: 100, postPosition: 100 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    // What rests isn't read yet: entries wait.
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    t.orders.getOrder.mockResolvedValue({ kind: 'ok', order: order({ orderId: OTHER_ORDER_ID, fillCount: 100, remainingCount: 200 }) });
    await t.fire(WATCH_MS);
    expect(t.orders.getOrder).toHaveBeenCalledWith(OTHER_ORDER_ID);
    // Read: its 2 contracts count as a resting order (with a hand order the read shows and this entry, 3).
    t.reads.resting.mockResolvedValueOnce([restingOrder()]);
    expect(await t.gw.place(REST)).toEqual(refused('too-many-resting'));
  });

  it('found by the feed after its lookups gave up while the feed is down: cancelled at once', async () => {
    const t = setup();
    await unknownEntry(t);
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    t.feedLive.mockReturnValue(false);
    t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY }));
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledWith(OTHER_ORDER_ID, { priority: 'cancel', subaccount: SUB });
  });

  it.each([
    { name: 'the feed drops', act: (t: T): void => t.gw.onFeedState(false) },
    { name: 'its position closes', act: (t: T): void => t.gw.onFill(fillOf(CLOSING_FILL)) },
  ])('one known only from a feed fill (what rests not read yet) is cancelled when $name', async ({ act }) => {
    const t = setup();
    await unknownEntry(t);
    t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY, count: 100, postPosition: 100 }));
    await flush();
    act(t);
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledTimes(1);
    expect(t.orders.cancel).toHaveBeenCalledWith(OTHER_ORDER_ID, { priority: 'cancel', subaccount: SUB });
  });

  it('one found by a feed fill: entries wait (settling) until a read says what rests', async () => {
    const t = setup();
    await unknownEntry(t);
    t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY, count: 100, postPosition: 100 }));
    await flush();
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
    t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY, fillCount: 100, remainingCount: 200 }));
    await flush();
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
  });
});

describe("the app's subaccount from the feed (decision 50's 120a)", () => {
  const IN = "perps gateway: the position is in the app's subaccount";
  const OUTSIDE = "perps gateway: the position is not in the app's subaccount";

  it.each([
    [{ subaccountType: 'cross', subaccount: 0 }, "perps gateway: a fill of the app's is on cross margin, in the primary account"],
    [{ subaccountType: 'isolated', subaccount: 2049 }, "perps gateway: a fill of the app's is on isolated margin, in a market's isolated subaccount"],
    [{ subaccountType: 'cross', subaccount: 7 }, "perps gateway: a fill of the app's is on cross margin, in a numbered subaccount"],
    [{ subaccountType: 'SECRETKIND', subaccount: 4095 }, "perps gateway: a fill of the app's is on an unnamed kind of margin, in a market's isolated subaccount"],
    [{}, "perps gateway: a fill of the app's is on an unnamed kind of margin, in no subaccount named"],
  ])("names where an app entry's fill landed in fixed words, never the subaccount's number (115b): %o", async (where, line) => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf(where as Partial<MarginFill>));
    await flush();
    expect(t.logs).toContain(line);
    for (const l of t.logs) expect(l).not.toMatch(/2049|4095|SECRET/);
  });

  it("an app entry's fill naming the app's subaccount confirms it (the hint in): the stop is set, and no positions read after it", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ subaccount: SUB }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pos.after).not.toHaveBeenCalled();
    expect(t.logs).toContain(IN);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it.each([0, 8, 2049])(
    'one naming another subaccount (%s; the hint outside): no stop set, and at once the alert and a close (outside-subaccount), with nothing read',
    async (subaccount) => {
      const t = setup();
      await restingEntry(t);
      t.gw.onFill(fillOf({ subaccount }));
      await flush();
      expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
      expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
      expect(t.pos.after).not.toHaveBeenCalled();
      expect(t.alert).toHaveBeenCalledTimes(1);
      expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
      expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
      expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
      expect(t.logs).toContain(OUTSIDE);
    },
  );

  it("a fill that is not the app's names nothing: the app's own fill is still read", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ orderId: 'ORDER-hand', clientOrderId: undefined, subaccount: 8, subaccountType: 'cross', postPosition: 100 }));
    t.gw.onFill(fillOf());
    await flush();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it("the hint counts once: a later set in the market with no new hint (a take's fill from its create's answer) reads the positions again", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ subaccount: SUB }));
    await flush();
    expect(t.pos.after).not.toHaveBeenCalled(); // the hint confirmed it
    t.orders.create.mockResolvedValueOnce(placed(300, 0, OTHER_ORDER_ID));
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', filled: 300 });
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    // The take's own entry read, and the subaccount read after its stop: the hint was used up.
    expect(t.pos.after).toHaveBeenCalledTimes(2);
    expect(t.logs.filter((l) => l === IN)).toHaveLength(2);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it("a fill leaving the position at 0 clears it: the next position's subaccount is read again", async () => {
    const t = setup();
    await t.gw.place(TAKE); // the stop set, and the position read: in the app's subaccount
    await flush();
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    t.gw.onFill(fillOf({ count: 100, isTaker: true, subaccount: SUB, postPosition: 400 }));
    await flush();
    t.gw.onFill(fillOf(CLOSING_FILL));
    // The position opens again: its stop is set, and with the hint gone its subaccount is read.
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', count: 100, isTaker: true, postPosition: 100 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.pos.after).toHaveBeenCalledTimes(2);
  });

  it("a later app fill outside the app's subaccount runs the stop again, and its check (the hint) raises the alert and closes at once, setting nothing", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ subaccount: SUB }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', subaccount: 8, postPosition: 200 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pos.after).not.toHaveBeenCalled();
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
  });

  it("the hint compares with the market's subaccount, not the entry's: after the app's subaccount changed, a fill naming the first entry's counts as outside", async () => {
    const t = setup();
    await restingEntry(t); // in SUB (7)
    t.subaccount.mockReturnValue(9);
    t.pos.after.mockResolvedValue([]);
    t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed', orderId: OTHER_ORDER_ID, filled: 0, resting: 300 });
    await flush();
    expect(t.orders.create).toHaveBeenCalledTimes(2);
    expect(t.orders.create.mock.calls[1]?.[0]).toMatchObject({ subaccount: 9 });
    const reads = t.pos.after.mock.calls.length;
    // The first entry fills in the subaccount its create named; the market's stop is now set in 9.
    t.gw.onFill(fillOf({ subaccount: SUB }));
    await flush();
    expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(t.pos.after).toHaveBeenCalledTimes(reads);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
    expect(t.logs).toContain(OUTSIDE);
    expect(t.logs).not.toContain(IN);
  });

  it("a later app fill in the app's subaccount runs nothing again: the re-check alone, no alert", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ subaccount: SUB }));
    await flush();
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', subaccount: SUB, postPosition: 200 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });
});

describe("outsideNetOf: what the app's own fills put outside its subaccount, for a close there (the owner's 130a)", () => {
  const ETH = 'KXETHPERP';
  const CLOSE_KEY = 'CLOSE-KEY-out';
  /** A fill of a close order the closer noted, as the feed reports it (no entry of the app's). */
  const closeFill = (o: Partial<MarginFill>): MarginFill =>
    fillOf({ tradeId: 'TRADE-close', orderId: 'ORDER-close', clientOrderId: CLOSE_KEY, isTaker: true, ...o });
  /** A fill that is not the app's: a hand order's, or another app's. */
  const handFill = (o: Partial<MarginFill>): MarginFill => fillOf({ tradeId: 'TRADE-hand', orderId: 'ORDER-hand', clientOrderId: undefined, ...o });
  /** A resting short: 3 contracts offered at the ask, the stop-loss above. */
  const REST_ASK: PerpEntryIntent = { ...REST, side: 'ask', price: 6_042_000, stop: { kind: 'bracket', stopLossPrice: 6_200_000, takeProfitPrice: 5_800_000 } };
  async function restingAsk(t: T): Promise<void> {
    t.orders.create.mockResolvedValueOnce(placed(0, 300));
    expect(await t.gw.place(REST_ASK)).toMatchObject({ kind: 'placed', resting: 300 });
    await flush();
  }

  it('is 0 before anything: no entry in the market, then an entry with nothing filled', async () => {
    const t = setup();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(0);
    await restingEntry(t);
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(0);
    expect(t.gw.outsideNetOf(TICKER, SUB)).toBe(0);
  });

  it("a bid entry's fill outside (the primary account, 0) adds its count", async () => {
    const t = setup();
    await restingEntry(t);
    // The app's 1 beside another's 2 there.
    t.gw.onFill(fillOf({ count: 100, subaccount: 0, postPosition: 300 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(100);
  });

  it("an ask entry's fill outside subtracts its count", async () => {
    const t = setup();
    await restingAsk(t);
    t.gw.onFill(fillOf({ side: 'ask', count: 100, subaccount: 0, postPosition: -300 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(-100);
  });

  it('fills outside add up, per subaccount: the primary account (0) and another numbered one (8) kept apart', async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ count: 100, subaccount: 0, postPosition: 100 }));
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', count: 100, subaccount: 0, postPosition: 200 }));
    t.gw.onFill(fillOf({ tradeId: 'TRADE-c', count: 100, subaccount: 8, postPosition: 100 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(200);
    expect(t.gw.outsideNetOf(TICKER, 8)).toBe(100);
  });

  it("adds nothing for an app fill in the app's own subaccount, one naming no subaccount, or a fill outside that is not the app's", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ count: 100, subaccount: SUB, postPosition: 100 }));
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', count: 100, postPosition: 200 }));
    t.gw.onFill(handFill({ count: 100, subaccount: 0, postPosition: 500 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, SUB)).toBe(0);
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(0);
  });

  it("a close order's fill there moves a long net down toward 0 by its count, never past it; a close fill elsewhere, or a fill not noted as a close, moves nothing", async () => {
    const t = setup();
    await restingEntry(t);
    // The app's 2 beside another's 3.
    t.gw.onFill(fillOf({ count: 200, subaccount: 0, postPosition: 500 }));
    await flush();
    t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
    t.gw.onFill(closeFill({ side: 'ask', count: 100, subaccount: 0, postPosition: 400 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(100);
    // In subaccount 8, where the app put nothing: neither 8's nor 0's moves.
    t.gw.onFill(closeFill({ tradeId: 'TRADE-close-b', side: 'ask', count: 100, subaccount: 8, postPosition: 200 }));
    // Another's order filling in the primary account is not the app's close.
    t.gw.onFill(handFill({ side: 'ask', count: 100, subaccount: 0, postPosition: 300 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(100);
    expect(t.gw.outsideNetOf(TICKER, 8)).toBe(0);
    // More than the app's 1 left there: 0, not below it.
    t.gw.onFill(closeFill({ tradeId: 'TRADE-close-c', side: 'ask', count: 200, subaccount: 0, postPosition: 100 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(0);
  });

  it("a close order's fill there moves a short net up toward 0, never past it", async () => {
    const t = setup();
    await restingAsk(t);
    t.gw.onFill(fillOf({ side: 'ask', count: 200, subaccount: 0, postPosition: -500 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(-200);
    t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
    t.gw.onFill(closeFill({ side: 'bid', count: 100, subaccount: 0, postPosition: -400 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(-100);
    t.gw.onFill(closeFill({ tradeId: 'TRADE-close-b', side: 'bid', count: 200, subaccount: 0, postPosition: -200 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(0);
  });

  it("a fill there leaving the position at 0 clears it, whoever's fill it is; another subaccount's net is kept", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ count: 200, subaccount: 0, postPosition: 200 }));
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', count: 100, subaccount: 8, postPosition: 100 }));
    await flush();
    // A stop's fill leaves the primary account flat: nothing of the app's is left there.
    t.gw.onFill(fillOf({ ...CLOSING_FILL, tradeId: 'TRADE-c', count: 200, subaccount: 0 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(0);
    expect(t.gw.outsideNetOf(TICKER, 8)).toBe(100);
  });

  // One market at a time (limits.ts, another-market-open): the other market's fills here are a close's and a stop's, not an entry's.
  it("another market's net is apart: 0 there, and a close order's fill or a position closing there in the same subaccount touches none of this market's", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ count: 200, subaccount: 0, postPosition: 200 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(200);
    expect(t.gw.outsideNetOf(ETH, 0)).toBe(0);
    t.gw.noteCloseOrder(ETH, CLOSE_KEY);
    t.gw.onFill(closeFill({ ticker: ETH, side: 'ask', count: 100, subaccount: 0, postPosition: 100 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(200);
    t.gw.onFill(fillOf({ ...CLOSING_FILL, tradeId: 'TRADE-eth-stop', ticker: ETH, subaccount: 0 }));
    await flush();
    expect(t.gw.outsideNetOf(TICKER, 0)).toBe(200);
    expect(t.gw.outsideNetOf(ETH, 0)).toBe(0);
  });
});

describe("the market's stop in the subaccount its entries named (decision 50)", () => {
  it("is set, confirmed and its position read in the subaccount the latest entry named, not the app's subaccount now", async () => {
    const t = setup();
    await restingEntry(t);
    t.subaccount.mockReturnValue(9);
    t.orders.setCrossExitTrigger.mockResolvedValueOnce({ kind: 'set', trigger: trigger('bracket', 'pending_on_entry') });
    t.gw.onFill(fillOf());
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledWith({ ticker: TICKER, kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null }, ACCOUNT);
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledWith(TICKER, ACCOUNT, 'bracket');
    expect(t.pos.after).toHaveBeenCalledTimes(1);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
  });

  it("a later entry in another subaccount moves the market's stop there", async () => {
    const t = setup();
    await t.gw.place(TAKE);
    await flush();
    t.subaccount.mockReturnValue(9);
    t.pos.before.mockResolvedValue([position({ subaccount: 9 })]);
    t.pos.after.mockResolvedValue([position({ subaccount: 9 })]);
    t.orders.create.mockResolvedValueOnce(placed(300, 0, OTHER_ORDER_ID));
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledWith(TICKER, { subaccount: 9 });
    expect(t.orders.create.mock.calls[1]![0]).toMatchObject({ subaccount: 9 });
    expect(t.orders.setCrossExitTrigger).toHaveBeenLastCalledWith(
      { ticker: TICKER, kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null },
      { subaccount: 9 },
    );
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });
});

describe('a system fill leaving the position open', () => {
  const SYSTEM_LINE = "perps gateway: a system fill left the position open; setting the market's stop again";
  /** A stop's partial exit: a system fill, not the app's, leaving 2 contracts. */
  const partial = (o: Partial<MarginFill> = {}): MarginFill => fillOf({ ...CLOSING_FILL, count: 100, postPosition: 200, ...o });

  it("in the app's own subaccount: the market's stop is set again", async () => {
    const t = setup();
    await restingEntry(t);
    t.pos.after.mockResolvedValue([position({ subaccount: 7 })]);
    t.gw.onFill(fillOf({ count: 300, subaccount: 7, postPosition: 300 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    t.gw.onFill(partial({ subaccount: 7 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).toHaveBeenLastCalledWith({ ticker: TICKER, ...REST.stop }, ACCOUNT);
    expect(t.logs).toContain(SYSTEM_LINE);
  });

  it("before any fill of the app's named its subaccount: one in the subaccount its entries name sets it again; one in another, or none named, sets nothing", async () => {
    const t = setup();
    await t.gw.place(TAKE); // filled from the create's answer
    await flush();
    t.gw.onFill(partial({ subaccount: 8 }));
    t.gw.onFill(partial({ tradeId: 'TRADE-x' }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.logs).not.toContain(SYSTEM_LINE);
    t.gw.onFill(partial({ tradeId: 'TRADE-y', subaccount: SUB }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).toHaveBeenLastCalledWith({ ticker: TICKER, ...TAKE.stop }, ACCOUNT);
    expect(t.logs).toContain(SYSTEM_LINE);
  });

  it("in another subaccount, or a fill that is not the system's: nothing is set", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ count: 300, subaccount: 7, postPosition: 300 }));
    await flush();
    t.gw.onFill(partial({ subaccount: 8 }));
    t.gw.onFill(partial({ subaccount: 7, orderSource: 'user', orderId: 'ORDER-hand' }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.logs).not.toContain(SYSTEM_LINE);
  });
});

describe("after an app fill landed outside its subaccount, the app's own is still the subaccount its entries name (decision 50)", () => {
  const SYSTEM_LINE = "perps gateway: a system fill left the position open; setting the market's stop again";
  const CLOSE_KEY = 'CLOSE-KEY-in';
  /** A fill that is not the app's: a hand order's, or another app's. */
  const handFill = (o: Partial<MarginFill>): MarginFill => fillOf({ tradeId: 'TRADE-hand', orderId: 'ORDER-hand', clientOrderId: undefined, ...o });
  /**
   * The entry's first fill lands in the app's subaccount (2 there) and its stop is set; a later fill of it lands in the primary account (0),
   * the app's 1 beside another's 2 there: the feed names 0 on the app's latest fill, and the alert and the close at once come.
   */
  async function inThenOutside(t: T): Promise<void> {
    await restingEntry(t);
    t.gw.onFill(fillOf({ count: 200, subaccount: SUB, postPosition: 200 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', count: 100, subaccount: 0, postPosition: 300 }));
    await flush();
    expect(t.gw.subaccountOf(TICKER)).toBe(0);
    expect(t.alert).toHaveBeenCalledWith('outside-subaccount');
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'outside-subaccount');
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.gw.knownPosition(TICKER)).toBe(300);
  }

  it("a system fill in the app's subaccount leaving the position open sets the market's stop again there, and moves the known position", async () => {
    const t = setup();
    await inThenOutside(t);
    // The app's stop's partial exit in its subaccount: 1 left there.
    t.gw.onFill(fillOf({ ...CLOSING_FILL, tradeId: 'TRADE-c', count: 100, subaccount: SUB, postPosition: 100 }));
    await flush();
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.orders.setCrossExitTrigger).toHaveBeenLastCalledWith({ ticker: TICKER, ...REST.stop }, ACCOUNT);
    expect(t.logs).toContain(SYSTEM_LINE);
    expect(t.gw.knownPosition(TICKER)).toBe(100);
    expect(t.closeAtOnce).toHaveBeenCalledTimes(1);
  });

  it('a hand fill in the outside subaccount leaving a position there moves nothing of the known position', async () => {
    const t = setup();
    await inThenOutside(t);
    t.gw.onFill(handFill({ count: 200, subaccount: 0, postPosition: 500 }));
    await flush();
    expect(t.gw.knownPosition(TICKER)).toBe(300);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it('a hand fill in the outside subaccount leaving it flat neither ends the wait nor clears the known position', async () => {
    const t = setup();
    await inThenOutside(t);
    t.gw.onFill(handFill({ side: 'ask', count: 300, subaccount: 0, postPosition: 0 }));
    await flush();
    expect(t.gw.knownPosition(TICKER)).toBe(300);
  });

  it("a close order's fill in the app's subaccount is named: the feed's position there is the known one, not the known one moved by the fill", async () => {
    const t = setup();
    await inThenOutside(t);
    t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
    t.gw.onFill(fillOf({ tradeId: 'TRADE-close', orderId: 'ORDER-close', clientOrderId: CLOSE_KEY, isTaker: true, side: 'ask', count: 100, subaccount: SUB, postPosition: 100 }));
    await flush();
    expect(t.gw.knownPosition(TICKER)).toBe(100);
  });
});

describe('the feed dropping: what it may have missed', () => {
  it("marks every market reopened and forgets the subaccount hint: the next fill's stop is set with no re-check read, and its subaccount read", async () => {
    const t = setup();
    await restingEntry(t);
    t.gw.onFill(fillOf({ subaccount: SUB })); // the first fill: set, the hint used
    await flush();
    t.gw.onFill(fillOf({ tradeId: 'TRADE-b', subaccount: SUB, postPosition: 200 })); // a later one: re-checked; the hint again
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pos.after).not.toHaveBeenCalled();
    t.gw.onFeedState(false);
    await flush();
    t.gw.onOrderUpdate(updateOf({ fillCount: 200, remainingCount: 100 }));
    await flush();
    expect(t.orders.getCrossExitTriggers).toHaveBeenCalledTimes(1);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(2);
    expect(t.pos.after).toHaveBeenCalledTimes(1);
  });
});

describe('an order Kalshi answers not found', () => {
  const NOT_FOUND: MarginOrderRead = { kind: 'not-found' };
  const GONE = 'perps gateway: an entry Kalshi no longer finds is no longer counted';

  it.each([
    { name: 'its client order ID', found: order({ orderId: 'ORDER-renamed', fillCount: 100, remainingCount: 200 }) },
    { name: 'its order ID (no client order ID given)', found: order({ clientOrderId: '', fillCount: 100, remainingCount: 200 }) },
  ])("a watch read answering not-found reads the market's orders, and learns from the order found by $name", async ({ found }) => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockResolvedValueOnce(NOT_FOUND);
    t.orders.getOrders.mockResolvedValueOnce(ordersRead([order({ orderId: 'ORDER-hand', clientOrderId: 'SOMEONE-ELSE' }), found]));
    await t.fire(WATCH_MS);
    expect(t.orders.getOrders).toHaveBeenCalledWith(LOOKUP_QUERY);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
  });

  it("not found by either read for LOOKUP_TRIES watches in a row: no longer counted (a line says so), and no longer watched", async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockResolvedValue(NOT_FOUND);
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    expect(t.logs).not.toContain(GONE);
    // Still counted: with a hand order the read shows, another resting entry would be the third.
    t.reads.resting.mockResolvedValueOnce([restingOrder()]);
    expect(await t.gw.place(REST)).toEqual(refused('too-many-resting'));
    await t.fire(WATCH_MS);
    expect(t.logs).toContain(GONE);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
    t.reads.resting.mockResolvedValueOnce([restingOrder()]);
    t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed' });
  });

  it('a read that finds it in between starts the count again', async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockResolvedValue(NOT_FOUND);
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    t.orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order() });
    await t.fire(WATCH_MS);
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    expect(t.logs).not.toContain(GONE);
    expect(t.pending(WATCH_MS)).toHaveLength(1);
    await t.fire(WATCH_MS);
    expect(t.logs).toContain(GONE);
  });

  it("the read after a cancel answering not-found reads the market's orders too: a fill found there gets its stop", async () => {
    const t = setup();
    await restingEntry(t);
    t.orders.getOrder.mockResolvedValue(NOT_FOUND);
    t.orders.getOrders.mockResolvedValue(ordersRead([order({ fillCount: 300, remainingCount: 0 })]));
    t.gw.onFeedState(false);
    await flush();
    expect(t.orders.getOrders).toHaveBeenCalledWith(LOOKUP_QUERY);
    expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(t.pending(WATCH_MS)).toHaveLength(0);
  });
});

describe('the third review: an unknown outcome closed, the resting top-up, and stop() before an add', () => {
  it("an entry whose lookups gave up is marked when its market's position closes: found later by the feed, it is cancelled", async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
    await t.gw.place(REST);
    await flush();
    for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
    expect(t.logs).toContain('perps gateway: an entry of unknown outcome was not found; it is no longer looked for');
    t.gw.onFill(fillOf(CLOSING_FILL));
    t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY }));
    await flush();
    expect(t.orders.cancel).toHaveBeenCalledWith(OTHER_ORDER_ID, { priority: 'cancel', subaccount: SUB });
    expect(t.logs).toContain('perps gateway: a resting entry was cancelled (its position closed); reading it');
  });

  it('an app order the read shows with less resting than the app knows is raised in place: one order, not two', async () => {
    const t = setup();
    await restingEntry(t); // 3 rest; the read shows 1 of them
    t.reads.resting.mockResolvedValueOnce([restingOrder({ price: 6_041_900, remaining: 100, orderId: ORDER_ID })]);
    t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
    expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed' });
  });

  it('...and raised to what the app knows rests, for the notional', async () => {
    const t = setup();
    t.orders.create.mockResolvedValueOnce(placed(0, 2000));
    await t.gw.place({ ...REST, count: 2000 });
    await flush();
    // The read shows 1 of the 20: counted at 20, 3 held and 5 more are over $150.
    t.reads.resting.mockResolvedValueOnce([restingOrder({ price: 6_041_900, remaining: 100, orderId: ORDER_ID })]);
    expect(await t.gw.place({ ...TAKE, count: 500 })).toEqual(refused('over-notional'));
  });

  it("stop() during an add's reads: no trigger read after it, refused stopped", async () => {
    const t = setup();
    t.pos.before.mockResolvedValue([position()]);
    const held = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(held.promise);
    const run = t.start(TAKE);
    await flush();
    t.gw.stop();
    held.resolve(MARKET);
    await flush();
    expect(run.result()).toEqual(refused('stopped'));
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    expectNothingSent(t);
  });
});

describe("a close under way (the closes' part, 5d-2; decisions 37 and 45)", () => {
  const CLOSING_LINE = 'perps gateway: an entry was refused (closing)';
  const CLOSING_CANCELLED = 'perps gateway: a resting entry was cancelled (a close is under way); reading it';
  const CLOSING_NOT_CANCELLED = 'perps gateway: a resting entry could not be cancelled (a close is under way); its watch goes on';
  const GONE: MarginOrderRead = { kind: 'ok', order: order({ fillCount: 0, remainingCount: 0 }) };
  /** The closes' part's look: a close runs in the markets given. */
  const closingIn = (...tickers: string[]): Mock<(ticker: string) => boolean> => vi.fn((ticker: string): boolean => tickers.includes(ticker));

  describe('entries refused while a close runs in their market (decision 45)', () => {
    it.each([
      { name: 'a close running in the market', look: (): boolean => true },
      { name: "the look's answer not a plain false", look: (): boolean => notPlain(undefined) },
      { name: "the look's answer the text false", look: (): boolean => notPlain('false') },
      { name: 'the look throwing', look: (): boolean => boom() },
    ])('$name: an entry is refused closing at the checks, with nothing read or sent', async ({ look }) => {
      const closing = vi.fn((_ticker: string): boolean => look());
      const t = setup({ closing });
      expect(await t.gw.place(REST)).toEqual(refused('closing'));
      expect(closing).toHaveBeenCalledWith(TICKER);
      expectNothingRead(t);
      expectNothingSent(t);
      expect(t.alarm.note).not.toHaveBeenCalled();
      expect(t.logs).toEqual([CLOSING_LINE]);
    });

    it('the checks come first (a lock refuses locked, an intent that is not one bad-intent), then the close', async () => {
      const closing = closingIn(TICKER);
      const t = setup({ closing });
      t.tradingLocked.mockReturnValueOnce(true);
      expect(await t.gw.place(TAKE)).toEqual(refused('locked'));
      expect(await t.gw.place(null as unknown as PerpEntryIntent)).toEqual(refused('bad-intent'));
      expect(closing).not.toHaveBeenCalled();
      expect(await t.gw.place(TAKE)).toEqual(refused('closing'));
    });

    it("a close in another market refuses nothing here: the look is asked for the intent's market", async () => {
      const closing = closingIn('KXETHPERP');
      const t = setup({ closing });
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
      expect(closing).toHaveBeenCalledWith(TICKER);
      expect(closing).not.toHaveBeenCalledWith('KXETHPERP');
    });

    it('once the close ends, entries go again', async () => {
      const closing = closingIn(TICKER);
      const t = setup({ closing });
      expect(await t.gw.place(TAKE)).toEqual(refused('closing'));
      closing.mockReturnValue(false);
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    });

    it.each([
      { name: 'a take, a close starting', intent: TAKE, flip: (c: Mock<(ticker: string) => boolean>): unknown => c.mockReturnValue(true) },
      { name: 'a resting entry, a close starting', intent: REST, flip: (c: Mock<(ticker: string) => boolean>): unknown => c.mockReturnValue(true) },
      { name: 'a take, the look throwing', intent: TAKE, flip: (c: Mock<(ticker: string) => boolean>): unknown => c.mockImplementation(boom) },
    ])('$name during the reads: refused closing at the looks again, nothing sent', async ({ intent, flip }) => {
      const closing = closingIn();
      const t = setup({ closing });
      const held = deferred<PerpMarketView>();
      t.reads.market.mockReturnValueOnce(held.promise);
      const run = t.start(intent);
      await flush();
      expect(t.reads.settledFunds).toHaveBeenCalledTimes(1);
      flip(closing);
      held.resolve(MARKET);
      await flush();
      expect(run.result()).toEqual(refused('closing'));
      expectNothingSent(t);
      expect(t.logs).toEqual([CLOSING_LINE]);
    });

    it("the create's own last look (mayStillSend) is false while a close runs in the entry's market, or the look throws; not for another market's", async () => {
      const closing = closingIn();
      const t = setup({ closing });
      let look: (() => boolean) | undefined;
      t.orders.create.mockImplementationOnce(async (_r, o) => {
        look = o?.mayStillSend;
        return placed(0, 300);
      });
      await t.gw.place(REST);
      expect(look).toBeTypeOf('function');
      const may = look as () => boolean;
      expect(may()).toBe(true);
      closing.mockImplementation((ticker) => ticker === 'KXETHPERP');
      expect(may()).toBe(true);
      closing.mockImplementation((ticker) => ticker === TICKER);
      expect(may()).toBe(false);
      closing.mockImplementation(boom);
      expect(may()).toBe(false);
      closing.mockImplementation(() => notPlain(null));
      expect(may()).toBe(false);
      closing.mockImplementation(() => false);
      expect(may()).toBe(true);
    });
  });

  describe("cancelEntriesIn: a close's resting entries cancelled first (decision 37)", () => {
    it("cancels the market's resting entries at cancel priority, says a close is under way, reads each back, and resolves only after the read", async () => {
      const t = setup();
      await restingEntry(t);
      const read = deferred<MarginOrderRead>();
      t.orders.getOrder.mockReturnValueOnce(read.promise);
      let done = false;
      void t.gw.cancelEntriesIn(TICKER).then(() => {
        done = true;
      });
      await flush();
      expect(t.orders.cancel).toHaveBeenCalledTimes(1);
      expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
      expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
      expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
      expect(t.logs).toContain(CLOSING_CANCELLED);
      expect(done).toBe(false);
      read.resolve(GONE);
      await flush();
      expect(done).toBe(true);
      // The read showed nothing resting: the entry ended, its watch with it.
      expect(t.pending(WATCH_MS)).toHaveLength(0);
      expect(t.orders.setCrossExitTrigger).not.toHaveBeenCalled();
    });

    it('resolves only after the cancel answers', async () => {
      const t = setup();
      await restingEntry(t);
      const cancel = deferred<MarginCancelOutcome>();
      t.orders.cancel.mockReturnValueOnce(cancel.promise);
      t.orders.getOrder.mockResolvedValue(GONE);
      let done = false;
      void t.gw.cancelEntriesIn(TICKER).then(() => {
        done = true;
      });
      await flush();
      expect(done).toBe(false);
      expect(t.orders.getOrder).not.toHaveBeenCalled();
      cancel.resolve({ kind: 'canceled', reducedBy: 300 });
      await flush();
      expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
      expect(done).toBe(true);
    });

    it("the read after the cancel learns a fill the feed hasn't shown: its stop goes on", async () => {
      const t = setup();
      await restingEntry(t);
      t.orders.cancel.mockResolvedValueOnce({ kind: 'canceled', reducedBy: 200 });
      t.orders.getOrder.mockResolvedValueOnce({ kind: 'ok', order: order({ fillCount: 100, remainingCount: 0 }) });
      await t.gw.cancelEntriesIn(TICKER);
      await flush();
      expect(t.orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
      expect(t.pending(WATCH_MS)).toHaveLength(0);
    });

    it("another market's entries, an entry that ended and a take filled whole are not cancelled; with none to cancel it resolves at once", async () => {
      const t = setup();
      await restingEntry(t);
      await t.gw.cancelEntriesIn('KXETHPERP');
      expect(t.orders.cancel).not.toHaveBeenCalled();
      t.gw.onOrderUpdate(updateOf({ fillCount: 0, remainingCount: 0 }));
      await t.gw.cancelEntriesIn(TICKER);
      expect(t.orders.cancel).not.toHaveBeenCalled();
      const u = setup();
      expect(await u.gw.place(TAKE)).toMatchObject({ kind: 'placed', resting: 0 });
      await flush();
      await u.gw.cancelEntriesIn(TICKER);
      expect(u.orders.cancel).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'refused by Kalshi', answer: { kind: 'refused', status: 400, code: 'other' } },
      { name: 'of unknown outcome', answer: { kind: 'unknown' } },
    ] as { name: string; answer: MarginCancelOutcome }[])('a cancel answered $name: a line says so, it is still read, it resolves, and the entry stays watched', async ({ answer }) => {
      const t = setup();
      await restingEntry(t);
      t.orders.cancel.mockResolvedValueOnce(answer);
      await t.gw.cancelEntriesIn(TICKER);
      expect(t.logs).toContain(CLOSING_NOT_CANCELLED);
      expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
      expect(t.pending(WATCH_MS)).toHaveLength(1);
    });

    it.each([
      { name: 'rejects', cancel: (): Promise<MarginCancelOutcome> => Promise.reject(new Error('boom')) },
      { name: 'throws', cancel: (): Promise<MarginCancelOutcome> => boom() },
    ])('a cancel that $name: a line says so, it resolves (never rejects), and the entry stays watched, unread', async ({ cancel }) => {
      const t = setup();
      await restingEntry(t);
      t.orders.cancel.mockImplementationOnce(cancel);
      await expect(t.gw.cancelEntriesIn(TICKER)).resolves.toBeUndefined();
      expect(t.logs).toContain(CLOSING_NOT_CANCELLED);
      expect(t.orders.getOrder).not.toHaveBeenCalled();
      expect(t.pending(WATCH_MS)).toHaveLength(1);
    });

    it('a read after the cancel that never answers ends at READ_DEADLINE_MS, and it resolves then', async () => {
      const t = setup();
      await restingEntry(t);
      t.orders.getOrder.mockReturnValueOnce(never());
      let done = false;
      void t.gw.cancelEntriesIn(TICKER).then(() => {
        done = true;
      });
      await flush();
      expect(t.orders.getOrder).toHaveBeenCalledTimes(1);
      expect(done).toBe(false);
      await t.fire(READ_DEADLINE_MS);
      expect(done).toBe(true);
    });

    it('an entry whose create is in flight: nothing to cancel yet, it resolves; once placed resting, the entry is cancelled, then read', async () => {
      const t = setup();
      const create = deferred<MarginCreateOutcome>();
      t.orders.create.mockReturnValueOnce(create.promise);
      const run = t.start(REST);
      await flush();
      expect(t.orders.create).toHaveBeenCalledTimes(1);
      await t.gw.cancelEntriesIn(TICKER);
      expect(t.orders.cancel).not.toHaveBeenCalled(); // no order ID yet
      t.orders.getOrder.mockResolvedValue(GONE);
      create.resolve(placed(0, 300));
      await flush();
      expect(run.result()).toMatchObject({ kind: 'placed', resting: 300 });
      expect(t.orders.cancel).toHaveBeenCalledTimes(1);
      expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
      expect(t.orders.getOrder).toHaveBeenCalledWith(ORDER_ID);
    });

    it('an entry of unknown outcome being looked up is cancelled once a lookup finds it resting', async () => {
      const t = setup();
      t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
      expect(await t.gw.place(REST)).toMatchObject({ kind: 'unknown' });
      await flush();
      await t.gw.cancelEntriesIn(TICKER);
      expect(t.orders.cancel).not.toHaveBeenCalled();
      t.orders.getOrders.mockResolvedValue(ordersRead([order()]));
      await t.fire(WATCH_MS);
      expect(t.orders.cancel).toHaveBeenCalledTimes(1);
      expect(t.orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
    });

    it('an entry whose lookups gave up is cancelled when the feed finds it later', async () => {
      const t = setup();
      t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
      await t.gw.place(REST);
      await flush();
      for (let i = 1; i < LOOKUP_TRIES; i++) await t.fire(WATCH_MS);
      expect(t.logs).toContain('perps gateway: an entry of unknown outcome was not found; it is no longer looked for');
      await t.gw.cancelEntriesIn(TICKER);
      expect(t.orders.cancel).not.toHaveBeenCalled();
      t.gw.onOrderUpdate(updateOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY }));
      await flush();
      expect(t.orders.cancel).toHaveBeenCalledWith(OTHER_ORDER_ID, { priority: 'cancel', subaccount: SUB });
    });

    it('an entry known only from a feed fill (what rests not read yet) is cancelled too', async () => {
      const t = setup();
      t.orders.create.mockResolvedValueOnce({ kind: 'unknown' });
      await t.gw.place(REST);
      await flush();
      t.gw.onFill(fillOf({ orderId: OTHER_ORDER_ID, clientOrderId: KEY, count: 100, postPosition: 100 }));
      await flush();
      await t.gw.cancelEntriesIn(TICKER);
      expect(t.orders.cancel).toHaveBeenCalledTimes(1);
      expect(t.orders.cancel).toHaveBeenCalledWith(OTHER_ORDER_ID, { priority: 'cancel', subaccount: SUB });
      expect(t.logs).toContain(CLOSING_CANCELLED);
    });

    it('after stop() it does nothing, and resolves', async () => {
      const t = setup();
      await restingEntry(t);
      t.gw.stop();
      await expect(t.gw.cancelEntriesIn(TICKER)).resolves.toBeUndefined();
      expect(t.orders.cancel).not.toHaveBeenCalled();
    });
  });

  describe("subaccountOf: the app's own subaccount in a market, for a close (decision 45)", () => {
    it("undefined before any fill names one; then the subaccount the feed named on an app entry's fill, for its market only", async () => {
      const t = setup();
      expect(t.gw.subaccountOf(TICKER)).toBeUndefined();
      await restingEntry(t);
      expect(t.gw.subaccountOf(TICKER)).toBeUndefined();
      t.gw.onFill(fillOf({ subaccount: 7 }));
      await flush();
      expect(t.gw.subaccountOf(TICKER)).toBe(7);
      expect(t.gw.subaccountOf('KXETHPERP')).toBeUndefined();
    });

    it("a fill from the create's answer names none", async () => {
      const t = setup();
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', filled: 300 });
      await flush();
      expect(t.gw.subaccountOf(TICKER)).toBeUndefined();
    });

    it("a fill that is not the app's names nothing; an app fill with none, or one that isn't a whole number, keeps it; an app fill naming another (0 too) replaces it", async () => {
      const t = setup();
      await restingEntry(t);
      t.gw.onFill(fillOf({ orderId: 'ORDER-hand', clientOrderId: undefined, subaccount: 8, postPosition: 50 }));
      await flush();
      expect(t.gw.subaccountOf(TICKER)).toBeUndefined();
      t.gw.onFill(fillOf({ subaccount: 7 }));
      await flush();
      t.gw.onFill(fillOf({ orderId: 'ORDER-hand', clientOrderId: undefined, subaccount: 8, postPosition: 50 }));
      t.gw.onFill(fillOf({ tradeId: 'TRADE-b', postPosition: 200 }));
      t.gw.onFill(fillOf({ tradeId: 'TRADE-c', subaccount: 1.5, postPosition: 300 }));
      await flush();
      expect(t.gw.subaccountOf(TICKER)).toBe(7);
      t.gw.onFill(fillOf({ tradeId: 'TRADE-d', subaccount: 0, postPosition: 300 }));
      await flush();
      expect(t.gw.subaccountOf(TICKER)).toBe(0);
    });
  });

  describe("knownPosition: the market's position as the entry part knows it, for a close (87a)", () => {
    it('undefined before any entry, and for a market with none', async () => {
      const t = setup();
      expect(t.gw.knownPosition(TICKER)).toBeUndefined();
      await t.gw.place(TAKE);
      await flush();
      expect(t.gw.knownPosition('KXETHPERP')).toBeUndefined();
    });

    it('an add: the read it was judged on plus its fill (2 held, 3 taken: 5)', async () => {
      const t = setup();
      t.pos.before.mockResolvedValue([position({ position: 200 })]);
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', filled: 300 });
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(500);
    });

    it("a short's fills count below 0", async () => {
      const t = setup();
      const short: PerpEntryIntent = { ...TAKE, side: 'ask', price: 6_041_600, stop: { kind: 'bracket', stopLossPrice: 6_200_000, takeProfitPrice: 5_800_000 } };
      t.pos.after.mockResolvedValue([position({ position: -300 })]);
      expect(await t.gw.place(short)).toMatchObject({ kind: 'placed', filled: 300 });
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(-300);
    });

    it("a first resting entry with nothing filled knows none; the next entry's judged read becomes it, and the app's later fills add to it", async () => {
      const t = setup();
      await restingEntry(t);
      expect(t.gw.knownPosition(TICKER)).toBeUndefined();
      // The second entry is judged on a read showing 1 held.
      t.pos.after.mockResolvedValue([position({ position: 100 })]);
      t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
      expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed', resting: 300 });
      expect(t.gw.knownPosition(TICKER)).toBe(100);
      // The first entry fills 1, from an order update.
      t.gw.onOrderUpdate(updateOf({ fillCount: 100, remainingCount: 200 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(200);
    });

    it("an app feed fill's position after it replaces it; a fill that is not the app's in another subaccount moves nothing; the position closing in the app's own subaccount makes it 0", async () => {
      const t = setup();
      await restingEntry(t);
      t.gw.onFill(fillOf({ count: 100, subaccount: 7, postPosition: 250 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(250);
      t.gw.onFill(fillOf({ orderId: 'ORDER-hand', clientOrderId: undefined, subaccount: 8, postPosition: 50 }));
      t.gw.onFill(fillOf({ ...CLOSING_FILL, subaccount: 8 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(250);
      t.gw.onFill(fillOf({ ...CLOSING_FILL, subaccount: 7 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(0);
      // The app's own position closed: its next one's subaccount is learned anew.
      expect(t.gw.subaccountOf(TICKER)).toBeUndefined();
    });
  });

  describe("the close's own fills move the known position toward 0, once (93a)", () => {
    const CLOSE_KEY = 'CLOSE-KEY-a';
    /** A fill of the close's order, as the feed reports it (no entry of the app's). */
    const closeFill = (o: Partial<MarginFill>): MarginFill => fillOf({ tradeId: 'TRADE-close', orderId: 'ORDER-close', clientOrderId: CLOSE_KEY, side: 'ask', isTaker: true, ...o });
    /** A take of 3 filled from its create's answer: known 3, no subaccount named. */
    async function held3(t: T): Promise<void> {
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', filled: 300 });
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(300);
    }

    it('the answer moves it by what it filled, once: the same count again moves nothing, a larger one only the rest; never past 0', async () => {
      const t = setup();
      await held3(t);
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.noteCloseFill(CLOSE_KEY, 100);
      expect(t.gw.knownPosition(TICKER)).toBe(200);
      t.gw.noteCloseFill(CLOSE_KEY, 100);
      expect(t.gw.knownPosition(TICKER)).toBe(200);
      t.gw.noteCloseFill(CLOSE_KEY, 150);
      expect(t.gw.knownPosition(TICKER)).toBe(150);
      // Noted again: what was counted stays counted.
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.noteCloseFill(CLOSE_KEY, 150);
      expect(t.gw.knownPosition(TICKER)).toBe(150);
      t.gw.noteCloseOrder(TICKER, 'CLOSE-KEY-b');
      t.gw.noteCloseFill('CLOSE-KEY-b', 500);
      expect(t.gw.knownPosition(TICKER)).toBe(0);
    });

    it("a short's moves up toward 0", async () => {
      const t = setup();
      const short: PerpEntryIntent = { ...TAKE, side: 'ask', price: 6_041_600, stop: { kind: 'bracket', stopLossPrice: 6_200_000, takeProfitPrice: 5_800_000 } };
      t.pos.after.mockResolvedValue([position({ position: -300 })]);
      expect(await t.gw.place(short)).toMatchObject({ kind: 'placed', filled: 300 });
      await flush();
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.noteCloseFill(CLOSE_KEY, 100);
      expect(t.gw.knownPosition(TICKER)).toBe(-200);
    });

    it("an order not noted, a count that isn't a whole number above 0, an empty client order ID or a market with nothing known moves nothing", async () => {
      const t = setup();
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.noteCloseFill(CLOSE_KEY, 100);
      expect(t.gw.knownPosition(TICKER)).toBeUndefined();
      await held3(t);
      t.gw.noteCloseFill('CLOSE-KEY-other', 100);
      for (const n of [Number.NaN, 1.5, -100, 0]) t.gw.noteCloseFill(CLOSE_KEY, n);
      t.gw.noteCloseOrder(TICKER, '');
      t.gw.noteCloseFill('', 100);
      t.gw.noteCloseOrder(7 as unknown as string, 'CLOSE-KEY-c');
      t.gw.noteCloseFill('CLOSE-KEY-c', 100);
      expect(t.gw.knownPosition(TICKER)).toBe(300);
      expect(() => t.gw.noteCloseFill(undefined as unknown as string, 100)).not.toThrow();
    });

    it("with no subaccount named, the feed first: its fill moves it, and the answer after it moves only what the feed didn't report", async () => {
      const t = setup();
      await held3(t);
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.onFill(closeFill({ count: 200, postPosition: 100, subaccount: 9 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(100);
      t.gw.noteCloseFill(CLOSE_KEY, 200);
      expect(t.gw.knownPosition(TICKER)).toBe(100);
      t.gw.noteCloseFill(CLOSE_KEY, 250);
      expect(t.gw.knownPosition(TICKER)).toBe(50);
    });

    // FAILS (a defect of the fix): the feed's path adds the fill to `applied` and moves the known position by its whole count, whatever
    // the answer already moved, so one fill counts twice. Known 0 with 1 still held ends a close early (93a's own defect, in another order).
    it("with no subaccount named, the answer first: the feed's report of the same fill after it moves nothing more", async () => {
      const t = setup();
      await held3(t);
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.noteCloseFill(CLOSE_KEY, 200);
      expect(t.gw.knownPosition(TICKER)).toBe(100);
      t.gw.onFill(closeFill({ count: 200, postPosition: 100, subaccount: 9 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(100);
    });

    it.each([
      { name: 'the feed first', answerFirst: false },
      { name: 'the answer first', answerFirst: true },
    ])("in the named subaccount ($name): the feed's position after the fill sets it, and nothing counts twice", async ({ answerFirst }) => {
      const t = setup();
      await restingEntry(t);
      t.pos.after.mockResolvedValue([position({ subaccount: 7 })]);
      t.gw.onFill(fillOf({ count: 300, subaccount: 7, postPosition: 300 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(300);
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      if (answerFirst) t.gw.noteCloseFill(CLOSE_KEY, 200);
      t.gw.onFill(closeFill({ count: 200, postPosition: 100, subaccount: 7 }));
      await flush();
      if (!answerFirst) t.gw.noteCloseFill(CLOSE_KEY, 200);
      expect(t.gw.knownPosition(TICKER)).toBe(100);
    });

    it('the wait after a fill follows it down: an entry goes once a read shows what is left', async () => {
      const t = setup();
      await held3(t);
      t.pos.after.mockResolvedValue([position({ position: 100 })]);
      expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.noteCloseFill(CLOSE_KEY, 200);
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    });

    it.each([
      { name: 'no subaccount named (the fill names another)', named: false },
      { name: 'the named subaccount', named: true },
    ])("a close order's fill leaving 0 is the app's own ($name): the wait ends, known 0, and the subaccount is learned anew", async ({ named }) => {
      const t = setup();
      if (named) {
        await restingEntry(t);
        t.pos.after.mockResolvedValue([position({ subaccount: 7 })]);
        t.gw.onFill(fillOf({ count: 300, subaccount: 7, postPosition: 300 }));
        await flush();
        t.gw.onOrderUpdate(updateOf({ fillCount: 300, remainingCount: 0 }));
        await flush();
        expect(t.gw.subaccountOf(TICKER)).toBe(7);
      } else {
        await held3(t);
      }
      t.pos.after.mockResolvedValue([]);
      expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
      t.gw.noteCloseOrder(TICKER, CLOSE_KEY);
      t.gw.onFill(closeFill({ count: 300, postPosition: 0, subaccount: named ? 7 : 9 }));
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(0);
      expect(t.gw.subaccountOf(TICKER)).toBeUndefined();
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    });
  });

  describe("the app's own positions only (the reviews of 5d-2): not a hand position", () => {
    it("the read an entry is judged on counts only the app's subaccount's position, not another subaccount's (2 held, 3 taken: 5, not 10)", async () => {
      const t = setup();
      const hand = position({ subaccount: 8, position: 500 });
      t.pos.before.mockResolvedValue([hand, position({ position: 200 })]);
      t.pos.after.mockResolvedValue([hand, position({ position: 500 })]);
      expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed', filled: 300 });
      await flush();
      expect(t.gw.knownPosition(TICKER)).toBe(500);
      // The next entry is judged on a read showing the 5 and another subaccount's 5: 5 known.
      t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
      expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed', resting: 300 });
      expect(t.gw.knownPosition(TICKER)).toBe(500);
    });

    it("with a subaccount named by the feed, only its position counts, not another's", async () => {
      const t = setup();
      await restingEntry(t);
      t.pos.after.mockResolvedValue([position({ position: 100 })]);
      t.gw.onFill(fillOf({ count: 100, subaccount: SUB, postPosition: 100 }));
      await flush();
      t.pos.after.mockResolvedValue([position({ position: 100 }), position({ subaccount: 2, position: 400 })]);
      t.orders.create.mockResolvedValueOnce(placed(0, 300, OTHER_ORDER_ID));
      expect(await t.gw.place(REST)).toMatchObject({ kind: 'placed', resting: 300 });
      expect(t.gw.knownPosition(TICKER)).toBe(100);
    });
  });
});

describe('the start-up (decision 39; perps/start-up.ts, step 5d-3): no entry until it is done', () => {
  it('left out, the start-up counts as done: entries go', async () => {
    const t = setup();
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    await restingEntry(setup());
  });

  it('done: a take and a resting entry go, and it is asked', async () => {
    const startedUp = vi.fn((): boolean => true);
    const t = setup({ startedUp });
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'placed' });
    expect(startedUp).toHaveBeenCalled();
    await restingEntry(setup({ startedUp }));
  });

  const NOT_STARTED: { name: string; startedUp: () => boolean; intent?: PerpEntryIntent }[] = [
    { name: 'not done yet', startedUp: () => false },
    { name: 'not done yet, a resting entry', startedUp: () => false, intent: REST },
    { name: 'an answer not a plain true (text)', startedUp: () => notPlain('true') },
    { name: 'an answer not a plain true (1)', startedUp: () => notPlain(1) },
    { name: 'an answer not a plain true (undefined)', startedUp: () => notPlain(undefined) },
    { name: 'a look that throws', startedUp: boom },
  ];

  it.each(NOT_STARTED)('$name: refused starting, with nothing read or sent', async ({ startedUp, intent }) => {
    const t = setup({ startedUp });
    expect(await t.gw.place(intent ?? TAKE)).toEqual(refused('starting'));
    expectNothingRead(t);
    expectNothingSent(t);
    expect(t.alarm.note).not.toHaveBeenCalled();
    expect(t.logs).toEqual(['perps gateway: an entry was refused (starting)']);
  });

  it('is looked at after the lock and the group, and before the feed', async () => {
    let started = false;
    const t = setup({ startedUp: () => started });
    t.tradingLocked.mockReturnValue(true);
    t.groupId.mockReturnValue(undefined);
    t.feedLive.mockReturnValue(false);
    const word = async (): Promise<string> => {
      const r = await t.gw.place(REST);
      return r.kind === 'refused' ? r.reason : r.kind;
    };
    expect(await word()).toBe('locked');
    t.tradingLocked.mockReturnValue(false);
    expect(await word()).toBe('no-order-group');
    t.groupId.mockReturnValue(GROUP);
    expect(await word()).toBe('starting');
    started = true;
    expect(await word()).toBe('feed-not-live');
    t.feedLive.mockReturnValue(true);
    expect(await word()).toBe('placed');
  });

  it('is looked at before the settling', async () => {
    let started = true;
    const t = setup({ startedUp: () => started });
    await restingEntry(t);
    t.orders.setCrossExitTrigger.mockReturnValueOnce(never());
    t.gw.onFill(fillOf());
    started = false;
    expect(await t.gw.place(TAKE)).toEqual(refused('starting'));
    started = true;
    expect(await t.gw.place(TAKE)).toEqual(refused('settling'));
  });

  it('turning not done during the reads: refused starting at the looks again, nothing sent', async () => {
    let started = true;
    const t = setup({ startedUp: () => started });
    const held = deferred<PerpMarketView>();
    t.reads.market.mockReturnValueOnce(held.promise);
    const run = t.start(TAKE);
    await flush();
    expect(t.reads.settledFunds).toHaveBeenCalledTimes(1);
    started = false;
    held.resolve(MARKET);
    await flush();
    expect(run.result()).toEqual(refused('starting'));
    expectNothingSent(t);
  });

  it("the create's own last look (mayStillSend) is false while it isn't done, or its look throws", async () => {
    let answer: () => boolean = () => true;
    const t = setup({ startedUp: () => answer() });
    let look: (() => boolean) | undefined;
    t.orders.create.mockImplementationOnce(async (_r, o) => {
      look = o?.mayStillSend;
      return placed(0, 300);
    });
    await t.gw.place(REST);
    expect(look).toBeTypeOf('function');
    const may = look as () => boolean;
    expect(may()).toBe(true);
    for (const off of [() => false, () => notPlain('true'), boom]) {
      answer = off;
      expect(may()).toBe(false);
      answer = () => true;
      expect(may()).toBe(true);
    }
  });
});

describe("after a press (decision 52's 144a) and a refusal passed on (150a)", () => {
  const AFTER = "perps gateway: a press ended; the open positions' stops are read";
  const AGAIN = "perps gateway: the market's stop isn't active after a press; setting it again";
  /** A take whose position the feed reported open, with its stop set and active. */
  async function heldPosition(t: T): Promise<void> {
    await t.gw.place(TAKE);
    t.gw.onFill(fillOf({ count: 300, subaccount: SUB, postPosition: 300, isTaker: true }));
    await t.drain();
    expect(t.gw.knownPosition(TICKER)).toBe(300);
  }

  it("an open position whose stop is active as sent: one read, nothing set again", async () => {
    const t = setup();
    await heldPosition(t);
    const sets = t.orders.setCrossExitTrigger.mock.calls.length;
    const reads = t.orders.getCrossExitTriggers.mock.calls.length;
    t.gw.afterPress();
    await t.drain();
    expect(t.logs).toContain(AFTER);
    expect(t.orders.getCrossExitTriggers.mock.calls.length).toBe(reads + 1);
    expect(t.orders.setCrossExitTrigger.mock.calls.length).toBe(sets);
    expect(t.logs).not.toContain(AGAIN);
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it('a stop the press took away (the read shows none): set again at the price the gateway holds, in the subaccount', async () => {
    const t = setup();
    await heldPosition(t);
    const sets = t.orders.setCrossExitTrigger.mock.calls.length;
    t.orders.getCrossExitTriggers.mockResolvedValueOnce(triggersRead([]));
    t.gw.afterPress();
    await t.drain();
    expect(t.logs).toContain(AGAIN);
    expect(t.orders.setCrossExitTrigger.mock.calls.length).toBe(sets + 1);
    const [request, q] = t.orders.setCrossExitTrigger.mock.calls.at(-1)!;
    expect(request).toMatchObject({ ticker: TICKER, kind: 'bracket', stopLossPrice: 5_900_000 });
    expect(q).toEqual({ subaccount: SUB });
    expect(t.closeAtOnce).not.toHaveBeenCalled();
  });

  it('a stop that then cannot be set: the position is closed at once, as at a fill', async () => {
    const t = setup();
    await heldPosition(t);
    t.orders.getCrossExitTriggers.mockResolvedValueOnce(triggersRead([]));
    t.orders.setCrossExitTrigger.mockResolvedValue({ kind: 'refused', status: 400, code: 'stop_loss_already_breached' });
    t.gw.afterPress();
    await t.drain();
    expect(t.closeAtOnce).toHaveBeenCalledWith(TICKER, 'stop-refused');
  });

  it("with Kalshi's open markets given (154a): only those it holds a stop for are read; it answers the others; a market Kalshi shows flat isn't set", async () => {
    const t = setup();
    await heldPosition(t);
    const reads = t.orders.getCrossExitTriggers.mock.calls.length;
    expect(t.gw.afterPress([TICKER, 'KXETHPERP'])).toEqual(['KXETHPERP']);
    await t.drain();
    expect(t.closeAtOnce).not.toHaveBeenCalled(); // the market it holds no stop for is the side's to check
    expect(t.orders.getCrossExitTriggers.mock.calls.length).toBe(reads + 1);
    expect(t.orders.getCrossExitTriggers.mock.calls.at(-1)![0]).toBe(TICKER);
    // Kalshi shows it flat (a stop fired while the feed was down): nothing is read or set, whatever the gateway remembers.
    const sets = t.orders.setCrossExitTrigger.mock.calls.length;
    expect(t.gw.afterPress([])).toEqual([]);
    await t.drain();
    expect(t.orders.getCrossExitTriggers.mock.calls.length).toBe(reads + 1);
    expect(t.orders.setCrossExitTrigger.mock.calls.length).toBe(sets);
  });

  it('no position known: nothing read and no line; after stop(), nothing at all', async () => {
    const t = setup();
    t.gw.afterPress();
    await t.drain();
    expect(t.orders.getCrossExitTriggers).not.toHaveBeenCalled();
    expect(t.logs).not.toContain(AFTER);
    const u = setup();
    await heldPosition(u);
    const reads = u.orders.getCrossExitTriggers.mock.calls.length;
    u.gw.stop();
    u.gw.afterPress();
    await u.drain();
    expect(u.orders.getCrossExitTriggers.mock.calls.length).toBe(reads);
    expect(u.logs).not.toContain(AFTER);
  });

  it("an entry Kalshi refused passes its code on (the keeper trips on its group's limit); the client's own refusal doesn't", async () => {
    const onRefused = vi.fn((_code: string): void => undefined);
    const t = setup({ onRefused });
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'exceeded_order_group_contracts_limit' });
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'not-placed', code: 'exceeded_order_group_contracts_limit' });
    expect(onRefused.mock.calls).toEqual([['exceeded_order_group_contracts_limit']]);
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 0, code: 'no-trading-key' });
    await t.gw.place(TAKE);
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it('a hand-off that throws: a line, and the entry is still answered not placed', async () => {
    const t = setup({
      onRefused: () => {
        throw new Error('keeper');
      },
    });
    t.orders.create.mockResolvedValueOnce({ kind: 'refused', status: 400, code: 'exceeded_order_group_contracts_limit' });
    expect(await t.gw.place(TAKE)).toMatchObject({ kind: 'not-placed' });
    expect(t.logs).toContain('perps gateway: a refusal could not be passed on');
  });
});
