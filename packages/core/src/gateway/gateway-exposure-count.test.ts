import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, KalshiOrder } from '../kalshi/orders';
import type { Market, Positions } from '../kalshi/types';
import type { MarketFee } from '../ledger/order-fee';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, FILL_MARGIN_MS, READ_DEADLINE_MS, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

/**
 * How the gateway counts exposure from its reads (step 9b-ii; docs/order-entry.md, "As built (step 9b-ii)"): Kalshi's positions and resting orders,
 * the store's in-flight orders, and the portfolio being caught up with the latest fill. Units are 0.01 contracts; the caps are 300 a market,
 * 300 an event and 3 open orders. The reads' failures are in gateway-exposure-reads.test.ts and the rules themselves in exposure.test.ts.
 */

const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const NOW = 1_800_000_000_000;
const TODAY = '2026-11-18';

/** A bid on the YES book (a YES buy) and an ask (a YES sell), one contract at 1 cent. */
const BID = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 100, count: 100 } as const;
const ASK = { ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 100, count: 100 } as const;

const eventOf = (ticker: string): string => (ticker.startsWith('KXOTHER') ? 'KXOTHER' : 'KXTEST');

function marketOf(ticker: string): Market {
  return { ticker, eventTicker: eventOf(ticker), status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
}

/** What Kalshi and the store hold, and what the private feed last delivered. Tests change it before and during an order. */
interface World {
  /** Signed positions by market. */
  positions: Record<string, number>;
  /** Kalshi's resting orders of the account (the event's list is these, filtered). */
  resting: KalshiOrder[];
  /** The store's orders. */
  store: CommittedOrder[];
  /** `user_data_timestamp`. */
  timestamp: number;
  lastFill: number | undefined;
}

function newWorld(extra: Partial<World> = {}): World {
  return { positions: {}, resting: [], store: [], timestamp: NOW, lastFill: undefined, ...extra };
}

/** One of Kalshi's resting orders. */
function rest(orderId: string, ticker: string, bookSide: 'bid' | 'ask', remainingCount: number, extra: Partial<KalshiOrder> = {}): KalshiOrder {
  return { orderId, clientOrderId: '', ticker, bookSide, status: 'resting', yesPrice: 100, fillCount: 0, remainingCount, initialCount: remainingCount, ...extra };
}

let heldCounter = 0;
/** An order the store holds open (accepted), improvedbroccoli's, in the primary account, by default. */
function held(extra: Partial<CommittedOrder> = {}): CommittedOrder {
  heldCounter += 1;
  const ticker = extra.ticker ?? 'KXTEST-1';
  return {
    orderKey: `held-${String(heldCounter)}`,
    source: 'improvedbroccoli',
    subaccount: 0,
    ticker,
    eventTicker: eventOf(ticker),
    bookSide: 'bid',
    yesPrice: 100,
    count: 100,
    immediateClose: false,
    maxCost: 10_000,
    maxFee: 1_000,
    localDate: TODAY,
    committedAtMs: NOW - 60_000,
    state: 'accepted',
    stateAtMs: NOW - 60_000,
    countedCost: 10_000,
    countedFee: 1_000,
    largestPaid: 100,
    largestCount: 100,
    ...extra,
  };
}

const ENDED = new Set(['refused', 'canceled', 'executed']);

type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

function setup(w: World, overrides: Overrides = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: unknown[] = [];
  const recorded: unknown[] = [];
  const dayCostCalls: string[] = [];
  const feeCalls: string[] = [];
  const getOrdersCalls: unknown[] = [];
  let keyCounter = 0;
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const ledger: GatewayLedger = {
    isReady: () => true,
    // The store keeps what is committed, so the next order's reads find it (in flight until Kalshi lists it).
    commitOrder: (input): Promise<OrderCommitResult> => {
      commits.push(input);
      w.store.push({
        orderKey: input.orderKey,
        source: input.source,
        subaccount: input.subaccount,
        ticker: input.ticker,
        eventTicker: input.eventTicker,
        bookSide: input.bookSide,
        yesPrice: input.yesPrice,
        count: input.count,
        immediateClose: input.immediateClose,
        maxCost: input.maxCost,
        maxFee: input.maxFee,
        localDate: input.localDate,
        committedAtMs: input.atMs,
        state: 'committed',
        stateAtMs: input.atMs,
        countedCost: input.maxCost,
        countedFee: input.maxFee,
        largestPaid: input.yesPrice,
        largestCount: input.count,
      });
      return Promise.resolve('committed');
    },
    dayCost: (d) => {
      dayCostCalls.push(d);
      return Promise.resolve(0);
    },
    latestLocalDate: () => Promise.resolve(undefined),
    getOrder: () => Promise.resolve(undefined),
    openOrders: () => Promise.resolve(w.store.filter((c) => !ENDED.has(c.state))),
    ...overrides.ledger,
  };
  const { ledger: _ledger, ...rest_ } = overrides;
  void _ledger;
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
        getOrdersCalls.push(q);
        const orders = w.resting.filter((k) => q.eventTicker === undefined || eventOf(k.ticker) === q.eventTicker);
        return Promise.resolve({ kind: 'ok', orders, cursor: '', skipped: 0 });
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
    // A live book around 2 cents, so the orders here (1 and 2 cents) are inside the price band.
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 100, bestAsk: 300 }),
    market: (t) => Promise.resolve(marketOf(t)),
    feeOf: (t): Promise<MarketFee | undefined> => {
      feeCalls.push(t);
      return Promise.resolve({ eventTicker: eventOf(t), largestSince: () => MULTIPLIER });
    },
    portfolio: {
      positions: (eventTicker) =>
        Promise.resolve({
          markets: Object.entries(w.positions)
            .filter(([t]) => eventOf(t) === eventTicker)
            .map(([ticker, position]) => ({ ticker, position })),
          events: [],
        } as unknown as Positions),
      userDataTimestamp: () => Promise.resolve(w.timestamp),
    },
    account: () => 0,
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]),
    // Kalshi's clock reads the portfolio's own time, so the portfolio is never stale unless a test means it.
    clock: { offsetMs: () => 0, kalshiNow: () => w.timestamp },
    lastFillMs: () => w.lastFill,
    log: (l) => void logs.push(l),
    now: () => NOW,
    localDate: () => TODAY,
    newOrderKey: () => {
      keyCounter += 1;
      return `key-${String(keyCounter)}`;
    },
    ...rest_,
  };
  return { gateway: createGateway(options), commits, logs, created, recorded, dayCostCalls, feeCalls, getOrdersCalls };
}

