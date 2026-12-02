/**
 * The perps side (side.ts; docs/perps-gateway.md, "For 5e and step 6"; decisions 39, 40, 44 to 47, 49 and 50, the owner's 96a and 100a): a behaviour
 * test for every rule of the wiring. The parts are the real ones, each recorded as it is built (so a test can watch a call reach it, or
 * make it throw); the order client and the reads are fakes, and every timer is fired by hand. Synthetic data only: the market numbers
 * are limits.test.ts's KXBTCPERP.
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
  MarginGroupAccount,
  MarginGroupCreated,
  MarginGroupRead,
  MarginOrderClient,
  MarginOrderRead,
  MarginOrderRequest,
  MarginOrdersRead,
  MarginRefused,
} from '../kalshi/orders-margin';
import type { MarginFill, MarginOrderUpdate } from '../live/private-margin-messages';
import type { PerpsCloser, PerpsCloserOptions } from './closer';
import { STOP_SET_GAP_MS, STOP_SET_TRIES, type PerpsGateway, type PerpsGatewayOptions } from './gateway';
import { PERPS_MARKETS, type PerpEntryIntent, type PerpMarketView, type PerpRestingView } from './limits';
import { MARGIN_GROUP_LIMIT, type MarginGroupKeeper, type MarginGroupKeeperOptions } from './margin-group-keeper';
import type { PerpsAllReads } from './reads';
import { createPerpsSide, type PerpsSideOptions } from './side';
import { ROUND_GAP_FIRST_MS, type PerpsStartUp, type PerpsStartUpOptions } from './start-up';

/** Each part as it was built, with the options it was given. */
const built = vi.hoisted(() => ({
  gateway: [] as { part: unknown; options: unknown }[],
  closer: [] as { part: unknown; options: unknown }[],
  keeper: [] as { part: unknown; options: unknown }[],
  startUp: [] as { part: unknown; options: unknown }[],
}));
/** Parts made to throw at creation: the keeper's start (after it has started, so its group is there) and the start-up's run (before it runs). */
const throwAt = vi.hoisted(() => ({ keeperStart: false, startUpRun: false }));
vi.mock('./gateway', async (importOriginal) => {
  const real = await importOriginal<typeof import('./gateway')>();
  return {
    ...real,
    createPerpsGateway: (o: PerpsGatewayOptions) => {
      const part = real.createPerpsGateway(o);
      built.gateway.push({ part, options: o });
      return part;
    },
  };
});
vi.mock('./closer', async (importOriginal) => {
  const real = await importOriginal<typeof import('./closer')>();
  return {
    ...real,
    createPerpsCloser: (o: PerpsCloserOptions) => {
      const part = real.createPerpsCloser(o);
      built.closer.push({ part, options: o });
      return part;
    },
  };
});
vi.mock('./margin-group-keeper', async (importOriginal) => {
  const real = await importOriginal<typeof import('./margin-group-keeper')>();
  return {
    ...real,
    createMarginGroupKeeper: (o: MarginGroupKeeperOptions) => {
      const part = real.createMarginGroupKeeper(o);
      if (throwAt.keeperStart) {
        const start = part.start.bind(part);
        part.start = () => {
          start();
          throw new Error('boom GROUP-b3a17');
        };
      }
      built.keeper.push({ part, options: o });
      return part;
    },
  };
});
vi.mock('./start-up', async (importOriginal) => {
  const real = await importOriginal<typeof import('./start-up')>();
  return {
    ...real,
    createPerpsStartUp: (o: PerpsStartUpOptions) => {
      const part = real.createPerpsStartUp(o);
      if (throwAt.startUpRun) {
        part.run = () => {
          throw new Error('boom ORDER-7f3a9c11');
        };
      }
      built.startUp.push({ part, options: o });
      return part;
    },
  };
});

const BTC = 'KXBTCPERP';
const ETH = 'KXETHPERP';
// IDs with digits in them: a line holding one fails the no-ID check.
const ORDER_ID = 'ORDER-7f3a9c11';
const ORDER_B = 'ORDER-0d5e6b22';
const HAND = 'ORDER-9a8b7c66';
/** init's held group, and the one the keeper makes. */
const HELD = 'GROUP-b3a17';
const NEW = 'GROUP-c42d9';
const OTHER_GROUP = 'GROUP-e71f3';
const IDS = [ORDER_ID, ORDER_B, HAND, HELD, NEW, OTHER_GROUP];

/** The app's perps subaccount (decisions 49 and 50), and another numbered one (a hand position's). */
const SUB = 5;
const HAND_SUB = 8;

const TAKES_ONLY_LINE = 'perps side: a resting entry is refused; takes only until step 6';

// limits.test.ts's KXBTCPERP: $6.0413 mark, $6.0416 bid, $6.0420 ask, a $0.0001 tick, whole contracts, 1 at least.
const MARKET: PerpMarketView = { ticker: BTC, active: true, tickSize: 100, minimumQuantity: 100, fractional: false, markPrice: 6_041_300, bestBid: 6_041_600, bestAsk: 6_042_000 };
/** 3 contracts long, taken at the ask, the stop-loss at $5.90: within every limit. */
const TAKE: PerpEntryIntent = { ticker: BTC, side: 'bid', count: 300, price: 6_042_000, take: true, stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null } };
/** The same, resting a tick under the ask. */
const REST: PerpEntryIntent = { ...TAKE, take: false, price: 6_041_900 };

/** 3 contracts long on cross margin in the app's subaccount. */
const position = (o: Partial<PerpPosition> = {}): PerpPosition => ({
  subaccount: SUB,
  subaccountType: 'cross',
  ticker: BTC,
  position: 300,
  entryPrice: 6_042_000,
  unrealizedPnl: 0,
  marginUsed: 1_000_000,
  fees: 30_000,
  roe: null,
  isPortfolio: false,
  ...o,
});
/** The trigger Kalshi would hold for a set request, active as sent. */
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
const order = (o: Partial<KalshiMarginOrder> = {}): KalshiMarginOrder => ({
  orderId: ORDER_ID,
  clientOrderId: 'CLIENT-KEY-b81e2',
  ticker: BTC,
  side: 'bid',
  price: 5_990_000,
  fillCount: 0,
  remainingCount: 100,
  lastUpdateReason: '',
  createdMs: null,
  ...o,
});
const page = (orders: KalshiMarginOrder[]): MarginOrdersRead => ({ kind: 'ok', orders, cursor: '', skipped: 0 });
const groupOk = (id: string): MarginGroupRead => ({ kind: 'ok', group: { id, autoCancel: false, contractsLimit: 10_000 } });
const fillOf = (o: Partial<MarginFill> = {}): MarginFill => ({
  tradeId: 'TRADE-a',
  orderId: ORDER_ID,
  clientOrderId: 'CLIENT-KEY-b81e2',
  ticker: BTC,
  isTaker: true,
  side: 'bid',
  tsMs: 0,
  price: 6_042_000,
  count: 300,
  feeCost: 0,
  postPosition: 300,
  orderSource: 'user',
  ...o,
});
const updateOf = (o: Partial<MarginOrderUpdate> = {}): MarginOrderUpdate => ({
  orderId: ORDER_ID,
  clientOrderId: 'CLIENT-KEY-b81e2',
  ticker: BTC,
  side: 'bid',
  price: 6_042_000,
  fillCount: 300,
  remainingCount: 0,
  createdTsMs: null,
  orderSource: 'user',
  ...o,
});

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const boom = (): never => {
  throw new Error('boom ORDER-7f3a9c11 GROUP-b3a17');
};
/** A value that is not the plain answer a look wants, passed where the type says boolean. */
const notPlain = <V>(v: V): boolean => v as unknown as boolean;
/** Every promise chain the fakes start settles within a few turns of the event loop: nothing waits on a real timer. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
};

interface Timer {
  fn: () => void;
  ms: number;
  done: boolean;
}

/** Each test's lines, checked after it: never an ID. */
const linesOfEachTest: string[][] = [];

