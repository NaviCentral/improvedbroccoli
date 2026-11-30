/**
 * The take order at the gateway (Kenning's decision 46; docs/order-entry.md, "As built (the take order)"). A take is an opening-capable immediate-or-cancel order:
 * what it sends (IOC at exactly the price shown, no post-only, the market's group, `reduce_only` only against a held position on the other side), the
 * checks it keeps as a resting order's (the caps, the day's cost, the identical-order rule, funding, the stops) and the three it changes (the slippage
 * limit, 3 ticks through the best opposite price; `not-crossing`; the request), the malformed flags, and that it is never resent. It needs no extra press (fluffyfiesta's decision 15, cut 1:
 * one press of Take sends it).
 */
import { describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, KalshiOrder, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { createGateway, DAILY_CAP, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

const NOW = 1_800_000_000_000;
const DATE = '2026-11-18';
const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const placedOutcome = (orderId: string): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 100, remainingCount: 0, tsMs: NOW });
const refusedCreate = (status: number, code: string): CreateOutcome => ({ kind: 'refused', status, code: code as never });

/** A close of 1 contract: sell YES (an ask on the YES book) at 49 cents, against a book of 49 bid and 51 ask. */
const closeIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'sell',
  price: 4900,
  count: 100,
  close: true,
  ...over,
});
/** A resting order: buy YES at 49 cents (a bid), below the ask of 51. */
const restingIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'buy',
  price: 4900,
  count: 100,
  ...over,
});

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;
const LINE_CLOSE_PLACED = 'gateway: an immediate close was placed';
const LINE_CLOSE_RESENT = 'gateway: an immediate close was resent and placed';

const rest = (orderId: string, ticker: string, bookSide: 'bid' | 'ask', remainingCount = 100): KalshiOrder => ({
  orderId,
  clientOrderId: '',
  ticker,
  bookSide,
  status: 'resting',
  yesPrice: 100,
  fillCount: 0,
  remainingCount,
  initialCount: remainingCount,
});

const OPEN_STATES = ['committed', 'unknown', 'accepted', 'cancel-asked'];

type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