type Setup = ReturnType<typeof setup>;

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

/** A refusal at the exposure check: nothing committed or sent, and the day's cost and the fee never read. */
async function expectRefusedAtExposure(s: Setup, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await s.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(s.logs).toEqual([refusedLine(reason)]);
  expect(s.commits).toEqual([]);
  expect(s.created).toEqual([]);
  expect(s.recorded).toEqual([]);
  expect(s.feeCalls).toEqual([]);
  expect(s.dayCostCalls).toEqual([]);
}

/** A refusal right before the commit: nothing committed or sent. */
async function expectRefusedBeforeCommit(s: Setup, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await s.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(s.logs).toEqual([refusedLine(reason)]);
  expect(s.commits).toEqual([]);
  expect(s.created).toEqual([]);
  expect(s.recorded).toEqual([]);
}

async function expectPlaced(s: Setup, intent: unknown): Promise<void> {
  const r = await s.gateway.place(intent);
  expect(r.kind).toBe('placed');
  expect(s.commits).toHaveLength(1);
  expect(s.created).toHaveLength(1);
}

describe('the fill margin', () => {
  it('is 1 s past the latest fill', () => {
    expect(FILL_MARGIN_MS).toBe(1000);
  });
});

describe('the gateway: never-flip and the caps from Kalshi\'s reads', () => {
  it('refuses a far-side ask that would take the asks past a YES position (never-flip), before the commit and the send', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, resting: [rest('o1', 'KXTEST-1', 'ask', 100)] });
    await expectRefusedAtExposure(setup(w), ASK, 'never-flip');
  });

  it('refuses a far-side bid that would take the bids past a NO position (never-flip)', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': -100 }, resting: [rest('o1', 'KXTEST-1', 'bid', 100)] });
    await expectRefusedAtExposure(setup(w), BID, 'never-flip');
  });

  it('places a close within the position: an ask against a YES position with no far orders', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 } });
    await expectPlaced(setup(w), { ...ASK, price: 200 }); // above the book's best bid of 100: an ask at it would cross (step 9e-i, would-cross)
  });

  it('refuses an order that takes a market past 3 contracts (market-cap): a position of 3 and a bid', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 300 } });
    await expectRefusedAtExposure(setup(w), BID, 'market-cap');
  });

  it('counts Kalshi\'s resting orders in a market\'s exposure (market-cap): a position of 1 and 2 resting bids', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, resting: [rest('o1', 'KXTEST-1', 'bid', 100), rest('o2', 'KXTEST-1', 'bid', 100)] });
    await expectRefusedAtExposure(setup(w), BID, 'market-cap');
  });

  it('refuses an order that takes an event past 3 contracts (event-cap): positions in two markets of the event', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100, 'KXTEST-2': 200 } });
    await expectRefusedAtExposure(setup(w), BID, 'event-cap');
  });

  it('counts the resting orders of the event\'s other markets in the event\'s exposure (event-cap)', async () => {
    const w = newWorld({
      positions: { 'KXTEST-1': 100 },
      resting: [rest('o1', 'KXTEST-2', 'bid', 100), rest('o2', 'KXTEST-2', 'bid', 100)],
    });
    await expectRefusedAtExposure(setup(w), BID, 'event-cap');
  });

  it('does not count another event\'s positions or resting orders toward the event\'s cap', async () => {
    const w = newWorld({ positions: { 'KXOTHER-1': 300 }, resting: [rest('o1', 'KXOTHER-1', 'bid', 100)] });
    await expectPlaced(setup(w), BID);
  });

  it('refuses a fourth open order (open-orders-cap): 3 resting in the account, in another event', async () => {
    const w = newWorld({ resting: [rest('o1', 'KXOTHER-1', 'bid', 100), rest('o2', 'KXOTHER-1', 'bid', 100), rest('o3', 'KXOTHER-2', 'bid', 100)] });
    await expectRefusedAtExposure(setup(w), BID, 'open-orders-cap');
  });

  it('places the third open order: 2 resting in the account, in another event', async () => {
    const w = newWorld({ resting: [rest('o1', 'KXOTHER-1', 'bid', 100), rest('o2', 'KXOTHER-2', 'bid', 100)] });
    await expectPlaced(setup(w), BID);
  });

  it('asks for the primary account\'s resting orders, with and without the event, and its positions, before anything is committed', async () => {
    const w = newWorld();
    const s = setup(w);
    await expectPlaced(s, BID);
    // the account's list first, then the event's
    expect(s.getOrdersCalls).toEqual([
      { status: 'resting', limit: 1000, subaccount: 0 },
      { status: 'resting', limit: 1000, subaccount: 0, eventTicker: 'KXTEST' },
    ]);
  });
});