afterEach(() => {
  for (const logs of linesOfEachTest.splice(0)) {
    for (const line of logs) for (const id of IDS) expect(line).not.toContain(id);
  }
  built.gateway.length = 0;
  built.closer.length = 0;
  built.keeper.length = 0;
  built.startUp.length = 0;
  throwAt.keeperStart = false;
  throwAt.startUpRun = false;
});

type Orders = PerpsSideOptions['orders'];
type FakeOrders = { [K in keyof Orders]: Mock<Orders[K]> };

/**
 * `before` sets the fakes' answers before the side is built (the keeper and the start-up begin at creation); it may also change the
 * options as built (a getter can't go through `over`: the spread would read it).
 */
function setup(over: Partial<PerpsSideOptions> = {}, before: (orders: FakeOrders, options: PerpsSideOptions) => void = () => undefined) {
  const timers: Timer[] = [];
  const logs: string[] = [];
  linesOfEachTest.push(logs);
  const setCrossExitTrigger = vi.fn(
    async (r: ExitTriggerRequest, _q: { subaccount: number }, _o?: { mayStillSend?: () => boolean }): Promise<ExitTriggerSetOutcome> => ({
      kind: 'set',
      trigger: triggerOf(r),
    }),
  );
  /** Each market's resting orders as the start-up reads them. */
  const books: Record<string, KalshiMarginOrder[]> = { [BTC]: [], [ETH]: [] };
  const orders = {
    create: vi.fn(async (r: MarginOrderRequest, _o?: { mayStillSend?: () => boolean }): Promise<MarginCreateOutcome> => ({
      kind: 'placed',
      orderId: ORDER_ID,
      clientOrderId: r.clientOrderId,
      fillCount: r.count,
      remainingCount: 0,
    })),
    getOrder: vi.fn(async (_orderId: string): Promise<MarginOrderRead> => ({ kind: 'ok', order: order() })),
    getOrders: vi.fn(async (q: Parameters<MarginOrderClient['getOrders']>[0]): Promise<MarginOrdersRead> => page(books[q.ticker ?? ''] ?? [])),
    cancel: vi.fn(async (_orderId: string, _q?: { subaccount?: number; priority?: 'cancel' | 'kill' }): Promise<MarginCancelOutcome> => ({
      kind: 'canceled',
      reducedBy: 100,
    })),
    setCrossExitTrigger,
    /** The market's cross stop in the subaccount the last set named. */
    getCrossExitTriggers: vi.fn(async (ticker: string, q: { subaccount: number }, _kind?: ExitTriggerKind): Promise<ExitTriggersRead> => {
      const last = setCrossExitTrigger.mock.calls.at(-1);
      return {
        kind: 'ok',
        triggers: last !== undefined && last[0].ticker === ticker && last[1].subaccount === q.subaccount ? [triggerOf(last[0])] : [],
        skipped: 0,
      };
    }),
    createGroup: vi.fn(async (_limit: number, q?: MarginGroupAccount): Promise<MarginGroupCreated> => ({
      kind: 'created',
      orderGroupId: NEW,
      ...(q?.subaccount === undefined ? {} : { subaccount: q.subaccount }),
    })),
    getGroup: vi.fn(async (id: string, _q?: MarginGroupAccount): Promise<MarginGroupRead> => groupOk(id)),
  };
  /** The app's subaccount's positions: none before the create, the take's after it (on cross, in the app's subaccount). */
  const reads = {
    market: vi.fn(async (_ticker: string): Promise<PerpMarketView> => MARKET),
    closeMarket: vi.fn(async (_ticker: string) => MARKET),
    positions: vi.fn(async (): Promise<PerpPosition[]> => (orders.create.mock.calls.length > 0 ? [position()] : [])),
    /** Every subaccount's positions in one market: none by default. */
    marketPositions: vi.fn(async (_ticker: string): Promise<PerpPosition[]> => []),
    resting: vi.fn(async (): Promise<PerpRestingView[]> => []),
    takerRate: vi.fn(async (_ticker: string): Promise<string | undefined> => '0.0012'),
    dayLoss: vi.fn(async (): Promise<number> => 0),
    settledFunds: vi.fn(async (): Promise<number | null> => 50_000_000),
  };
  const ordersKeyAllows = (over.ordersKeyAllows ?? vi.fn((): boolean => true)) as Mock<() => boolean>;
  const alarm = { on: vi.fn((): boolean => false), note: vi.fn((): void => undefined) };
  const report = vi.fn((_id: string, _replaces?: string): void => undefined);
  const alert = vi.fn((_what: 'outside-subaccount' | 'close-not-filling'): void => undefined);
  const subaccount = vi.fn((): number | undefined => SUB);
  const now = vi.fn((): number => 1_764_590_400_123);
  /** The core's stopping state: a press of the kill switch under way, and its listeners (the keeper's and the side's). */
  const press = { on: false, listeners: [] as ((on: boolean) => void)[] };
  const setPress = (on: boolean): void => {
    press.on = on;
    for (const l of [...press.listeners]) l(on);
  };
  const setTimer = vi.fn((fn: () => void, ms: number): unknown => {
    const t: Timer = { fn, ms, done: false };
    timers.push(t);
    return t;
  });
  const clearTimer = vi.fn((x: unknown): void => {
    if (typeof x === 'object' && x !== null) (x as Timer).done = true;
  });
  const options: PerpsSideOptions = {
    environment: 'production',
    synthetic: false,
    orders: orders as Orders,
    reads: reads as PerpsAllReads,
    stopping: {
      isStopping: vi.fn((): boolean => press.on),
      onChange: vi.fn((l: (on: boolean) => void) => {
        press.listeners.push(l);
        return () => {
          press.listeners = press.listeners.filter((x) => x !== l);
        };
      }),
    },
    tradingLocked: vi.fn((): boolean => false),
    subaccount,
    ordersKeyAllows,
    alarm,
    feedLive: vi.fn((): boolean => true),
    heldGroup: HELD,
    heldUnknown: false,
    report,
    tripped: vi.fn((): void => undefined),
    alert,
    log: (line: string) => logs.push(line),
    now,
    setTimer,
    clearTimer,
    ...over,
  };
  before(orders as unknown as FakeOrders, options);
  const side = createPerpsSide(options);
  /** Fires the live timers armed `ms` apart, once each. */
  const fire = (ms: number): void => {
    for (const t of timers.filter((x) => !x.done && x.ms === ms)) {
      t.done = true;
      t.fn();
    }
  };
  const parts = {
    gateway: built.gateway.at(-1)?.part as PerpsGateway,
    gatewayOptions: built.gateway.at(-1)?.options as PerpsGatewayOptions,
    closer: built.closer.at(-1)?.part as PerpsCloser,
    closerOptions: built.closer.at(-1)?.options as PerpsCloserOptions,
    keeper: built.keeper.at(-1)?.part as MarginGroupKeeper,
    keeperOptions: built.keeper.at(-1)?.options as MarginGroupKeeperOptions,
    startUp: built.startUp.at(-1)?.part as PerpsStartUp,
    startUpOptions: built.startUp.at(-1)?.options as PerpsStartUpOptions,
  };
  return { side, orders, reads, books, ordersKeyAllows, subaccount, alarm, report, alert, now, setTimer, clearTimer, timers, fire, logs, options, parts, press, setPress, built };
}