function setup(overrides: Overrides = {}) {
  const s = {
    nowMs: NOW,
    keys: 0,
    /** The signed positions of the event's markets (0.01-contract units). */
    positions: { 'KXTEST-1': 200 } as Record<string, number>,
    /** Kalshi's resting orders of the account. */
    resting: [] as KalshiOrder[],
    bestBid: 4900 as number | null,
    bestAsk: 5100 as number | null,
    lastPrice: undefined as number | undefined,
    group: 'GRP1' as string | undefined,
    /** The market's exchange index, and the group each index has (indexes 0, 2 and 3 each keep one: Kenning's decision 39). */
    index: 0,
    groupFor: (i: number): string | undefined => (i === s.index ? s.group : undefined),
    /** What the keeper's `isTripped` answers. */
    tripped: false as unknown,
    trippedCalls: 0,
    /** Runs inside the commit, after the checks' last look. */
    onCommit: undefined as undefined | (() => void),
    /** Runs inside the book's read; `n` is its call number (1: the live-feed guard at 8, 2: the slippage limit's at 11). */
    onBook: undefined as undefined | ((n: number) => void),
    bookCalls: 0,
    creates: [] as { request: OrderRequest; mayStillSend: boolean | undefined }[],
    queue: [] as CreateOutcome[],
    commits: [] as OrderCommitInput[],
    steps: [] as OrderStepInput[][],
    logs: [] as string[],
    marketCalls: [] as string[],
    dayCostCalls: [] as string[],
    latestDateCalls: 0,
    dayCost: 0,
    groupRefusals: [] as [string, string][],
    orders: new Map<string, CommittedOrder>(),
    timers: [] as { fn: () => void; ms: number; cleared: boolean; fired: boolean }[],
  };
  const { ledger: ledgerOverrides, ...rest0 } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      getOrders: async (q) => {
        if (q.status === 'resting') {
          const orders = s.resting.filter((k) => q.eventTicker === undefined || k.ticker.split('-')[0] === q.eventTicker);
          return { kind: 'ok', orders, cursor: '', skipped: 0 };
        }
        return { kind: 'ok', orders: [], cursor: '', skipped: 0 };
      },
      getHistoricalOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      historicalCutoff: async () => ({ kind: 'ok', ordersUpdatedMs: 0 }),
      create: async (request, opts) => {
        const may = opts?.mayStillSend?.();
        s.creates.push({ request, mayStillSend: may });
        if (may === false) return { kind: 'refused', status: 0, code: 'withdrawn' };
        return s.queue.shift() ?? placedOutcome(`ORD${s.creates.length}`);
      },
      cancel: async () => ({ kind: 'unknown' }),
    },
    latch: { isLatched: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: {
      orderGroupId: (i) => s.groupFor(i),
      onOrderRefused: (g, c) => void s.groupRefusals.push([g, c]),
      isTripped: () => {
        s.trippedCalls += 1;
        return s.tripped as boolean;
      },
    },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.commits.push(input);
        s.onCommit?.();
        const kept = s.orders.get(input.orderKey);
        if (kept === undefined) {
          s.orders.set(input.orderKey, { ...input, committedAtMs: input.atMs, state: 'committed', stateAtMs: input.atMs, countedCost: input.maxCost, countedFee: input.maxFee, largestPaid: input.yesPrice, largestCount: input.count });
          return 'committed';
        }
        if (kept.state !== 'committed' && kept.state !== 'unknown') throw new Error('the order is not awaiting a resend');
        return 'repeat';
      },
      dayCost: async (d) => {
        s.dayCostCalls.push(d);
        return s.dayCost;
      },
      latestLocalDate: async () => {
        s.latestDateCalls += 1;
        return undefined;
      },
      getOrder: async (key) => s.orders.get(key),
      openOrders: async () => [...s.orders.values()].filter((c) => OPEN_STATES.includes(c.state)),
      ...ledgerOverrides,
    },
    steps: {
      record: (steps) => {
        s.steps.push([...steps]);
        for (const st of steps) {
          const cur = s.orders.get(st.orderKey);
          if (cur !== undefined) s.orders.set(st.orderKey, { ...cur, state: st.kind as CommittedOrder['state'], stateAtMs: st.atMs });
        }
      },
      holds: () => false,
    },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => {
      s.bookCalls += 1;
      s.onBook?.(s.bookCalls);
      return { feedLive: true, silentMs: 0, reliable: true, bestBid: s.bestBid, bestAsk: s.bestAsk };
    },
    market: async (ticker) => {
      s.marketCalls.push(ticker);
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: s.index, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], lastPrice: s.lastPrice } as unknown as Market;
    },
    feeOf: async () => ({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: {
      positions: async () => ({ markets: Object.entries(s.positions).map(([ticker, position]) => ({ ticker, position })), events: [] }) as never,
      userDataTimestamp: async () => NOW + 200_000,
    },
    account: () => 0,
    exchangeStatus: async () => ({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: async () => [{ exchangeIndex: null, enabled: false }],
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (line) => void s.logs.push(line),
    now: () => s.nowMs,
    localDate: () => DATE,
    newOrderKey: () => {
      s.keys += 1;
      return `key-${s.keys}`;
    },
    lookupTimers: {
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false, fired: false };
        s.timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        (t as { cleared: boolean }).cleared = true;
      },
    },
    ...rest0,
  };
  return { s, gateway: createGateway(options) };
}

type Harness = ReturnType<typeof setup>;

/** A refusal: the result and the line; nothing committed or sent. */
async function expectRefused(h: Harness, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await h.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(h.s.logs).toContain(refusedLine(reason));
  expect(h.s.creates).toEqual([]);
  expect(h.s.commits).toEqual([]);
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** A take of 1 contract: buy YES at the best ask (51 cents), the best opposite price (the book is 49 bid, 51 ask). */
const takeIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'buy',
  price: 5100,
  count: 100,
  take: true,
  ...over,
});
const LINE_PLACED = 'gateway: an order was placed';