describe('the gateway: a resting order counts its remaining count', () => {
  it('counts remainingCount, not initialCount: a partly filled bid of 3 with 1 remaining leaves room (position 1)', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, resting: [rest('o1', 'KXTEST-1', 'bid', 100, { initialCount: 300, fillCount: 200 })] });
    await expectPlaced(setup(w), BID);
  });

  it('counts a remainingCount larger than initialCount as it is read: position 1 and a bid with 2 remaining refuse a bid (market-cap)', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, resting: [rest('o1', 'KXTEST-1', 'bid', 200, { initialCount: 100 })] });
    await expectRefusedAtExposure(setup(w), BID, 'market-cap');
  });
});

describe('the gateway: improvedbroccoli\'s orders in flight, from the store', () => {
  it('counts a improvedbroccoli order the store holds open that neither of Kalshi\'s lists shows, at its largest count (market-cap)', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, store: [held({ count: 100, largestCount: 200 })] });
    await expectRefusedAtExposure(setup(w), BID, 'market-cap');
  });

  it('counts an in-flight order at its count when that is larger than its largestCount', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, store: [held({ count: 200, largestCount: 100 })] });
    await expectRefusedAtExposure(setup(w), BID, 'market-cap');
  });

  it('does not count an order the store has ended (refused, canceled, executed)', async () => {
    const w = newWorld({
      positions: { 'KXTEST-1': 100 },
      store: [held({ state: 'refused', largestCount: 200 }), held({ state: 'canceled', largestCount: 200 }), held({ state: 'executed', largestCount: 200 })],
    });
    await expectPlaced(setup(w), BID);
  });

  it('counts an order Kalshi lists by its order ID once, at Kalshi\'s remaining count, not again from the store', async () => {
    // Position 1, the order rests with 1 remaining (the store's largest count is 2): counted once, the new bid makes 3.
    const w = newWorld({
      positions: { 'KXTEST-1': 100 },
      resting: [rest('oid-1', 'KXTEST-1', 'bid', 100)],
      store: [held({ orderId: 'oid-1', largestCount: 200 })],
    });
    await expectPlaced(setup(w), BID);
  });

  it('counts an order Kalshi lists by a client_order_id equal to its orderKey once (no order ID in the store yet)', async () => {
    const w = newWorld({
      positions: { 'KXTEST-1': 100 },
      resting: [rest('oid-1', 'KXTEST-1', 'bid', 100, { clientOrderId: 'my-key' })],
      store: [held({ orderKey: 'my-key', orderId: undefined, state: 'committed', largestCount: 200 })],
    });
    await expectPlaced(setup(w), BID);
  });

  it('does not count a store order from another source (an order from Kalshi\'s list) in flight', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, store: [held({ source: 'kalshi', orderKey: 'kalshi:oid-9', largestCount: 200 })] });
    await expectPlaced(setup(w), BID);
  });

  it('does not count a store order of another subaccount in flight', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 }, store: [held({ subaccount: 1, largestCount: 200 })] });
    await expectPlaced(setup(w), BID);
  });

  it('does not count 3 orders of another source or subaccount toward the open orders', async () => {
    const w = newWorld({
      store: [held({ source: 'kalshi', orderKey: 'kalshi:a', ticker: 'KXOTHER-1' }), held({ subaccount: 2, ticker: 'KXOTHER-1' }), held({ source: 'kalshi', orderKey: 'kalshi:b', ticker: 'KXOTHER-2' })],
    });
    await expectPlaced(setup(w), BID);
  });

  it('counts an in-flight order toward the open orders: 2 resting and 1 in flight refuse a fourth (open-orders-cap)', async () => {
    const w = newWorld({
      resting: [rest('o1', 'KXOTHER-1', 'bid', 100), rest('o2', 'KXOTHER-2', 'bid', 100)],
      store: [held({ ticker: 'KXOTHER-1' })],
    });
    await expectRefusedAtExposure(setup(w), BID, 'open-orders-cap');
  });

  it('counts an in-flight order of another event toward the open orders but not toward this event\'s exposure', async () => {
    const other = (): CommittedOrder => held({ ticker: 'KXOTHER-1', count: 300, largestCount: 300 });
    // Exposure: 3 contracts in flight in another event leave this event untouched (placed), while 3 such orders fill the open orders.
    expect((await setup(newWorld({ store: [other()] })).gateway.place(BID)).kind).toBe('placed');
    const full = newWorld({ store: [other(), other(), other()] });
    await expectRefusedAtExposure(setup(full), BID, 'open-orders-cap');
  });

  it('does not count an in-flight immediate close toward the open orders', async () => {
    // 3 in flight, one an immediate close: 2 count, so the new order is the third.
    const w = newWorld({
      store: [held({ ticker: 'KXOTHER-1' }), held({ ticker: 'KXOTHER-1' }), held({ ticker: 'KXOTHER-2', immediateClose: true })],
    });
    await expectPlaced(setup(w), BID);
  });
});