describe('only in production, never in a simulated run', () => {
  it.each([
    ['demo', false],
    ['simulated', false],
    [undefined, false],
    ['production', true],
    ['production', undefined],
    ['production', 'false'],
    ['production', 0],
  ])('throws for environment %s and synthetic %s, building nothing and sending nothing', (environment, synthetic) => {
    const logs: string[] = [];
    const getGroup = vi.fn();
    const createGroup = vi.fn();
    const getOrders = vi.fn();
    expect(() =>
      createPerpsSide({
        environment,
        synthetic,
        orders: { getGroup, createGroup, getOrders } as unknown as Orders,
        reads: {} as PerpsAllReads,
        stopping: { isStopping: () => false, onChange: () => () => undefined },
        tradingLocked: () => false,
        subaccount: () => SUB,
        ordersKeyAllows: () => true,
        alarm: { on: () => false, note: () => undefined },
        feedLive: () => true,
        heldGroup: HELD,
        heldUnknown: false,
        report: () => undefined,
        tripped: () => undefined,
        alert: () => undefined,
        log: (line) => logs.push(line),
      }),
    ).toThrow();
    expect(built.gateway).toHaveLength(0);
    expect(built.keeper).toHaveLength(0);
    expect(getGroup).not.toHaveBeenCalled();
    expect(createGroup).not.toHaveBeenCalled();
    expect(getOrders).not.toHaveBeenCalled();
  });

  it('builds in a production run that is not simulated', () => {
    const { parts } = setup();
    expect(parts.gateway).toBeDefined();
    expect(parts.closer).toBeDefined();
    expect(parts.keeper).toBeDefined();
    expect(parts.startUp).toBeDefined();
  });
});

describe('the links', () => {
  it('gives the keeper the held group, its unknown flag, the report, the press and its trip, and the timers', () => {
    const { parts, options } = setup({ heldGroup: HELD, heldUnknown: false });
    expect(parts.keeperOptions.held).toBe(HELD);
    expect(parts.keeperOptions.heldUnknown).toBe(false);
    expect(parts.keeperOptions.report).toBe(options.report);
    // Decision 52's 142a: the keeper follows the press and tells main of a trip.
    expect(parts.keeperOptions.stopping).toBe(options.stopping);
    expect(parts.keeperOptions.tripped).toBe(options.tripped);
    expect(parts.keeperOptions.orders).toBe(options.orders);
    expect(parts.keeperOptions.setTimer).toBe(options.setTimer);
    expect(parts.keeperOptions.clearTimer).toBe(options.clearTimer);
    expect(parts.keeperOptions.subaccount).toBe(options.subaccount);
    expect(parts.startUpOptions.subaccount).toBe(options.subaccount);
    const unknown = setup({ heldGroup: undefined, heldUnknown: true });
    expect(unknown.parts.keeperOptions.heldUnknown).toBe(true);
  });

  it('gives the gateway the run, the looks, the alarm, the reads and the timers as given', () => {
    const { parts, options } = setup();
    const g = parts.gatewayOptions;
    expect(g.environment).toBe('production');
    expect(g.synthetic).toBe(false);
    expect(g.orders).toBe(options.orders);
    expect(g.reads).toBe(options.reads);
    expect(g.stopping).toBe(options.stopping);
    expect(g.tradingLocked).toBe(options.tradingLocked);
    expect(g.ordersKeyAllows).toBe(options.ordersKeyAllows);
    expect(g.alarm).toBe(options.alarm);
    expect(g.feedLive).toBe(options.feedLive);
    expect(g.alert).toBe(options.alert);
    expect(g.subaccount).toBe(options.subaccount);
    expect(g.now).toBe(options.now);
    expect(g.setTimer).toBe(options.setTimer);
    expect(g.clearTimer).toBe(options.clearTimer);
  });

  it('gives the closer the closes reads, the key look, the alarm, the alert and the timers', async () => {
    const { parts, options, reads } = setup();
    const c = parts.closerOptions;
    expect(c.environment).toBe('production');
    expect(c.synthetic).toBe(false);
    expect(c.orders).toBe(options.orders);
    expect(c.ordersKeyAllows).toBe(options.ordersKeyAllows);
    expect(c.alarm).toBe(options.alarm);
    expect(c.alert).toBe(options.alert);
    expect(c.now).toBe(options.now);
    expect(c.setTimer).toBe(options.setTimer);
    expect(c.clearTimer).toBe(options.clearTimer);
    // closerReadsOf: the close's market read is the lenient one.
    await c.reads.market(BTC);
    expect(reads.closeMarket).toHaveBeenCalledWith(BTC);
    expect(reads.market).not.toHaveBeenCalled();
    await c.reads.positions();
    expect(reads.positions).toHaveBeenCalled();
    // An outside close's positions: every subaccount's in the market (decision 50's 121a).
    expect(c.subaccount).toBe(options.subaccount);
    const everyones = [position({ subaccount: 0, position: 300 }), position({ subaccount: HAND_SUB, position: -100 })];
    reads.marketPositions.mockResolvedValueOnce(everyones);
    expect(await c.positionsInMarket(ETH)).toBe(everyones);
    expect(reads.marketPositions).toHaveBeenCalledWith(ETH);
    // What an outside close may take (130a): the gateway's own count of the app's fills there, asked at each call.
    const outsideNetOf = vi.spyOn(parts.gateway, 'outsideNetOf').mockReturnValue(-200);
    expect(c.outsideNet(ETH, HAND_SUB)).toBe(-200);
    expect(outsideNetOf).toHaveBeenCalledWith(ETH, HAND_SUB);
    outsideNetOf.mockReturnValue(300);
    expect(c.outsideNet(BTC, 0)).toBe(300);
    expect(outsideNetOf).toHaveBeenLastCalledWith(BTC, 0);
  });

  it("passes the subaccount to each part: the keeper's group create, the start-up's order reads, the entry and its stop all name it", async () => {
    const { side, orders, reads, fire } = setup({ heldGroup: undefined }, (_orders, options) => {
      (options.subaccount as Mock<() => number | undefined>).mockReturnValue(23);
    });
    await flush();
    expect(orders.createGroup).toHaveBeenCalledWith(MARGIN_GROUP_LIMIT, { subaccount: 23 });
    side.onSaved(NEW);
    fire(ROUND_GAP_FIRST_MS);
    await flush();
    expect(orders.getOrders.mock.calls.map((c) => c[0].subaccount)).toEqual(PERPS_MARKETS.map(() => 23));
    // The entry, its stop, its read of the stop and its read of the subaccount's position, all in 23.
    reads.positions.mockImplementation(async () => (orders.create.mock.calls.length > 0 ? [position({ subaccount: 23 })] : []));
    expect(await side.place(TAKE)).toMatchObject({ kind: 'placed' });
    await flush();
    expect(orders.create.mock.calls[0]![0]).toMatchObject({ ticker: BTC, subaccount: 23, orderGroupId: NEW });
    expect(orders.setCrossExitTrigger.mock.calls[0]![1]).toEqual({ subaccount: 23 });
    expect(orders.getCrossExitTriggers.mock.calls.every((c) => c[1].subaccount === 23)).toBe(true);
  });

  it("the start-up's read and cancel name the subaccount", async () => {
    const { orders } = setup({ heldGroup: HELD }, (o) => {
      o.getOrders.mockImplementation(async (q) => page(q.ticker === BTC ? [order({ orderGroupId: HELD })] : []));
    });
    await flush();
    expect(orders.getOrders).toHaveBeenCalledWith(expect.objectContaining({ ticker: BTC, subaccount: SUB }));
    expect(orders.cancel).toHaveBeenCalledWith(ORDER_ID, { priority: 'cancel', subaccount: SUB });
  });

  it("gives the gateway the keeper's group and the start-up's done", async () => {
    const { parts, fire } = setup({ heldGroup: undefined });
    await flush();
    expect(parts.gatewayOptions.groupId()).toBeUndefined();
    expect(parts.gatewayOptions.startedUp?.()).toBe(false);
    parts.keeper.onSaved(NEW);
    expect(parts.gatewayOptions.groupId()).toBe(NEW);
    fire(ROUND_GAP_FIRST_MS);
    await flush();
    expect(parts.startUp.done()).toBe(true);
    expect(parts.gatewayOptions.startedUp?.()).toBe(true);
  });

  it("gives the gateway the closer's closing and close at once, and the closer the gateway's own", async () => {
    const { parts } = setup();
    const closing = vi.spyOn(parts.closer, 'closing');
    const closeAtOnce = vi.spyOn(parts.closer, 'closeAtOnce').mockImplementation(() => undefined);
    expect(parts.gatewayOptions.closing?.(BTC)).toBe(false);
    expect(closing).toHaveBeenCalledWith(BTC);
    parts.gatewayOptions.closeAtOnce(BTC, 'stop-refused');
    expect(closeAtOnce).toHaveBeenCalledWith(BTC, 'stop-refused');

    const cancelEntriesIn = vi.spyOn(parts.gateway, 'cancelEntriesIn').mockResolvedValue(undefined);
    const subaccountOf = vi.spyOn(parts.gateway, 'subaccountOf').mockReturnValue(7);
    const knownPosition = vi.spyOn(parts.gateway, 'knownPosition').mockReturnValue(-200);
    const noteCloseOrder = vi.spyOn(parts.gateway, 'noteCloseOrder');
    const noteCloseFill = vi.spyOn(parts.gateway, 'noteCloseFill');
    await parts.closerOptions.cancelEntries(ETH);
    expect(cancelEntriesIn).toHaveBeenCalledWith(ETH);
    expect(parts.closerOptions.ownSubaccount(ETH)).toBe(7);
    expect(subaccountOf).toHaveBeenCalledWith(ETH);
    expect(parts.closerOptions.knownPosition?.(ETH)).toBe(-200);
    expect(knownPosition).toHaveBeenCalledWith(ETH);
    parts.closerOptions.noteCloseOrder?.(ETH, 'CLOSE-KEY-a');
    expect(noteCloseOrder).toHaveBeenCalledWith(ETH, 'CLOSE-KEY-a');
    parts.closerOptions.noteCloseFill?.('CLOSE-KEY-a', 200);
    expect(noteCloseFill).toHaveBeenCalledWith('CLOSE-KEY-a', 200);
  });

  it('a stop Kalshi refuses reaches the closer as a close at once, and entries in the market are refused while it runs', async () => {
    const { side, orders, reads, fire } = setup();
    await flush();
    const refused: MarginRefused = { kind: 'refused', status: 400, code: 'invalid_parameters' as MarginRefused['code'] };
    orders.setCrossExitTrigger.mockResolvedValue(refused);
    // The close's market read waits, so the close stays under way.
    reads.closeMarket.mockReturnValue(new Promise(() => undefined));
    expect(await side.place(TAKE)).toMatchObject({ kind: 'placed' });
    await flush();
    // Refused on every try (decision 51's 134a): the close at once comes after the last.
    for (let i = 1; i < STOP_SET_TRIES; i++) {
      fire(STOP_SET_GAP_MS);
      await flush();
    }
    expect(orders.setCrossExitTrigger).toHaveBeenCalledTimes(STOP_SET_TRIES);
    expect(reads.closeMarket).toHaveBeenCalledWith(BTC);
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'closing' });
    expect(orders.create).toHaveBeenCalledTimes(1);
  });
});

