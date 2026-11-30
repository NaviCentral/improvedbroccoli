/**
 * The gateway's closing-only flag for a resting order (step 9e-iii, KaDesk's decision 46 point 6: the one-action Close's put-back must never open or
 * flip a position). From the gateway's own fresh position read at check 10, a resting order with `closingOnly: true` is refused `not-a-close`
 * when the market is flat or the order is on the near side; never-flip applies as for any order; a non-boolean is malformed; false or absent
 * changes nothing; and an immediate close is unchanged by it. The lookup's resend of a closing-only order is judged as closing-only again, on
 * a fresh position read (the gateway remembers this run's closing-only keys: the store doesn't keep the flag).
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, KalshiOrder, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { createGateway, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

const NOW = 1_800_000_000_000;
const DATE = '2026-11-18';
const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const placedOutcome = (orderId: string): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 0, remainingCount: 100, tsMs: NOW });

/** A resting ask of 1 contract: sell YES at 52 cents, above the book's ask of 51 (the far side of a YES position). */
const askIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'sell',
  price: 5200,
  count: 100,
  ...over,
});
/** A resting bid of 1 contract: buy YES at 48 cents, below the book's bid of 49 (the far side of a NO position). */
const bidIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'buy',
  price: 4800,
  count: 100,
  ...over,
});

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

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
    /** Runs inside the book's read; `n` is its call number (1: the live-feed guard at 8, before check 10's position read). */
    onBook: undefined as undefined | ((n: number) => void),
    bookCalls: 0,
    positionReads: 0,
    creates: [] as { request: OrderRequest; mayStillSend: boolean | undefined }[],
    commits: [] as OrderCommitInput[],
    steps: [] as OrderStepInput[][],
    logs: [] as string[],
    orders: new Map<string, CommittedOrder>(),
    /** The lookup's timers, fired by hand. */
    timers: [] as { fn: () => void; ms: number; cleared: boolean; fired: boolean }[],
    /** The next creates' answers, one each (an empty queue places). */
    queue: [] as CreateOutcome[],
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
        s.creates.push({ request, mayStillSend: opts?.mayStillSend?.() });
        return s.queue.shift() ?? placedOutcome(`ORD${s.creates.length}`);
      },
      cancel: async () => ({ kind: 'unknown' }),
    },
    latch: { isLatched: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: {
      orderGroupId: () => 'GRP1',
      onOrderRefused: () => undefined,
      isTripped: () => false,
    },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.commits.push(input);
        // As the real store: the same key again (a resend) is a repeat, and the stored order stays as it is.
        if (s.orders.has(input.orderKey)) return 'repeat';
        s.orders.set(input.orderKey, { ...input, committedAtMs: input.atMs, state: 'committed', stateAtMs: input.atMs, countedCost: input.maxCost, countedFee: input.maxFee, largestPaid: input.yesPrice, largestCount: input.count });
        return 'committed';
      },
      dayCost: async () => 0,
      latestLocalDate: async () => undefined,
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
    market: async (ticker) =>
      ({ ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], lastPrice: undefined }) as unknown as Market,
    feeOf: async () => ({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: {
      positions: async () => {
        s.positionReads += 1;
        return { markets: Object.entries(s.positions).map(([ticker, position]) => ({ ticker, position })), events: [] } as never;
      },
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

describe('a closing-only resting order (check 10)', () => {
  it('an ask against a YES position is placed, as a resting order in the group', async () => {
    const h = setup();
    expect(await h.gateway.place(askIntent({ closingOnly: true }))).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(h.s.creates[0]!.request).toMatchObject({ bookSide: 'ask', yesPrice: 5200, count: 100, timeInForce: 'good_till_canceled', postOnly: true, reduceOnly: false, orderGroupId: 'GRP1' });
    expect(h.s.commits[0]?.immediateClose).toBe(false);
  });

  it('a bid against a NO position is placed (the far side of a NO position)', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': -200 };
    expect(await h.gateway.place(bidIntent({ closingOnly: true }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]!.request).toMatchObject({ bookSide: 'bid', yesPrice: 4800 });
  });

  it('is refused not-a-close when the market is flat, whichever side', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, askIntent({ closingOnly: true }), 'not-a-close');
    const g = setup();
    g.s.positions = {};
    await expectRefused(g, bidIntent({ closingOnly: true }), 'not-a-close');
  });

  it('is refused not-a-close when the market is absent from the positions read, which counts as flat', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-2': 200 };
    await expectRefused(h, askIntent({ closingOnly: true }), 'not-a-close');
  });

  it('is refused not-a-close on the near side: a bid against a YES position, an ask against a NO position', async () => {
    const h = setup();
    await expectRefused(h, bidIntent({ closingOnly: true }), 'not-a-close');
    const g = setup();
    g.s.positions = { 'KXTEST-1': -200 };
    await expectRefused(g, askIntent({ closingOnly: true }), 'not-a-close');
  });

  it('is judged on the gateway\'s own fresh position read at check 10, not an earlier one: a position that went flat between is refused', async () => {
    const h = setup();
    // the caller saw a YES position of 2 contracts; by check 8 it is gone
    h.s.onBook = (n) => {
      if (n === 1) h.s.positions = {};
    };
    await expectRefused(h, askIntent({ closingOnly: true }), 'not-a-close');
    expect(h.s.positionReads).toBe(1);
  });

  it('is judged on the gateway\'s fresh read: a position that flipped sides between is refused, and one that appeared between is placed', async () => {
    const flipped = setup();
    flipped.s.onBook = (n) => {
      if (n === 1) flipped.s.positions = { 'KXTEST-1': -200 };
    };
    await expectRefused(flipped, askIntent({ closingOnly: true }), 'not-a-close');
    const appeared = setup();
    appeared.s.positions = {};
    appeared.s.onBook = (n) => {
      if (n === 1) appeared.s.positions = { 'KXTEST-1': 200 };
    };
    expect(await appeared.gateway.place(askIntent({ closingOnly: true }))).toMatchObject({ kind: 'placed' });
  });

  it('never-flip still refuses one that passes the position: the far side\'s orders with this one must fit', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': 100 };
    h.s.resting = [rest('O1', 'KXTEST-1', 'ask')];
    await expectRefused(h, askIntent({ closingOnly: true }), 'never-flip');
    // the same intent with no far-side order resting fits
    const g = setup();
    g.s.positions = { 'KXTEST-1': 100 };
    expect(await g.gateway.place(askIntent({ closingOnly: true }))).toMatchObject({ kind: 'placed' });
  });

  it('the refusal is the only line, with nothing committed or sent', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, askIntent({ closingOnly: true }), 'not-a-close');
    expect(h.s.logs).toEqual([refusedLine('not-a-close')]);
  });
});