describe('the gateway: the open orders count Kalshi\'s two lists once each', () => {
  it('counts an order in both the event\'s and the account\'s list once: it and one more leave room for the third', async () => {
    const w = newWorld({ resting: [rest('o1', 'KXTEST-1', 'bid', 100), rest('o2', 'KXOTHER-1', 'bid', 100)] });
    await expectPlaced(setup(w), { ...BID, price: 200 });
  });

  it('counts an order in both lists once, and an order only in the account\'s list too: 3 in all refuse a fourth (open-orders-cap)', async () => {
    const w = newWorld({ resting: [rest('o1', 'KXTEST-1', 'bid', 100), rest('o2', 'KXOTHER-1', 'bid', 100), rest('o3', 'KXOTHER-2', 'bid', 100)] });
    await expectRefusedAtExposure(setup(w), { ...BID, price: 200 }, 'open-orders-cap');
  });
});

describe('the gateway: positions-behind (the portfolio must have caught up with the latest fill)', () => {
  const LAST_FILL = NOW - 5_000;

  it('refuses while user_data_timestamp is before the last fill plus the margin', async () => {
    const w = newWorld({ lastFill: LAST_FILL, timestamp: LAST_FILL + FILL_MARGIN_MS - 1 });
    await expectRefusedAtExposure(setup(w), BID, 'positions-behind');
  });

  it('places when user_data_timestamp is exactly the last fill plus the margin', async () => {
    const w = newWorld({ lastFill: LAST_FILL, timestamp: LAST_FILL + FILL_MARGIN_MS });
    await expectPlaced(setup(w), BID);
  });

  it('refuses when user_data_timestamp is before the last fill itself', async () => {
    const w = newWorld({ lastFill: LAST_FILL, timestamp: LAST_FILL - 10_000 });
    await expectRefusedAtExposure(setup(w), BID, 'positions-behind');
  });

  it('never refuses before a first fill (lastFillMs undefined), whatever the timestamp', async () => {
    const w = newWorld({ lastFill: undefined, timestamp: 0 });
    await expectPlaced(setup(w), BID);
  });

  it('refuses when lastFillMs throws', async () => {
    const w = newWorld();
    const s = setup(w, {
      lastFillMs: () => {
        throw new Error('the listener failed');
      },
    });
    await expectRefusedAtExposure(s, BID, 'positions-behind');
  });

  it.each([[Number.NaN], [Number.POSITIVE_INFINITY]])('refuses when lastFillMs answers %s', async (answer) => {
    const w = newWorld();
    await expectRefusedAtExposure(setup(w, { lastFillMs: () => answer }), BID, 'positions-behind');
  });

  it('refuses a fill that arrives while the reads are made (lastFillMs changes after the timestamp was read)', async () => {
    const w = newWorld({ timestamp: NOW });
    const s = setup(w, {
      portfolio: {
        userDataTimestamp: () => Promise.resolve(w.timestamp),
        positions: () => {
          w.lastFill = NOW;
          return Promise.resolve({ markets: [], events: [] } as unknown as Positions);
        },
      },
    });
    await expectRefusedAtExposure(s, BID, 'positions-behind');
  });

  it('refuses a fill that arrives after the exposure check, during the fee read, before the commit', async () => {
    const w = newWorld({ timestamp: NOW });
    const s = setup(w, {
      feeOf: () => {
        w.lastFill = NOW;
        return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
      },
    });
    await expectRefusedBeforeCommit(s, BID, 'positions-behind');
  });

  it('refuses a fill that arrives during the day\'s cost read, before the commit', async () => {
    const w = newWorld({ timestamp: NOW });
    const s = setup(w, {
      ledger: {
        dayCost: () => {
          w.lastFill = NOW;
          return Promise.resolve(0);
        },
      },
    });
    await expectRefusedBeforeCommit(s, BID, 'positions-behind');
  });

  it('places when the fill that arrives during the reads is more than the margin before the timestamp', async () => {
    const w = newWorld({ timestamp: NOW });
    const s = setup(w, {
      feeOf: () => {
        w.lastFill = NOW - FILL_MARGIN_MS;
        return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
      },
    });
    await expectPlaced(s, BID);
  });
});