describe('a take: what it sends', () => {
  it('goes immediate-or-cancel at exactly the price shown, never post-only, with the market group, and is committed as no close', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(takeIntent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]!.request).toEqual({
      ticker: 'KXTEST-1',
      bookSide: 'bid',
      yesPrice: 5100,
      count: 100,
      timeInForce: 'immediate_or_cancel',
      postOnly: false,
      reduceOnly: false,
      cancelOrderOnPause: false,
      clientOrderId: 'key-1',
      subaccount: 0,
      orderGroupId: 'GRP1',
    });
    expect(h.s.creates[0]!.mayStillSend).toBe(true);
    expect(h.s.commits[0]).toMatchObject({ orderKey: 'key-1', bookSide: 'bid', yesPrice: 5100, count: 100, immediateClose: false, source: 'improvedbroccoli', subaccount: 0 });
    expect(h.s.logs).toEqual([LINE_PLACED]);
    expect(h.s.trippedCalls).toBe(0);
  });

  it('a NO buy and a NO sell are priced on the right side of the YES book', async () => {
    const h = setup();
    h.s.positions = {};
    // buy NO at the NO ask (100 less the YES bid of 49) = 51 cents: an ask on the YES book at 49
    expect(await h.gateway.place(takeIntent({ side: 'no', action: 'buy', price: 5100 }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]!.request).toMatchObject({ bookSide: 'ask', yesPrice: 4900, reduceOnly: false, timeInForce: 'immediate_or_cancel' });
    h.s.nowMs += 10_000;
    // sell NO at the NO bid (100 less the YES ask of 51) = 49 cents: a bid on the YES book at 51
    expect(await h.gateway.place(takeIntent({ side: 'no', action: 'sell', price: 4900 }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[1]!.request).toMatchObject({ bookSide: 'bid', yesPrice: 5100 });
  });

  it('is reduce-only against a held position on the other side (YES position: a sell; NO position: a buy of YES), and only then', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': 200 };
    expect(await h.gateway.place(takeIntent({ action: 'sell', price: 4900 }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]!.request).toMatchObject({ bookSide: 'ask', reduceOnly: true, orderGroupId: 'GRP1', timeInForce: 'immediate_or_cancel', postOnly: false });
    // the near side of the same position is not reduce-only
    h.s.nowMs += 10_000;
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[1]!.request).toMatchObject({ bookSide: 'bid', reduceOnly: false });
    const n = setup();
    n.s.positions = { 'KXTEST-1': -200 };
    expect(await n.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    expect(n.s.creates[0]!.request).toMatchObject({ bookSide: 'bid', reduceOnly: true });
    // flat: a take on either side is not reduce-only
    const f = setup();
    f.s.positions = {};
    expect(await f.gateway.place(takeIntent({ action: 'sell', price: 4900 }))).toMatchObject({ kind: 'placed' });
    expect(f.s.creates[0]!.request.reduceOnly).toBe(false);
  });

  it('a reduce-only take is still a take, not a close: it carries the group, the group is looked at again before the send, and it is logged as an order', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': 200 };
    h.s.onCommit = () => {
      h.s.group = 'GRP2'; // the group was replaced after the checks' last look
    };
    expect(await h.gateway.place(takeIntent({ action: 'sell', price: 4900 }))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(h.s.creates[0]!.mayStillSend).toBe(false);
    expect(h.s.trippedCalls).toBe(0);
    const g = setup();
    g.s.positions = { 'KXTEST-1': 200 };
    await g.gateway.place(takeIntent({ action: 'sell', price: 4900 }));
    expect(g.s.logs).toEqual([LINE_PLACED]);
  });

  it.each([0, 2, 3])('carries the group of the market own exchange index (%i)', async (index) => {
    const h = setup();
    h.s.positions = {};
    h.s.index = index;
    h.s.group = `GRP-${index}`;
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]!.request.orderGroupId).toBe(`GRP-${index}`);
  });

  it('tells the keeper of a refusal that names the group, as a resting order does', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.queue.push(refusedCreate(404, 'not_found'));
    await h.gateway.place(takeIntent());
    expect(h.s.groupRefusals).toEqual([['GRP1', 'not_found']]);
  });
});