describe('the start-up', () => {
  it("cancels once, in both markets, the app's resting entries in the held group and the keeper's, never a hand order", async () => {
    // Kalshi has the held group no longer: the keeper makes another. The key is held for cancels only, so the start-up waits.
    const { side, orders, books, ordersKeyAllows, report } = setup({ heldGroup: HELD, ordersKeyAllows: vi.fn((): boolean => false) }, (orders) =>
      orders.getGroup.mockResolvedValue({ kind: 'not-found', code: 'order_group_not_found' as Extract<MarginGroupRead, { kind: 'not-found' }>['code'] }),
    );
    await flush();
    expect(report).toHaveBeenCalledWith(NEW, HELD);
    side.onSaved(NEW);
    await flush();
    expect(orders.getOrders).not.toHaveBeenCalled();
    books[BTC] = [order({ orderId: ORDER_ID, orderGroupId: HELD }), order({ orderId: HAND, orderGroupId: OTHER_GROUP })];
    books[ETH] = [order({ orderId: ORDER_B, ticker: ETH, orderGroupId: NEW }), order({ orderId: 'ORDER-1a2b3c44', ticker: ETH })];
    ordersKeyAllows.mockReturnValue(true);
    side.onKeysChanged();
    await flush();
    expect(orders.getOrders.mock.calls.map((c) => c[0].ticker)).toEqual([...PERPS_MARKETS]);
    expect(orders.cancel.mock.calls.map((c) => c[0]).sort()).toEqual([ORDER_ID, ORDER_B].sort());
    // Never a second run: it would cancel this run's own resting entries.
    side.onKeysChanged();
    side.onSaved(NEW);
    side.onHeldKnown(HELD);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(PERPS_MARKETS.length);
    expect(orders.cancel).toHaveBeenCalledTimes(2);
  });

  it("asks for the held group known now and the keeper's group", async () => {
    const { parts } = setup({ heldGroup: HELD });
    await flush();
    expect(parts.startUpOptions.groupIds()).toEqual([HELD, HELD]);
    const unknown = setup({ heldGroup: OTHER_GROUP, heldUnknown: true });
    expect(unknown.parts.startUpOptions.groupIds()).toEqual([undefined, undefined]);
    unknown.side.onHeldKnown(HELD);
    await flush();
    expect(unknown.parts.startUpOptions.groupIds()[0]).toBe(HELD);
    const notText = setup({ heldGroup: 42 });
    expect(notText.parts.startUpOptions.groupIds()[0]).toBeUndefined();
  });

  it('runs at creation when the held group is known and the trading key is held', async () => {
    const { orders } = setup({ heldGroup: HELD, heldUnknown: undefined });
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(PERPS_MARKETS.length);
  });

  it('waits while the held group is unknown (96a), and runs at the first onHeldKnown with what it gave', async () => {
    const { side, orders, books, ordersKeyAllows } = setup({ heldGroup: undefined, heldUnknown: true });
    await flush();
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(orders.createGroup).not.toHaveBeenCalled();
    side.onKeysChanged();
    side.onSaved(NEW);
    await flush();
    expect(orders.getOrders).not.toHaveBeenCalled();
    books[BTC] = [order({ orderGroupId: HELD })];
    side.onHeldKnown(HELD);
    await flush();
    expect(orders.getGroup).toHaveBeenCalledWith(HELD, { subaccount: SUB });
    expect(orders.cancel.mock.calls.map((c) => c[0])).toEqual([ORDER_ID]);
    // A later onHeldKnown changes nothing, and runs nothing.
    ordersKeyAllows.mockClear();
    side.onHeldKnown(OTHER_GROUP);
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(PERPS_MARKETS.length);
  });

  it("reads init's held-unknown flag once: a read that throws counts as unknown, for the side and the keeper both, until onHeldKnown", async () => {
    const heldUnknown = vi.fn((): boolean => boom());
    const { side, orders, books, parts } = setup({ heldGroup: HELD }, (_orders, options) =>
      Object.defineProperty(options, 'heldUnknown', { get: heldUnknown, enumerable: true }),
    );
    await flush();
    expect(heldUnknown).toHaveBeenCalledTimes(1);
    expect(parts.keeperOptions.heldUnknown).toBe(true);
    // No group made or checked, and no start-up.
    expect(orders.createGroup).not.toHaveBeenCalled();
    expect(orders.getGroup).not.toHaveBeenCalled();
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(parts.keeper.groupId()).toBeUndefined();
    expect(parts.startUpOptions.groupIds()).toEqual([undefined, undefined]);
    books[BTC] = [order({ orderGroupId: HELD })];
    side.onHeldKnown(HELD);
    await flush();
    expect(orders.getGroup).toHaveBeenCalledWith(HELD, { subaccount: SUB });
    expect(parts.keeper.groupId()).toBe(HELD);
    expect(orders.getOrders).toHaveBeenCalledTimes(PERPS_MARKETS.length);
    expect(orders.cancel.mock.calls.map((c) => c[0])).toEqual([ORDER_ID]);
    expect(heldUnknown).toHaveBeenCalledTimes(1);
  });

  it.each([[notPlain(1)], [notPlain('true')], [notPlain(undefined)], [false]])('waits while the trading key look answers %s', async (answer) => {
    const { side, orders, ordersKeyAllows } = setup({ ordersKeyAllows: vi.fn((): boolean => answer) });
    side.onKeysChanged();
    side.onSaved(HELD);
    await flush();
    expect(orders.getOrders).not.toHaveBeenCalled();
    ordersKeyAllows.mockReturnValue(true);
    side.onKeysChanged();
    await flush();
    expect(orders.getOrders).toHaveBeenCalledTimes(PERPS_MARKETS.length);
  });

  it('waits, with a line, when the trading key look throws', async () => {
    const { orders, logs } = setup({ ordersKeyAllows: vi.fn((): boolean => boom()) });
    await flush();
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(logs).toContain('perps side: the trading key could not be looked at; the start-up waits');
  });

  it('never runs once the side is stopped', async () => {
    const { side, orders, ordersKeyAllows } = setup({ heldGroup: undefined, heldUnknown: true });
    side.stop();
    ordersKeyAllows.mockReturnValue(true);
    side.onHeldKnown(HELD);
    side.onKeysChanged();
    side.onSaved(HELD);
    await flush();
    expect(orders.getOrders).not.toHaveBeenCalled();
  });

  it('runs at onSaved when that is the first look to find the key held', async () => {
    const { side, orders, ordersKeyAllows } = setup();
    ordersKeyAllows.mockReturnValue(false);
    side.onKeysChanged();
    ordersKeyAllows.mockReturnValue(true);
    side.onSaved(HELD);
    await flush();
    // The first look at creation found the key held: it ran then, once.
    expect(orders.getOrders).toHaveBeenCalledTimes(PERPS_MARKETS.length);
    const late = setup({ ordersKeyAllows: vi.fn((): boolean => false) });
    late.ordersKeyAllows.mockReturnValue(true);
    late.side.onSaved(HELD);
    await flush();
    expect(late.orders.getOrders).toHaveBeenCalledTimes(PERPS_MARKETS.length);
  });

  it('starts the keeper at creation', async () => {
    const { orders } = setup({ heldGroup: undefined });
    await flush();
    expect(orders.createGroup).toHaveBeenCalledTimes(1);
  });
});