describe('the gateway: portfolio-stale (Kalshi\'s portfolio no more than 30 s behind Kalshi\'s clock)', () => {
  const clockAt = (kalshiNow: () => number | undefined) => ({ clock: { offsetMs: () => 0, kalshiNow } });

  it('refuses at 30 001 ms behind Kalshi\'s clock', async () => {
    const w = newWorld();
    await expectRefusedAtExposure(setup(w, clockAt(() => w.timestamp + 30_001)), BID, 'portfolio-stale');
  });

  it('places at exactly 30 000 ms behind', async () => {
    const w = newWorld();
    await expectPlaced(setup(w, clockAt(() => w.timestamp + 30_000)), BID);
  });

  // Mutation: `Math.abs(kalshiNow - asOfMs) > PORTFOLIO_MAX_AGE_MS` would call a portfolio 60 s AHEAD of Kalshi's clock stale (|-60 000| > 30 000)
  // and refuse; the rule only refuses a portfolio that is behind (-60 000 > 30 000 is false), so the order is placed.
  it('places when the portfolio is 60 s ahead of Kalshi\'s clock: only a portfolio behind is stale', async () => {
    const w = newWorld();
    await expectPlaced(setup(w, clockAt(() => w.timestamp - 60_000)), BID);
  });

  it.each([['undefined', undefined], ['NaN', Number.NaN]])('refuses when Kalshi\'s time now is %s', async (_name, answer) => {
    await expectRefusedAtExposure(setup(newWorld(), clockAt(() => answer)), BID, 'portfolio-stale');
  });

  it('refuses when Kalshi\'s time now throws', async () => {
    const s = setup(newWorld(), {
      clock: {
        offsetMs: () => 0,
        kalshiNow: () => {
          throw new Error('the clock failed');
        },
      },
    });
    await expectRefusedAtExposure(s, BID, 'portfolio-stale');
  });

  it('comes after store-failed: a store that fails and a stale portfolio name store-failed', async () => {
    const w = newWorld();
    const s = setup(w, { ...clockAt(() => w.timestamp + 30_001), ledger: { openOrders: () => Promise.reject(new Error('store down')) } });
    await expectRefusedAtExposure(s, BID, 'store-failed');
  });

  it('comes before positions-behind: a stale portfolio that is also behind the last fill names portfolio-stale', async () => {
    const w = newWorld({ lastFill: NOW });
    await expectRefusedAtExposure(setup(w, clockAt(() => w.timestamp + 30_001)), BID, 'portfolio-stale');
  });
});