describe('a take: the intent', () => {
  it.each([['true'], [1], [null], ['yes']])('a take that is not a boolean (%j) is malformed: nothing read, nothing sent', async (take) => {
    const h = setup();
    await expectRefused(h, takeIntent({ take }), 'malformed');
    expect(h.s.marketCalls).toEqual([]);
  });

  it('a take with a close, or with a closing-only flag, is malformed', async () => {
    await expectRefused(setup(), takeIntent({ close: true }), 'malformed');
    await expectRefused(setup(), takeIntent({ closingOnly: true }), 'malformed');
  });

  it('take: false is a resting order, as before (post-only, in the group), and a resting order that crosses is still would-cross', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(restingIntent({ take: false }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]!.request).toMatchObject({ timeInForce: 'good_till_canceled', postOnly: true, cancelOrderOnPause: true, orderGroupId: 'GRP1' });
    await expectRefused(setup(), restingIntent({ take: false, price: 5100 }), 'would-cross');
  });
});

describe('a take: no extra press (fluffyfiesta\'s decision 15, cut 1), and crossing (check 13)', () => {
  it.each([[undefined], [false], [true], ['true'], [1]])('needs no press: with extraPress %j (not read) it is placed and sent once, IOC', async (extraPress) => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(extraPress === undefined ? takeIntent() : takeIntent({ extraPress }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]!.request).toMatchObject({ timeInForce: 'immediate_or_cancel', postOnly: false, yesPrice: 5100 });
  });

  it.each([
    ['a buy of YES below the best ask', { price: 5000 }],
    ['a sell of YES above the best bid', { action: 'sell', price: 5000 }],
    ['a buy of NO below the NO ask', { side: 'no', action: 'buy', price: 5000 }],
    ['a sell of NO above the NO bid', { side: 'no', action: 'sell', price: 5000 }],
  ])('%s does not cross: not-crossing, nothing committed or sent', async (_name, over) => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, takeIntent(over), 'not-crossing');
  });

  it('a price exactly at the best opposing price goes, and so does one further through the book within the slippage limit', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(takeIntent({ price: 5100 }))).toMatchObject({ kind: 'placed' });
    h.s.nowMs += 10_000;
    expect(await h.gateway.place(takeIntent({ price: 5200 }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[1]!.request.yesPrice).toBe(5200);
  });

  it('a leftover extraPress lets nothing through: a take that does not cross is still not-crossing', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, takeIntent({ price: 5000, extraPress: true }), 'not-crossing');
  });
});