/** Lets every promise chain that can run, run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** Fires the lookup's oldest waiting timer at the PC time `atMs`, and lets the pass it starts run. */
async function fireNext(h: Harness, atMs: number): Promise<void> {
  h.s.nowMs = atMs;
  const waiting = h.s.timers.filter((t) => !t.cleared && !t.fired);
  expect(waiting.length).toBeGreaterThan(0);
  waiting[0]!.fired = true;
  waiting[0]!.fn();
  await flush();
}

const LINE_RESENT = 'gateway: an order was resent and placed';
const resendRefusedLine = (reason: string): string => `gateway: a resend was refused (${reason}); it is tried again while the order is fresh`;

describe('the lookup\'s resend of a closing-only order (step 9d-i with 9e-iii)', () => {
  it('a closing-only order whose outcome is unknown, with the position then flat: the resend is refused not-a-close and never sent', async () => {
    const h = setup();
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(askIntent({ closingOnly: true }))).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
    // the position went flat while the outcome was unknown
    h.s.positions = {};
    await fireNext(h, NOW + 3_000);
    expect(h.s.logs).toContain(resendRefusedLine('not-a-close'));
    expect(h.s.logs).not.toContain(LINE_RESENT);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
  });

  it('a closing-only order whose position flipped to the near side is refused the same way, and never sent', async () => {
    const h = setup();
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(askIntent({ closingOnly: true }));
    h.s.positions = { 'KXTEST-1': -200 };
    await fireNext(h, NOW + 3_000);
    expect(h.s.logs).toContain(resendRefusedLine('not-a-close'));
    expect(h.s.creates).toHaveLength(1);
  });

  it('a closing-only order with the position still held: the resend is placed, once, with the same client order ID', async () => {
    const h = setup();
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(askIntent({ closingOnly: true }));
    await fireNext(h, NOW + 3_000);
    expect(h.s.logs).toContain(LINE_RESENT);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]!.request).toMatchObject({ clientOrderId: 'key-1', bookSide: 'ask', yesPrice: 5200, count: 100, postOnly: true, reduceOnly: false });
    expect(h.s.keys).toBe(1);
  });

  it('a plain resting order (no closingOnly) from flat: the resend is unchanged, placed', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(askIntent())).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
    await fireNext(h, NOW + 3_000);
    expect(h.s.logs).toContain(LINE_RESENT);
    expect(h.s.logs.some((l) => l.includes('not-a-close'))).toBe(false);
    expect(h.s.creates).toHaveLength(2);
  });

  it('closingOnly false is a plain order too: its resend from flat is placed', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(askIntent({ closingOnly: false }));
    await fireNext(h, NOW + 3_000);
    expect(h.s.logs).toContain(LINE_RESENT);
    expect(h.s.creates).toHaveLength(2);
  });
});

describe('the closingOnly flag in the intent', () => {
  it.each([['yes'], [1], [0], [null], [{}], [[]]])('a non-boolean value %j is malformed', async (value) => {
    const h = setup();
    await expectRefused(h, askIntent({ closingOnly: value }), 'malformed');
  });

  it('false or absent changes nothing: a flat-market or near-side order is judged as any resting order', async () => {
    for (const over of [{ closingOnly: false }, {}, { closingOnly: undefined }]) {
      // flat: a resting order opens a position, as before
      const flat = setup();
      flat.s.positions = {};
      expect(await flat.gateway.place(askIntent(over))).toMatchObject({ kind: 'placed' });
      // the near side of a YES position: a resting bid adds, as before
      const near = setup();
      expect(await near.gateway.place(bidIntent(over))).toMatchObject({ kind: 'placed' });
    }
  });

  it('an immediate close is unchanged by it: closingOnly true or false, the same close is placed, and a flat one refused not-a-close', async () => {
    const close = (over: Record<string, unknown>): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 4900, count: 100, close: true, ...over });
    for (const closingOnly of [true, false]) {
      const h = setup();
      expect(await h.gateway.place(close({ closingOnly }))).toMatchObject({ kind: 'placed' });
      expect(h.s.creates[0]!.request).toMatchObject({ timeInForce: 'immediate_or_cancel', reduceOnly: true });
      const flat = setup();
      flat.s.positions = {};
      await expectRefused(flat, close({ closingOnly }), 'not-a-close');
    }
  });
});