describe('the gateway: netting-new-event (while netting is on, no order in an event the account holds nothing in)', () => {
  type Entry = { exchangeIndex: number | null; enabled: boolean };
  const nettingOf = (entries: Entry[]): Overrides => ({ netting: () => Promise.resolve(entries) });
  const nettingOn = nettingOf([{ exchangeIndex: null, enabled: true }]);
  const positionsRead = (w: World, read: unknown): Overrides => ({
    portfolio: { userDataTimestamp: () => Promise.resolve(w.timestamp), positions: () => Promise.resolve(read as Positions) },
  });
  const EMPTY = { markets: [], events: [] };
  /** The market is on shard 0 of the exchange: the order group's (KaDesk's decision 53: a resting order goes only on that shard). */
  const onShard0: Overrides = { market: (t) => Promise.resolve({ ...marketOf(t), exchangeIndex: 0 } as unknown as Market) };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses while netting is on and the event\'s positions list no market and no event', async () => {
    const w = newWorld();
    await expectRefusedAtExposure(setup(w, { ...nettingOn, ...positionsRead(w, { markets: [], events: [] }) }), BID, 'netting-new-event');
  });

  it('places when the positions list one market, even at 0', async () => {
    const w = newWorld();
    const read = { markets: [{ ticker: 'KXTEST-1', position: 0 }], events: [] };
    await expectPlaced(setup(w, { ...nettingOn, ...positionsRead(w, read) }), BID);
  });

  it('places when the positions list one event and no market', async () => {
    const w = newWorld();
    const read = { markets: [], events: [{ eventTicker: 'KXTEST' }] };
    await expectPlaced(setup(w, { ...nettingOn, ...positionsRead(w, read) }), BID);
  });

  it('places in an event with no positions when netting is off', async () => {
    const w = newWorld();
    const s = setup(w, { ...nettingOf([{ exchangeIndex: null, enabled: false }]), ...positionsRead(w, EMPTY) });
    await expectPlaced(s, BID);
  });

  // Mutation: dropping `Array.isArray(positionsRead.events) &&` from `eventHeld` makes a positions read with no `events` throw on
  // `undefined.length`, and the order is refused instead of placed. With the guard, a missing list counts as no event held, and with netting off
  // that is no reason to refuse.
  it.each<[string, unknown]>([
    ['no events at all', { markets: [] }],
    ['events undefined', { markets: [], events: undefined }],
  ])('places with netting off when the positions read has %s', async (_name, read) => {
    const w = newWorld();
    const s = setup(w, { ...nettingOf([{ exchangeIndex: null, enabled: false }]), ...positionsRead(w, read) });
    await expectPlaced(s, BID);
  });

  it('comes after the orders reads: a failed orders read and an event with no positions name orders-unreadable', async () => {
    const w = newWorld();
    const s = setup(w, {
      ...nettingOn,
      ...positionsRead(w, EMPTY),
      orders: {
        create: () => Promise.reject(new Error('never sent')),
        cancel: () => Promise.resolve({ kind: 'unknown' }),
        getOrders: () => Promise.resolve({ kind: 'failed', code: 'unreadable' }),
      },
    });
    await expectRefusedAtExposure(s, BID, 'orders-unreadable');
  });

  it('comes after the positions are validated: an unusable positions read names positions-unreadable', async () => {
    const w = newWorld();
    const read = { markets: [{ ticker: 'KXTEST-1', position: 1.5 }], events: [] };
    await expectRefusedAtExposure(setup(w, { ...nettingOn, ...positionsRead(w, read) }), BID, 'positions-unreadable');
  });

  it('comes after portfolio-stale: a stale portfolio and an event with no positions name portfolio-stale', async () => {
    const w = newWorld();
    const s = setup(w, { ...nettingOn, ...positionsRead(w, EMPTY), clock: { offsetMs: () => 0, kalshiNow: () => w.timestamp + 30_001 } });
    await expectRefusedAtExposure(s, BID, 'portfolio-stale');
  });

  it('comes after positions-behind: a portfolio behind the last fill and an event with no positions name positions-behind', async () => {
    const w = newWorld({ lastFill: NOW });
    await expectRefusedAtExposure(setup(w, { ...nettingOn, ...positionsRead(w, EMPTY) }), BID, 'positions-behind');
  });

  it('counts entries for another shard only as none, which is on: refuses in an event with no positions', async () => {
    const w = newWorld();
    const s = setup(w, { ...onShard0, ...nettingOf([{ exchangeIndex: 2, enabled: false }]), ...positionsRead(w, EMPTY) });
    await expectRefusedAtExposure(s, BID, 'netting-new-event');
  });

  it('counts no entries at all as on: refuses in an event with no positions', async () => {
    const w = newWorld();
    await expectRefusedAtExposure(setup(w, { ...nettingOf([]), ...positionsRead(w, EMPTY) }), BID, 'netting-new-event');
  });

  it('judges the market\'s own shard: its entry off, with another shard on, places in an event with no positions', async () => {
    const w = newWorld();
    const s = setup(w, {
      ...onShard0,
      ...nettingOf([
        { exchangeIndex: 2, enabled: true },
        { exchangeIndex: 0, enabled: false },
      ]),
      ...positionsRead(w, EMPTY),
    });
    await expectPlaced(s, BID);
  });

  it('judges the market\'s own shard: its entry on, with another shard off, refuses in an event with no positions', async () => {
    const w = newWorld();
    const s = setup(w, {
      ...onShard0,
      ...nettingOf([
        { exchangeIndex: 2, enabled: false },
        { exchangeIndex: 0, enabled: true },
      ]),
      ...positionsRead(w, EMPTY),
    });
    await expectRefusedAtExposure(s, BID, 'netting-new-event');
  });

  it('counts an entry with no shard for every shard: off places, on refuses', async () => {
    const off = newWorld();
    await expectPlaced(setup(off, { ...onShard0, ...nettingOf([{ exchangeIndex: null, enabled: false }]), ...positionsRead(off, EMPTY) }), BID);
    const on = newWorld();
    await expectRefusedAtExposure(setup(on, { ...onShard0, ...nettingOf([{ exchangeIndex: null, enabled: true }]), ...positionsRead(on, EMPTY) }), BID, 'netting-new-event');
  });

  it('counts any entry for the shard that is not off as on, even with another that is off', async () => {
    const w = newWorld();
    const s = setup(w, {
      ...onShard0,
      ...nettingOf([
        { exchangeIndex: 0, enabled: false },
        { exchangeIndex: null, enabled: true },
      ]),
      ...positionsRead(w, EMPTY),
    });
    await expectRefusedAtExposure(s, BID, 'netting-new-event');
  });

  it('counts a netting read that rejects as on: refuses in an event with no positions', async () => {
    const w = newWorld();
    const s = setup(w, { netting: () => Promise.reject(new Error('no read key')), ...positionsRead(w, EMPTY) });
    await expectRefusedAtExposure(s, BID, 'netting-new-event');
  });

  it('counts a netting read that throws at once as on: refuses in an event with no positions', async () => {
    const w = newWorld();
    const s = setup(w, {
      netting: () => {
        throw new Error('no read key');
      },
      ...positionsRead(w, EMPTY),
    });
    await expectRefusedAtExposure(s, BID, 'netting-new-event');
  });

  it('counts a netting read that does not answer within the deadline as on: refuses in an event with no positions', async () => {
    vi.useFakeTimers();
    const w = newWorld();
    const s = setup(w, { netting: () => new Promise<Entry[]>(() => undefined), ...positionsRead(w, EMPTY) });
    const p = s.gateway.place(BID);
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(await p).toEqual({ kind: 'refused', reason: 'netting-new-event' });
    expect(s.commits).toEqual([]);
    expect(s.created).toEqual([]);
  });

  it('does not refuse an event the account holds a position in, whatever the read says', async () => {
    const w = newWorld();
    const read = { markets: [{ ticker: 'KXTEST-1', position: 0 }], events: [] };
    await expectPlaced(setup(w, { netting: () => Promise.reject(new Error('no read key')), ...positionsRead(w, read) }), BID);
  });
});