describe('a take: the slippage limit (check 11; fluffyfiesta\'s decisions 26 point 3 and 28)', () => {
  it.each([
    ['a buy of YES: 3 ticks over the best ask of 51', {}, 5400, 5500, 'bid', 5400],
    ['a sell of YES: 3 ticks under the best bid of 49', { action: 'sell' }, 4600, 4500, 'ask', 4600],
    ['a buy of NO: a YES ask 3 ticks under the best bid (NO 54)', { side: 'no', action: 'buy' }, 5400, 5500, 'ask', 4600],
    ['a sell of NO: a YES bid 3 ticks over the best ask (NO 46)', { side: 'no', action: 'sell' }, 4600, 4500, 'bid', 5400],
  ])('%s: at its limit it goes and its wire price is the limit; one tick past is slippage, nothing sent', async (_name, over, atLimit, past, bookSide, wireYes) => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(takeIntent({ ...over, price: atLimit }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]!.request).toMatchObject({ bookSide, yesPrice: wireYes, timeInForce: 'immediate_or_cancel' });
    expect(h.s.commits[0]).toMatchObject({ bookSide, yesPrice: wireYes });
    const p = setup();
    p.s.positions = {};
    await expectRefused(p, takeIntent({ ...over, price: past }), 'slippage');
  });

  it('a leftover noConfirmation is ignored and lets nothing through: one tick past the limit is still slippage, nothing committed or sent', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, takeIntent({ price: 5500, noConfirmation: true }), 'slippage');
  });

  it('a book that improved between the caller\'s read and check 11 is slippage: the limit counts from the ask check 11 reads', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.onBook = (n) => {
      if (n === 2) h.s.bestAsk = 5000; // the caller priced 54 from an ask of 51; at 11 the ask is 50, so the limit is 53
    };
    await expectRefused(h, takeIntent({ price: 5400 }), 'slippage');
    expect(h.s.bookCalls).toBe(2);
  });

  it('a book that moved away between the caller\'s read and check 11 is not-crossing (13), not slippage', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.onBook = (n) => {
      if (n === 2) h.s.bestAsk = 5200; // 51 no longer reaches the ask
    };
    await expectRefused(h, takeIntent({ price: 5100 }), 'not-crossing');
    expect(h.s.bookCalls).toBe(2);
  });

  it('an empty opposite side is nothing-to-fill', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.bestAsk = null;
    await expectRefused(h, takeIntent(), 'nothing-to-fill');
  });

  it('a best opposite price off the market grid at check 11 is off-grid', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.bestAsk = 5150;
    await expectRefused(h, takeIntent({ price: 5200 }), 'off-grid');
  });

  it.each([
    ['a $0 bid (a placeholder)', { bestBid: 0 }],
    ['a crossed book', { bestBid: 5200, bestAsk: 5100 }],
    ['a locked book', { bestBid: 5100, bestAsk: 5100 }],
    ['an ask that is not a number', { bestAsk: '51' }],
  ])('an unreadable book at check 11 (%s) is book-not-live', async (_name, book) => {
    const h = setup();
    h.s.positions = {};
    h.s.onBook = (n) => {
      if (n === 2) Object.assign(h.s, book);
    };
    await expectRefused(h, takeIntent(), 'book-not-live');
  });

  it('there is no centre test: a wide book, or an empty own side with no last trade, does not stop a take within its limit', async () => {
    const wide = setup();
    wide.s.positions = {};
    wide.s.bestBid = 3000; // a midpoint of 40.5 cents, 13.5 from the take's 54
    expect(await wide.gateway.place(takeIntent({ price: 5400 }))).toMatchObject({ kind: 'placed' });
    const empty = setup();
    empty.s.positions = {};
    empty.s.bestBid = null;
    empty.s.lastPrice = undefined;
    expect(await empty.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
  });

  it('a price off the market grid is off-grid', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, takeIntent({ price: 5150 }), 'off-grid');
  });
});

describe('a take: the caps and the day cost (not exempt, as the close is)', () => {
  it('is held to the per-order cap', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, takeIntent({ count: 200 }), 'per-order-cap');
  });

  it('is held to the market cap and to the open-orders cap, and an earlier take in flight counts as resting', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': 300 };
    await expectRefused(h, takeIntent(), 'market-cap');
    const o = setup();
    o.s.positions = {};
    o.s.resting = [rest('R1', 'KXTEST-2', 'bid', 10), rest('R2', 'KXTEST-3', 'bid', 10), rest('R3', 'KXTEST-4', 'bid', 10)];
    await expectRefused(o, takeIntent(), 'open-orders-cap');
    // a take sent a moment ago and not listed (an immediate-or-cancel order never rests) counts toward the open orders, as a resting order does
    const t = setup();
    t.s.positions = {};
    t.s.resting = [rest('R1', 'KXTEST-2', 'bid', 10), rest('R2', 'KXTEST-3', 'bid', 10)];
    expect(await t.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    t.s.nowMs += 10_000;
    expect(await t.gateway.place(takeIntent())).toEqual({ kind: 'refused', reason: 'open-orders-cap' });
  });

  it('is held to never-flip: a far-side take over the position is refused, within it goes', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': 100 };
    h.s.resting = [rest('R1', 'KXTEST-1', 'ask')];
    await expectRefused(h, takeIntent({ action: 'sell', price: 4900 }), 'never-flip');
    const w = setup();
    w.s.positions = { 'KXTEST-1': 100 };
    expect(await w.gateway.place(takeIntent({ action: 'sell', price: 4900 }))).toMatchObject({ kind: 'placed' });
    // a second far-side take beside the first in flight would flip the position: the first is counted
    w.s.nowMs += 10_000;
    expect(await w.gateway.place(takeIntent({ action: 'sell', price: 4900 }))).toEqual({ kind: 'refused', reason: 'never-flip' });
  });

  it('counts its full cost in the day (read, committed in full) and is refused over the daily cap; a close reads no day', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    expect(h.s.dayCostCalls).toEqual([DATE]);
    expect(h.s.commits[0]!.maxCost).toBeGreaterThan(0);
    expect(h.s.commits[0]!.maxFee).toBeGreaterThan(0);
    const o = setup();
    o.s.positions = {};
    o.s.dayCost = DAILY_CAP;
    await expectRefused(o, takeIntent(), 'daily-cap');
    const c = setup();
    expect(await c.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
    expect(c.s.dayCostCalls).toEqual([]);
  });
});