describe('takes only, until step 6', () => {
  it.each([[REST], [{ ...TAKE, take: 'true' }], [{ ...TAKE, take: 1 }], [{ ...TAKE, take: undefined }], [{}], [[]]])(
    'refuses %o as takes-only before the gateway sees it, with one line',
    async (intent) => {
      const { side, orders, reads, logs } = setup();
      await flush();
      const place = vi.spyOn(built.gateway.at(-1)?.part as PerpsGateway, 'place');
      expect(await side.place(intent)).toEqual({ kind: 'refused', reason: 'takes-only' });
      expect(place).not.toHaveBeenCalled();
      expect(reads.market).not.toHaveBeenCalled();
      expect(orders.create).not.toHaveBeenCalled();
      expect(logs.filter((l) => l === TAKES_ONLY_LINE)).toHaveLength(1);
    },
  );

  it.each([[null], ['KXBTCPERP'], [undefined], [42]])('sends %o, not an object, to the gateway, which refuses it', async (intent) => {
    const { side, orders, parts } = setup();
    await flush();
    const place = vi.spyOn(parts.gateway, 'place');
    const r = await side.place(intent);
    expect(place).toHaveBeenCalledWith(intent);
    expect(r.kind).toBe('refused');
    expect(r).not.toEqual({ kind: 'refused', reason: 'takes-only' });
    expect(orders.create).not.toHaveBeenCalled();
  });

  it('a caller that flips take to false after place() returns still sends a take (immediate-or-cancel)', async () => {
    const { side, orders } = setup();
    await flush();
    const intent: PerpEntryIntent = { ...TAKE };
    const placing = side.place(intent);
    // The gateway reads its intent later, in its queue turn: by then the caller's own object says resting.
    intent.take = false;
    expect(await placing).toMatchObject({ kind: 'placed' });
    expect(orders.create).toHaveBeenCalledTimes(1);
    expect(orders.create.mock.calls[0]![0]).toMatchObject({ timeInForce: 'immediate_or_cancel' });
  });

  it('a take behind a getter that answers true, then false, is judged once, and the gateway gets the copy with take true', async () => {
    const { side, orders, parts } = setup();
    await flush();
    const place = vi.spyOn(parts.gateway, 'place');
    const answers = [true, false];
    const take = vi.fn((): boolean => answers.shift() ?? false);
    const intent = Object.defineProperty({ ...TAKE }, 'take', { get: take, enumerable: true });
    expect(await side.place(intent)).toMatchObject({ kind: 'placed' });
    expect(take).toHaveBeenCalledTimes(1);
    expect(place).toHaveBeenCalledTimes(1);
    const sent = place.mock.calls[0]![0];
    expect(sent).not.toBe(intent);
    expect(Object.getOwnPropertyDescriptor(sent, 'take')).toMatchObject({ value: true });
    expect(orders.create).toHaveBeenCalledTimes(1);
    expect(orders.create.mock.calls[0]![0]).toMatchObject({ timeInForce: 'immediate_or_cancel' });
  });

  it("sends a take to the gateway, and the create carries the keeper's saved group", async () => {
    const { side, orders, report, fire } = setup({ heldGroup: undefined });
    await flush();
    expect(report).toHaveBeenCalledWith(NEW);
    // Not saved yet: no group, no entry.
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'no-order-group' });
    side.onSaved(NEW);
    // Saved, but the start-up hasn't found the app's groups whole yet.
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'starting' });
    fire(ROUND_GAP_FIRST_MS);
    await flush();
    const r = await side.place(TAKE);
    expect(r).toMatchObject({ kind: 'placed', orderId: ORDER_ID, filled: 300, resting: 0 });
    expect(orders.create).toHaveBeenCalledTimes(1);
    expect(orders.create.mock.calls[0]![0]).toMatchObject({ ticker: BTC, side: 'bid', count: 300, price: 6_042_000, orderGroupId: NEW, subaccount: SUB });
  });
});