describe('the gateway: two orders one after the other', () => {
  it('counts the first order, committed in the store, against the second: a position of 2, a third and a fourth contract (market-cap)', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 200 } });
    const s = setup(w);
    expect((await s.gateway.place(BID)).kind).toBe('placed');
    expect(w.store).toHaveLength(1);
    expect(await s.gateway.place({ ...BID, price: 200 })).toEqual({ kind: 'refused', reason: 'market-cap' });
    expect(s.commits).toHaveLength(1);
    expect(s.created).toHaveLength(1);
  });

  it('counts the first order against the second when both are asked at once (one at a time)', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 200 } });
    const s = setup(w);
    const [a, b] = await Promise.all([s.gateway.place(BID), s.gateway.place({ ...BID, price: 200 })]);
    expect(a.kind).toBe('placed');
    expect(b).toEqual({ kind: 'refused', reason: 'market-cap' });
    expect(s.commits).toHaveLength(1);
  });

  it('counts the first order once when Kalshi lists it by its client_order_id before the second', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 100 } });
    const s = setup(w);
    expect((await s.gateway.place(BID)).kind).toBe('placed');
    // Kalshi now lists it: 1 resting. Counted once (not also from the store), the second makes 3.
    w.resting.push(rest('oid-1', 'KXTEST-1', 'bid', 100, { clientOrderId: 'key-1' }));
    expect((await s.gateway.place({ ...BID, price: 200 })).kind).toBe('placed');
    expect(s.commits).toHaveLength(2);
  });

  it('counts each order committed so far toward the open orders: the fourth is refused (open-orders-cap)', async () => {
    const w = newWorld();
    const s = setup(w);
    expect((await s.gateway.place({ ...BID, ticker: 'KXTEST-1' })).kind).toBe('placed');
    expect((await s.gateway.place({ ...BID, ticker: 'KXTEST-2' })).kind).toBe('placed');
    expect((await s.gateway.place({ ...BID, ticker: 'KXOTHER-1' })).kind).toBe('placed');
    expect(await s.gateway.place({ ...BID, ticker: 'KXOTHER-1', price: 200 })).toEqual({ kind: 'refused', reason: 'open-orders-cap' });
    expect(s.commits).toHaveLength(3);
    expect(s.created).toHaveLength(3);
  });

  it('counts a first order that was refused by the exposure checks as nothing: the next one is judged on the reads alone', async () => {
    const w = newWorld({ positions: { 'KXTEST-1': 300 } });
    const s = setup(w);
    expect(await s.gateway.place(BID)).toEqual({ kind: 'refused', reason: 'market-cap' });
    expect(w.store).toEqual([]);
    // A close within the position is still placed.
    expect((await s.gateway.place({ ...ASK, price: 200 })).kind).toBe('placed'); // above the best bid of 100 (step 9e-i, would-cross)
  });
});