describe('a take: the identical-order rule (check 12)', () => {
  it('the same take twice within 5 seconds is identical; after them it goes; a close is still exempt', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    h.s.nowMs += 2_000;
    expect(await h.gateway.place(takeIntent())).toEqual({ kind: 'refused', reason: 'identical' });
    expect(h.s.creates).toHaveLength(1);
    h.s.nowMs += 4_000;
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    const c = setup();
    expect(await c.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
    expect(await c.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
  });

  it('a refused take is not kept: the same take after a refusal is judged afresh', async () => {
    const h = setup();
    h.s.positions = {};
    await h.gateway.place(takeIntent({ price: 5000 }));
    expect(await h.gateway.place(takeIntent({ price: 5000 }))).toEqual({ kind: 'refused', reason: 'not-crossing' });
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
  });
});

describe('a take: the order group (checks 4 and 9), and the stops', () => {
  it('with no group for the market index it is no-order-group; and the trip rule of a close does not apply to it', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.group = undefined;
    await expectRefused(h, takeIntent(), 'no-order-group');
    const o = setup();
    o.s.positions = {};
    o.s.index = 2;
    o.s.groupFor = (i) => (i === 0 ? 'GRP1' : undefined);
    await expectRefused(o, takeIntent(), 'no-order-group');
    const t = setup();
    t.s.positions = {};
    t.s.tripped = true;
    expect(await t.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
  });

  it('a group replaced between the checks and the send withdraws the take: nothing is placed', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.onCommit = () => {
      h.s.group = 'GRP2';
    };
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
  });

  it.each([
    ['latched', { latch: { isLatched: () => true, onChange: () => () => undefined } }],
    ['locked', { tradingLocked: () => true }],
    ['production-off', { productionOrdersOn: () => false }],
    ['no-subaccount', { account: () => undefined }],
    ['trading-paused', { exchangeStatus: async () => ({ exchangeActive: true, tradingActive: false, shards: [] }) }],
    ['exchange-paused', { exchangeStatus: async () => ({ exchangeActive: false, tradingActive: true, shards: [] }) }],
    ['private-feed-down', { privateLive: () => false }],
    ['clock-unknown', { clock: { offsetMs: () => undefined, kalshiNow: () => NOW } }],
    ['book-not-live', { book: () => ({ feedLive: false, silentMs: 0, reliable: true, bestBid: 4900, bestAsk: 5100 }) }],
    ['orders-not-checked', { ordersChecked: () => false }],
  ] as [GatewayRefusal, Partial<GatewayOptions>][])('the stop %s refuses a take, nothing committed or sent', async (reason, over) => {
    const h = setup(over);
    h.s.positions = {};
    await expectRefused(h, takeIntent(), reason);
  });

  it('the latch set while the checks ran (the look again before the commit) refuses it, and nothing is committed', async () => {
    let latched = false;
    const h = setup({ latch: { isLatched: () => latched, onChange: () => () => undefined } });
    h.s.positions = {};
    h.s.onBook = (n) => {
      if (n === 2) latched = true;
    };
    await expectRefused(h, takeIntent(), 'latched');
  });

  it('the group lost while the checks ran (the look again before the commit) refuses it, and nothing is committed', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.onBook = (n) => {
      if (n === 2) h.s.group = undefined;
    };
    await expectRefused(h, takeIntent(), 'no-order-group');
  });
});