describe('close', () => {
  it("goes to the closer, which closes the app's position", async () => {
    const { side, parts, orders, reads } = setup();
    await flush();
    const close = vi.spyOn(parts.closer, 'close');
    reads.positions.mockResolvedValueOnce([position({ position: -200 })]).mockResolvedValue([]);
    expect(await side.close(BTC)).toEqual({ kind: 'closed' });
    expect(close).toHaveBeenCalledWith(BTC);
    expect(orders.create).toHaveBeenCalledTimes(1);
    expect(orders.create.mock.calls[0]![0]).toMatchObject({ ticker: BTC, side: 'bid', count: 200, reduceOnly: true, subaccount: SUB });
  });

  it('the close is in the subaccount asked at its try: the closer never holds one', async () => {
    const { side, orders, reads, subaccount } = setup();
    await flush();
    subaccount.mockReturnValue(24);
    reads.positions.mockResolvedValueOnce([position({ subaccount: 24, position: -200 })]).mockResolvedValue([]);
    expect(await side.close(BTC)).toEqual({ kind: 'closed' });
    expect(orders.create).toHaveBeenCalledTimes(1);
    expect(orders.create.mock.calls[0]![0]).toMatchObject({ ticker: BTC, side: 'bid', count: 200, reduceOnly: true, subaccount: 24 });
  });

  it("a fill the feed finds outside the app's subaccount: the alert, and the closer's close there reads every subaccount's positions in the market and takes only the app's fill (130a)", async () => {
    const { side, orders, reads, alert, parts } = setup();
    await flush();
    const answer = deferred<MarginCreateOutcome>();
    orders.create.mockReturnValueOnce(answer.promise);
    const placing = side.place(TAKE);
    await flush();
    const sent = orders.create.mock.calls[0]![0];
    // Every subaccount's positions in the market: 3 in the primary account (the app's 1 beside another's 2), and a hand position in another.
    reads.marketPositions
      .mockResolvedValueOnce([position({ subaccount: 0, position: 300 }), position({ subaccount: HAND_SUB, position: -500 })])
      .mockResolvedValue([]);
    // The take fills 1 of its 3, in the primary account; the rest is cancelled (immediate-or-cancel).
    side.onFill(fillOf({ clientOrderId: sent.clientOrderId, subaccount: 0, subaccountType: 'cross', count: 100, postPosition: 300 }));
    answer.resolve({ kind: 'placed', orderId: ORDER_ID, clientOrderId: sent.clientOrderId, fillCount: 100, remainingCount: 0 });
    await placing;
    await flush();
    expect(alert).toHaveBeenCalledWith('outside-subaccount');
    expect(parts.gateway.outsideNetOf(BTC, 0)).toBe(100);
    // No stop is set for a fill outside: the close comes at once, in the primary account, for the app's 1 there only, never the other's 2.
    expect(orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(reads.marketPositions).toHaveBeenCalledWith(BTC);
    expect(orders.create).toHaveBeenCalledTimes(2);
    expect(orders.create.mock.calls[1]![0]).toMatchObject({ ticker: BTC, side: 'ask', count: 100, reduceOnly: true, subaccount: 0 });
    side.stop();
  });
});

describe('positionsIn', () => {
  it("is marketPositions' answer whole, every subaccount's, read fresh at each call", async () => {
    const { side, reads } = setup();
    await flush();
    const mine = position({ position: 300 });
    const primary = position({ subaccount: 0, position: -100 });
    const hand = position({ subaccount: HAND_SUB, position: 500 });
    const first = [mine, primary, hand];
    reads.marketPositions.mockResolvedValueOnce(first).mockResolvedValueOnce([]);
    const positionsBefore = reads.positions.mock.calls.length;
    expect(await side.positionsIn(BTC)).toBe(first);
    expect(await side.positionsIn(ETH)).toEqual([]);
    expect(reads.marketPositions.mock.calls).toEqual([[BTC], [ETH]]);
    // Never the app's subaccount's read, filtered: other subaccounts' would be missing.
    expect(reads.positions.mock.calls.length).toBe(positionsBefore);
  });

  it('a failed read rejects', async () => {
    const { side, reads } = setup();
    await flush();
    const failed = new Error('no read key');
    reads.marketPositions.mockRejectedValueOnce(failed);
    await expect(side.positionsIn(BTC)).rejects.toBe(failed);
  });

  it('after stop, rejects with no read: never [], which would read as no position', async () => {
    const { side, reads } = setup();
    await flush();
    side.stop();
    reads.marketPositions.mockResolvedValue([position()]);
    await expect(side.positionsIn(BTC)).rejects.toThrow('the perps side is stopped');
    expect(reads.marketPositions).not.toHaveBeenCalled();
  });
});

describe("the feed's events", () => {
  it('a fill reaches the gateway, which sets the stop', async () => {
    const { side, orders } = setup();
    await flush();
    const answer = deferred<MarginCreateOutcome>();
    orders.create.mockReturnValue(answer.promise);
    const placing = side.place(TAKE);
    await flush();
    const sent = orders.create.mock.calls[0]![0];
    expect(orders.setCrossExitTrigger).not.toHaveBeenCalled();
    side.onFill(fillOf({ clientOrderId: sent.clientOrderId }));
    await flush();
    expect(orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    expect(orders.setCrossExitTrigger.mock.calls[0]![0]).toMatchObject({ ticker: BTC, kind: 'bracket', stopLossPrice: 5_900_000 });
    answer.resolve({ kind: 'placed', orderId: ORDER_ID, clientOrderId: sent.clientOrderId, fillCount: 300, remainingCount: 0 });
    await placing;
  });

  it('an order update reaches the gateway, which sets the stop', async () => {
    const { side, orders } = setup();
    await flush();
    const answer = deferred<MarginCreateOutcome>();
    orders.create.mockReturnValue(answer.promise);
    const placing = side.place(TAKE);
    await flush();
    const sent = orders.create.mock.calls[0]![0];
    side.onOrderUpdate(updateOf({ clientOrderId: sent.clientOrderId }));
    await flush();
    expect(orders.setCrossExitTrigger).toHaveBeenCalledTimes(1);
    answer.resolve({ kind: 'placed', orderId: ORDER_ID, clientOrderId: sent.clientOrderId, fillCount: 300, remainingCount: 0 });
    await placing;
  });

  it("a group update reaches the keeper: the group triggered holds entries back until it's reset", async () => {
    const { side } = setup();
    await flush();
    side.onGroupUpdate({ orderGroupId: HELD, eventType: 'triggered' });
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'no-order-group' });
    side.onGroupUpdate({ orderGroupId: HELD, eventType: 'reset' });
    expect(await side.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("the feed's state reaches the gateway", () => {
    const { side, parts } = setup();
    const onFeedState = vi.spyOn(parts.gateway, 'onFeedState');
    side.onFeedState(false);
    side.onFeedState(true);
    expect(onFeedState.mock.calls).toEqual([[false], [true]]);
  });

  it('a saved group, a held group known and a key change reach the keeper', () => {
    const { side, parts } = setup({ heldGroup: undefined, heldUnknown: true });
    const onSaved = vi.spyOn(parts.keeper, 'onSaved');
    const onHeldKnown = vi.spyOn(parts.keeper, 'onHeldKnown');
    const onKeysChanged = vi.spyOn(parts.keeper, 'onKeysChanged');
    side.onHeldKnown(HELD);
    side.onSaved(NEW);
    side.onKeysChanged();
    expect(onHeldKnown).toHaveBeenCalledWith(HELD);
    expect(onSaved).toHaveBeenCalledWith(NEW);
    expect(onKeysChanged).toHaveBeenCalledTimes(1);
  });
});

describe('stop', () => {
  it('stops the gateway and the closer first, then the start-up and the keeper, once', () => {
    const { side, parts } = setup();
    const order: string[] = [];
    vi.spyOn(parts.gateway, 'stop').mockImplementation(() => void order.push('gateway'));
    vi.spyOn(parts.closer, 'stop').mockImplementation(() => void order.push('closer'));
    vi.spyOn(parts.startUp, 'stop').mockImplementation(() => void order.push('start-up'));
    vi.spyOn(parts.keeper, 'stop').mockImplementation(() => void order.push('keeper'));
    side.stop();
    side.stop();
    expect(order).toEqual(['gateway', 'closer', 'start-up', 'keeper']);
  });

  it('ends each part: entries and closes are refused, the events do nothing, and no group is reported', async () => {
    const { side, orders, parts, reads, report } = setup({ heldGroup: undefined });
    side.stop();
    await flush();
    // The keeper's make went at creation; its answer, after the stop, changes nothing.
    expect(report).not.toHaveBeenCalled();
    expect(parts.keeper.groupId()).toBeUndefined();
    expect(parts.startUp.done()).toBe(false);
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(await side.place(REST)).toEqual({ kind: 'refused', reason: 'stopped' });
    const closed = await side.close(BTC);
    expect(['stopped', 'refused']).toContain(closed.kind);
    const onFill = vi.spyOn(parts.gateway, 'onFill');
    const onOrderUpdate = vi.spyOn(parts.gateway, 'onOrderUpdate');
    const onFeedState = vi.spyOn(parts.gateway, 'onFeedState');
    const onGroupUpdate = vi.spyOn(parts.keeper, 'onGroupUpdate');
    const onSaved = vi.spyOn(parts.keeper, 'onSaved');
    const onHeldKnown = vi.spyOn(parts.keeper, 'onHeldKnown');
    const onKeysChanged = vi.spyOn(parts.keeper, 'onKeysChanged');
    side.onFill(fillOf());
    side.onOrderUpdate(updateOf());
    side.onFeedState(false);
    side.onGroupUpdate({ orderGroupId: NEW, eventType: 'deleted' });
    side.onSaved(NEW);
    side.onHeldKnown(HELD);
    side.onKeysChanged();
    await flush();
    for (const f of [onFill, onOrderUpdate, onFeedState, onGroupUpdate, onSaved, onHeldKnown, onKeysChanged]) expect(f).not.toHaveBeenCalled();
    expect(orders.create).not.toHaveBeenCalled();
    expect(orders.setCrossExitTrigger).not.toHaveBeenCalled();
    expect(reads.market).not.toHaveBeenCalled();
  });
});

describe('nothing throws', () => {
  it('a part that throws is caught, with one fixed line each', async () => {
    const { side, parts, logs } = setup();
    await flush();
    vi.spyOn(parts.gateway, 'place').mockImplementation(boom);
    vi.spyOn(parts.closer, 'close').mockImplementation(boom);
    vi.spyOn(parts.gateway, 'onFill').mockImplementation(boom);
    vi.spyOn(parts.gateway, 'onOrderUpdate').mockImplementation(boom);
    vi.spyOn(parts.gateway, 'onFeedState').mockImplementation(boom);
    vi.spyOn(parts.keeper, 'onGroupUpdate').mockImplementation(boom);
    vi.spyOn(parts.keeper, 'onSaved').mockImplementation(boom);
    vi.spyOn(parts.keeper, 'onHeldKnown').mockImplementation(boom);
    vi.spyOn(parts.keeper, 'onKeysChanged').mockImplementation(boom);
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'failed' });
    expect(await side.close(BTC)).toEqual({ kind: 'stopped' });
    expect(() => {
      side.onFill(fillOf());
      side.onOrderUpdate(updateOf());
      side.onFeedState(true);
      side.onGroupUpdate({});
      side.onSaved(NEW);
      side.onHeldKnown(HELD);
      side.onKeysChanged();
    }).not.toThrow();
    for (const line of [
      'perps side: an entry failed; refused',
      'perps side: a close failed',
      'perps side: a fill could not be handled',
      'perps side: an order update could not be handled',
      'perps side: the feed state could not be handled',
      'perps side: a group update could not be handled',
      'perps side: a saved group could not be handled',
      'perps side: the held group could not be handled',
      'perps side: a key change could not be handled',
    ])
      expect(logs.filter((l) => l === line)).toHaveLength(1);
  });

  it('a part whose answer rejects is caught: an entry refused, a close stopped', async () => {
    const { side, parts, logs } = setup();
    await flush();
    vi.spyOn(parts.gateway, 'place').mockRejectedValue(new Error('boom ORDER-7f3a9c11'));
    vi.spyOn(parts.closer, 'close').mockRejectedValue(new Error('boom ORDER-7f3a9c11'));
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'failed' });
    expect(await side.close(BTC)).toEqual({ kind: 'stopped' });
    expect(logs).toContain('perps side: an entry failed; refused');
    expect(logs).toContain('perps side: a close failed');
  });

  it("an intent whose take can't be read is refused as failed, with one line, nothing sent", async () => {
    const { side, orders, parts, logs } = setup();
    await flush();
    const place = vi.spyOn(parts.gateway, 'place');
    const intent = Object.defineProperty({ ...TAKE }, 'take', { get: boom, enumerable: true });
    expect(await side.place(intent)).toEqual({ kind: 'refused', reason: 'failed' });
    expect(place).not.toHaveBeenCalled();
    expect(orders.create).not.toHaveBeenCalled();
    expect(logs.filter((l) => l === 'perps side: an entry failed; refused')).toHaveLength(1);
  });

  it("a keeper start and a start-up run that throw at creation are caught, with a line each; the side builds, and refuses a take as starting", async () => {
    throwAt.keeperStart = true;
    throwAt.startUpRun = true;
    const { side, orders, parts, logs } = setup();
    expect(parts.gateway).toBeDefined();
    await flush();
    expect(logs.filter((l) => l === 'perps side: the start-up could not be run')).toHaveLength(1);
    expect(logs.filter((l) => l === 'perps side: the margin group keeper could not be started')).toHaveLength(1);
    // The keeper's group is there (its start ran before the throw); the start-up never ran: fail closed.
    expect(parts.keeper.groupId()).toBe(HELD);
    expect(parts.startUp.done()).toBe(false);
    expect(orders.getOrders).not.toHaveBeenCalled();
    expect(await side.place(TAKE)).toEqual({ kind: 'refused', reason: 'starting' });
    expect(orders.create).not.toHaveBeenCalled();
  });

  it("each part's stop that throws is caught, with its line", async () => {
    const { side, parts, logs } = setup();
    for (const p of [parts.gateway, parts.closer, parts.startUp, parts.keeper]) vi.spyOn(p, 'stop').mockImplementation(boom);
    expect(() => side.stop()).not.toThrow();
    for (const line of [
      'perps side: the gateway could not be stopped',
      'perps side: the closer could not be stopped',
      'perps side: the start-up could not be stopped',
      'perps side: the margin group keeper could not be stopped',
    ])
      expect(logs).toContain(line);
  });
});

describe("a press (decision 52's 143a and 144a), the start's bare positions (140a) and a refusal for the group's limit (150a)", () => {
  /** The side started: Kalshi no longer has the held group, so the keeper made NEW, saved; the start-up is done. */
  async function started(over: Partial<PerpsSideOptions> = {}) {
    const t = setup(over, (orders) =>
      orders.getGroup.mockResolvedValue({ kind: 'not-found', code: 'order_group_not_found' as Extract<MarginGroupRead, { kind: 'not-found' }>['code'] }),
    );
    await flush();
    t.side.onSaved(NEW);
    await flush();
    expect(t.parts.keeper.groupId()).toBe(NEW);
    return t;
  }

  it("a press's sweep cancels the app's resting orders carrying the keeper's group even while the press's trigger holds it back, at the kill priority, then tells once", async () => {
    const t = await started();
    const onDone = vi.fn();
    t.books[BTC] = [order({ orderId: ORDER_ID, orderGroupId: NEW })];
    t.setPress(true);
    t.side.onGroupUpdate({ orderGroupId: NEW, eventType: 'triggered' });
    t.side.pressSweep(onDone);
    await flush();
    expect(t.orders.cancel.mock.calls.at(-1)).toEqual([ORDER_ID, { priority: 'kill', subaccount: SUB }]);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(t.logs).toContain("perps press sweep: done; no resting order of the app's is left");
    const sweep = t.built.startUp.at(-1)!.options;
    expect(sweep).toMatchObject({ label: 'perps press sweep', priority: 'kill', noneIsDone: true });
  });

  it("a press that starts over begins a fresh sweep: the earlier one's rounds are dropped and it never tells", async () => {
    const t = await started();
    let answer!: (r: MarginOrdersRead) => void;
    t.orders.getOrders.mockReturnValueOnce(new Promise<MarginOrdersRead>((r) => (answer = r)));
    const first = vi.fn();
    const second = vi.fn();
    t.setPress(true);
    t.side.pressSweep(first);
    await flush();
    t.side.pressSweep(second);
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
    // The earlier sweep's read answers late: its rounds were dropped, so it never tells.
    answer(page([]));
    await flush();
    expect(first).not.toHaveBeenCalled();
  });

  it("a press's end stops its sweep and reads each open position's stop", async () => {
    const t = await started();
    expect(await t.side.place(TAKE)).toMatchObject({ kind: 'placed' });
    t.side.onFill(fillOf({ postPosition: 300, count: 300 }));
    await flush();
    const afterPress = vi.spyOn(t.parts.gateway, 'afterPress');
    let answer!: (r: MarginOrdersRead) => void;
    t.orders.getOrders.mockReturnValueOnce(new Promise<MarginOrdersRead>((r) => (answer = r)));
    t.setPress(true);
    const onDone = vi.fn();
    t.side.pressSweep(onDone);
    await flush();
    t.setPress(false);
    await flush();
    expect(afterPress).toHaveBeenCalledTimes(1);
    // The ended press's sweep was stopped: its read answering late tells nothing.
    answer(page([]));
    await flush();
    expect(t.logs).toContain("perps gateway: a press ended; the open positions' stops are read");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("the start closes at once a position in the subaccount with no stop on Kalshi, in its own rounds: not waiting on main's file or the group (153a)", async () => {
    // Main can't read its order groups file yet (96a): the start-up's cancels wait, the check doesn't.
    const t = setup({ heldGroup: undefined, heldUnknown: true }, (orders, options) => {
      orders.getCrossExitTriggers.mockResolvedValue({ kind: 'ok', triggers: [], skipped: 0 });
      (options.reads.positions as Mock).mockResolvedValue([position()]);
    });
    await flush();
    expect(t.logs).toContain('perps start-up: a position has no stop on Kalshi; it is closed at once');
    expect(t.logs).toContain('perps closer: a close begins; cancelling the resting entries first');
    // The start isn't done until the start-up's cancels are too: entries are refused meanwhile.
    expect(t.parts.gatewayOptions.startedUp!()).toBe(false);
    expect(await t.side.place(TAKE)).toMatchObject({ kind: 'refused' });
  });

  it('the check waits for the trading key, and runs once it is held (153a)', async () => {
    const allows = vi.fn((): boolean => false);
    const t = setup({ ordersKeyAllows: allows }, (orders, options) => {
      orders.getCrossExitTriggers.mockResolvedValue({ kind: 'ok', triggers: [], skipped: 0 });
      (options.reads.positions as Mock).mockResolvedValue([position()]);
    });
    await flush();
    expect(t.logs).not.toContain('perps start-up: a position has no stop on Kalshi; it is closed at once');
    allows.mockReturnValue(true);
    t.side.onKeysChanged();
    await flush();
    expect(t.logs).toContain('perps start-up: a position has no stop on Kalshi; it is closed at once');
  });

  it("a read that fails at the start leaves the start not done, and the next round reads again", async () => {
    const t = setup({}, (_orders, options) => {
      (options.reads.positions as Mock).mockRejectedValueOnce(new Error('read'));
    });
    await flush();
    expect(t.logs).toContain('perps start-up: the positions could not be read for their stops; the next round reads them again');
    expect(await t.side.place(TAKE)).toMatchObject({ kind: 'refused', reason: 'starting' });
    t.fire(1_000);
    await flush();
    expect(await t.side.place(TAKE)).toMatchObject({ kind: 'placed' });
  });

  it("a press's end reads Kalshi's positions: one the gateway holds no stop for, with none on Kalshi, is closed at once (154a)", async () => {
    const t = await started();
    t.reads.positions.mockResolvedValue([position({ ticker: ETH })]);
    t.orders.getCrossExitTriggers.mockResolvedValue({ kind: 'ok', triggers: [], skipped: 0 });
    t.setPress(true);
    t.setPress(false);
    await flush();
    expect(t.logs).toContain('perps press check: a position has no stop on Kalshi; it is closed at once');
  });

  it("a new press while the check after the last one reads: the gateway is asked nothing, and nothing is closed", async () => {
    const t = await started();
    let answer!: (p: PerpPosition[]) => void;
    t.reads.positions.mockReturnValueOnce(new Promise<PerpPosition[]>((r) => (answer = r)));
    const afterPress = vi.spyOn(t.parts.gateway, 'afterPress');
    t.setPress(true);
    t.setPress(false);
    await flush();
    t.setPress(true);
    answer([position({ ticker: ETH })]);
    await flush();
    expect(afterPress).not.toHaveBeenCalled();
    expect(t.logs).not.toContain('perps press check: a position has no stop on Kalshi; it is closed at once');
  });

  it("a press's end whose positions read fails reads again a round later, and a new press drops the check", async () => {
    const t = await started();
    t.reads.positions.mockRejectedValueOnce(new Error('read'));
    t.setPress(true);
    t.setPress(false);
    await flush();
    expect(t.logs).toContain('perps side: a press ended; the positions could not be read for their stops; they are read again');
    const before = t.reads.positions.mock.calls.length;
    t.fire(1_000);
    await flush();
    expect(t.reads.positions.mock.calls.length).toBe(before + 1);
    // Failing again, then a new press: the check is dropped, and its armed round reads nothing.
    t.reads.positions.mockRejectedValueOnce(new Error('read'));
    t.setPress(true);
    t.setPress(false);
    await flush();
    const after = t.reads.positions.mock.calls.length;
    t.setPress(true);
    t.fire(1_000);
    t.fire(2_000);
    await flush();
    expect(t.reads.positions.mock.calls.length).toBe(after);
  });

  it("with no subaccount, a press's sweep is done at once: nothing of the app's can rest", async () => {
    const t = await started();
    t.subaccount.mockReturnValue(undefined);
    const onDone = vi.fn();
    t.setPress(true);
    t.side.pressSweep(onDone);
    await flush();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("an entry Kalshi refuses for the margin group's limit trips the keeper: entries carry no group, and main is told", async () => {
    const t = await started();
    expect(t.parts.keeper.groupId()).toBe(NEW);
    t.parts.gatewayOptions.onRefused!('exceeded_order_group_contracts_limit');
    expect(t.parts.keeper.groupId()).toBeUndefined();
    expect(t.options.tripped).toHaveBeenCalledTimes(1);
  });

  it("stop(): the press's sweep stops, and a press's end reads nothing more", async () => {
    const t = await started();
    let answer!: (r: MarginOrdersRead) => void;
    t.orders.getOrders.mockReturnValueOnce(new Promise<MarginOrdersRead>((r) => (answer = r)));
    const onDone = vi.fn();
    t.setPress(true);
    t.side.pressSweep(onDone);
    await flush();
    const afterPress = vi.spyOn(t.parts.gateway, 'afterPress');
    t.side.stop();
    answer(page([]));
    t.setPress(false);
    t.side.pressSweep(onDone);
    await flush();
    expect(afterPress).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });
});