describe('a take: shard funding applies (Kenning\'s decision 42)', () => {
  const funding = (assessAnswers: unknown[], moveAnswers: unknown[] = [{ kind: 'moved' }]) => {
    let i = 0;
    let j = 0;
    const assess = vi.fn(async () => assessAnswers[Math.min(i++, assessAnswers.length - 1)]);
    const moveFor = vi.fn(async (_a?: unknown) => moveAnswers[Math.min(j++, moveAnswers.length - 1)]);
    return { assess, moveFor, funding: { assess, moveFor } as unknown as NonNullable<GatewayOptions['funding']> };
  };

  it('a take on a short shard waits for the move and then runs the whole gateway again; a second short is funding-short', async () => {
    const f = funding([{ kind: 'short' }, { kind: 'enough' }]);
    const h = setup({ funding: f.funding });
    h.s.positions = {};
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    expect(f.assess).toHaveBeenCalledTimes(2);
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    expect(h.s.creates).toHaveLength(1);
    const g = funding([{ kind: 'short' }]);
    const k = setup({ funding: g.funding });
    k.s.positions = {};
    await expectRefused(k, takeIntent(), 'funding-short');
    expect(g.moveFor).toHaveBeenCalledTimes(1);
  });

  it('after the move the take is judged on a fresh book: one that no longer crosses is refused not-crossing, nothing sent', async () => {
    const f = funding([{ kind: 'short' }]);
    const g = setup({ funding: f.funding });
    g.s.positions = {};
    f.moveFor.mockImplementation(async () => {
      g.s.bestAsk = 5300; // the book moved while the cash did: the price shown no longer reaches the best ask
      return { kind: 'moved' };
    });
    await expectRefused(g, takeIntent(), 'not-crossing');
  });

  it('asks for the maximum cost and fee of the market shard and account', async () => {
    const f = funding([{ kind: 'enough' }]);
    const h = setup({ funding: f.funding, account: () => 7 });
    h.s.positions = {};
    h.s.index = 3;
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'placed' });
    const c = h.s.commits[0]!;
    expect(f.assess).toHaveBeenCalledWith({ exchangeIndex: 3, account: 7, needMicro: c.maxCost + c.maxFee });
  });

  it('a stop set while the cash moved reports the stop word, not a funding word', async () => {
    let latched = false;
    const f = funding([{ kind: 'short' }]);
    f.moveFor.mockImplementation(async () => {
      latched = true;
      return { kind: 'moved' };
    });
    const h = setup({ funding: f.funding, latch: { isLatched: () => latched, onChange: () => () => undefined } });
    h.s.positions = {};
    expect(await h.gateway.place(takeIntent())).toEqual({ kind: 'refused', reason: 'latched' });
    expect(h.s.creates).toEqual([]);
  });
});

describe('a take is never resent', () => {
  const waiting = (h: Harness) => h.s.timers.filter((t) => !t.cleared && !t.fired);
  async function fireNext(h: Harness, atMs: number): Promise<void> {
    h.s.nowMs = atMs;
    const t = waiting(h)[0];
    expect(t).toBeDefined();
    t!.fired = true;
    t!.fn();
    await flush();
  }

  it('a take of unknown outcome is not sent again when the lookup finds nothing on Kalshi: it is ended as not placed (a close in the same case is resent)', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(takeIntent())).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(h.s.orders.get('key-1')).toMatchObject({ immediateClose: false, state: 'unknown' });
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.steps.flat().some((st) => st.orderKey === 'key-1' && st.kind === 'refused')).toBe(true);
    expect(h.s.logs).toContain('gateway: an order whose outcome was unknown was not found on Kalshi; it is ended as not placed');
    // a close is resent by the same lookup
    const c = setup();
    c.s.queue.push({ kind: 'unknown' });
    expect(await c.gateway.place(closeIntent())).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    await fireNext(c, NOW + 3_000);
    expect(c.s.creates).toHaveLength(2);
  });

  it('a resting order of unknown outcome is still resent (the take rule is its own)', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(restingIntent());
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]!.request).toMatchObject({ postOnly: true, timeInForce: 'good_till_canceled' });
  });
});

describe('a take: the outcomes the gateway returns', () => {
  it('a refusal that proves nothing was placed is not-placed, an unproven one is unknown (never a refusal)', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.queue.push(refusedCreate(400, 'invalid_order'));
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'not-placed' });
    h.s.nowMs += 10_000;
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(takeIntent())).toMatchObject({ kind: 'unknown' });
  });
});
