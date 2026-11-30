/**
 * No native confirmation at the gateway (fluffyfiesta's decision 15, cut 2; fluffyfiesta's decision 28). A leftover `noConfirmation` on an intent is not read; an order that
 * once would have been asked about is placed in one pass; a take past its slippage limit is refused outright; a resend on a book that now
 * refuses it is refused with that word and tried again; and a gateway built with no `confirm` option works.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, OrderRequest } from '../kalshi/orders';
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

/** A resting order: buy YES at 49 cents (a bid), under the ask of 51. */
const restingIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 4900, count: 100, ...over });
/** A take: buy YES at the best ask of 51 cents. */
const takeIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 5100, count: 100, take: true, ...over });
/** An immediate close of a 2-contract YES position, 1 contract of it: sell YES at the best bid of 49 cents. */
const closeIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 4900, count: 100, close: true, ...over });

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;
const LINE_PLACED = 'gateway: an order was placed';
const LINE_CLOSE_PLACED = 'gateway: an immediate close was placed';
const OPEN_STATES = ['committed', 'unknown', 'accepted', 'cancel-asked'];

type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

function setup(overrides: Overrides = {}) {
  const s = {
    nowMs: NOW,
    keys: 0,
    positions: {} as Record<string, number>,
    bestBid: 4900 as number | null,
    bestAsk: 5100 as number | null,
    lastPrice: undefined as number | undefined,
    bookCalls: 0,
    creates: [] as OrderRequest[],
    queue: [] as CreateOutcome[],
    commits: [] as OrderCommitInput[],
    logs: [] as string[],
    marketCalls: 0,
    orders: new Map<string, CommittedOrder>(),
    timers: [] as { fn: () => void; ms: number; cleared: boolean; fired: boolean }[],
  };
  const { ledger: ledgerOverrides, ...rest } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      getHistoricalOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      historicalCutoff: async () => ({ kind: 'ok', ordersUpdatedMs: 0 }),
      create: async (request, opts) => {
        s.creates.push(request);
        if (opts?.mayStillSend?.() === false) return { kind: 'refused', status: 0, code: 'withdrawn' };
        return s.queue.shift() ?? placedOutcome(`ORD${s.creates.length}`);
      },
      cancel: async () => ({ kind: 'unknown' }),
    },
    latch: { isLatched: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: { orderGroupId: (i) => (i === 0 ? 'GRP1' : undefined), onOrderRefused: () => undefined, isTripped: () => false },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.commits.push(input);
        const kept = s.orders.get(input.orderKey);
        if (kept === undefined) {
          s.orders.set(input.orderKey, { ...input, committedAtMs: input.atMs, state: 'committed', stateAtMs: input.atMs, countedCost: input.maxCost, countedFee: input.maxFee, largestPaid: input.yesPrice, largestCount: input.count });
          return 'committed';
        }
        if (kept.state !== 'committed' && kept.state !== 'unknown') throw new Error('the order is not awaiting a resend');
        return 'repeat';
      },
      dayCost: async () => 0,
      latestLocalDate: async () => undefined,
      getOrder: async (key) => s.orders.get(key),
      openOrders: async () => [...s.orders.values()].filter((c) => OPEN_STATES.includes(c.state)),
      ...ledgerOverrides,
    },
    steps: {
      record: (steps: readonly OrderStepInput[]) => {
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
      return { feedLive: true, silentMs: 0, reliable: true, bestBid: s.bestBid, bestAsk: s.bestAsk };
    },
    market: async (ticker) => {
      s.marketCalls += 1;
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], lastPrice: s.lastPrice } as unknown as Market;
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
    ...rest,
  };
  return { s, options, gateway: createGateway(options) };
}

type Harness = ReturnType<typeof setup>;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** One pass of the gateway placed the order: one market read, the book read at 8 and at 11, one key, one commit, one send, one line. */
function expectOnePass(h: Harness, line: string): void {
  expect(h.s.marketCalls).toBe(1);
  expect(h.s.bookCalls).toBe(2);
  expect(h.s.keys).toBe(1);
  expect(h.s.commits).toHaveLength(1);
  expect(h.s.creates).toHaveLength(1);
  expect(h.s.logs).toEqual([line]);
}

describe('a leftover noConfirmation is not read (fluffyfiesta\'s decision 15, cut 2)', () => {
  const kinds = [
    ['a resting order', restingIntent(), {}],
    ['a take', takeIntent(), {}],
    ['an immediate close', closeIntent(), { 'KXTEST-1': 200 }],
  ] as const;
  const values = [true, false, 'x'] as const;
  const cases = kinds.flatMap(([name, intent, positions]) => values.map((value) => [name, value, intent, positions] as const));

  it.each(cases)('%s with noConfirmation %j is placed exactly as one without it, never malformed', async (_name, value, intent, positions) => {
    const plain = setup();
    plain.s.positions = { ...positions };
    const expected = await plain.gateway.place(intent);
    expect(expected).toMatchObject({ kind: 'placed', orderKey: 'key-1' });

    const h = setup();
    h.s.positions = { ...positions };
    const result = await h.gateway.place({ ...intent, noConfirmation: value } as never);
    expect(result).toEqual(expected);
    expect(h.s.commits).toEqual(plain.s.commits);
    expect(h.s.creates).toEqual(plain.s.creates);
    expect(h.s.logs).toEqual(plain.s.logs);
    expect(h.s.logs).not.toContain(refusedLine('malformed'));
  });
});

describe('an order that would once have been asked about is placed in one pass', () => {
  it.each([
    ['a YES bid at 20 cents, 30 cents under the midpoint of 50, improving the best bid of 10', restingIntent({ price: 2000 }), 'bid', 2000],
    ['a YES ask at 80 cents, 30 cents over the midpoint of 50, improving the best ask of 90', restingIntent({ action: 'sell', price: 8000 }), 'ask', 8000],
  ])('%s: one commit, one send', async (_name, intent, bookSide, yesPrice) => {
    const h = setup();
    h.s.bestBid = 1000;
    h.s.bestAsk = 9000;
    expect(await h.gateway.place(intent)).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expectOnePass(h, LINE_PLACED);
    expect(h.s.commits[0]).toMatchObject({ orderKey: 'key-1', bookSide, yesPrice, immediateClose: false });
    expect(h.s.creates[0]).toMatchObject({ clientOrderId: 'key-1', bookSide, yesPrice, postOnly: true, timeInForce: 'good_till_canceled', orderGroupId: 'GRP1' });
  });

  it('a YES bid whose own side is empty, with no last trade: one commit, one send', async () => {
    const h = setup();
    h.s.bestBid = null;
    h.s.bestAsk = 5100;
    h.s.lastPrice = undefined;
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expectOnePass(h, LINE_PLACED);
    expect(h.s.creates[0]).toMatchObject({ clientOrderId: 'key-1', bookSide: 'bid', yesPrice: 4900, postOnly: true });
  });
});

describe('a take one tick past its slippage limit is refused, never asked', () => {
  it.each([
    ['a YES buy at 55 cents, one tick over the limit of 54 (the best ask of 51 and 3 ticks)', takeIntent({ price: 5500 })],
    ['a YES sell at 45 cents, one tick under the limit of 46 (the best bid of 49 less 3 ticks)', takeIntent({ action: 'sell', price: 4500 })],
  ])('%s: slippage, nothing committed or sent', async (_name, intent) => {
    const h = setup();
    expect(await h.gateway.place(intent)).toEqual({ kind: 'refused', reason: 'slippage' satisfies GatewayRefusal });
    expect(h.s.commits).toEqual([]);
    expect(h.s.creates).toEqual([]);
    expect(h.s.keys).toBe(0);
    // one pass, ended by the refusal
    expect(h.s.marketCalls).toBe(1);
    expect(h.s.logs).toEqual([refusedLine('slippage')]);
  });
});

describe('a resend on a book that now refuses it is refused with that word and tried again, never asked', () => {
  const waiting = (h: Harness) => h.s.timers.filter((t) => !t.cleared && !t.fired);
  async function fireNext(h: Harness, atMs: number): Promise<void> {
    h.s.nowMs = atMs;
    const t = waiting(h)[0];
    expect(t).toBeDefined();
    t!.fired = true;
    t!.fn();
    await flush();
  }

  it('a resting order whose bid now reaches the ask: would-cross, tried again while fresh; back on its book it is resent', async () => {
    const h = setup();
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    h.s.bestBid = 4800;
    h.s.bestAsk = 4900; // the bid of 49 now reaches the ask
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.logs).toContain('gateway: a resend was refused (would-cross); it is tried again while the order is fresh');
    h.s.bestBid = 4900;
    h.s.bestAsk = 5100;
    await fireNext(h, NOW + 14_000);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]).toMatchObject({ clientOrderId: 'key-1', yesPrice: 4900, postOnly: true });
    expect(h.s.logs).toContain('gateway: an order was resent and placed');
    expect(h.s.keys).toBe(1);
    expect(h.s.logs.some((l) => l.includes('not-confirmed'))).toBe(false);
  });

  it('an immediate close now past its slippage limit: slippage, tried again while fresh; back within it the close is resent', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': 200 };
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(closeIntent())).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    h.s.bestBid = 5300; // the limit is now 50 cents: a sell at 49 is past it
    h.s.bestAsk = 5500;
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.logs).toContain('gateway: a resend was refused (slippage); it is tried again while the order is fresh');
    h.s.bestBid = 4900;
    h.s.bestAsk = 5100;
    await fireNext(h, NOW + 14_000);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]).toMatchObject({ clientOrderId: 'key-1', yesPrice: 4900, reduceOnly: true, timeInForce: 'immediate_or_cancel' });
    expect(h.s.logs).toContain('gateway: an immediate close was resent and placed');
    expect(h.s.logs.some((l) => l.includes('not-confirmed'))).toBe(false);
  });
});

describe('a gateway built with no confirm option', () => {
  it('places a resting order, a take and a close, the resting order one that would once have been asked about', async () => {
    const h = setup();
    expect('confirm' in h.options).toBe(false);
    h.s.bestBid = null; // no bid and no last trade
    h.s.bestAsk = 5100;
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    h.s.bestBid = 4900;
    h.s.nowMs += 10_000;
    expect(await h.gateway.place(takeIntent())).toEqual({ kind: 'placed', orderKey: 'key-2', orderId: 'ORD2' });
    h.s.nowMs += 10_000;
    h.s.positions = { 'KXTEST-1': 200 }; // the take filled: a position to close
    expect(await h.gateway.place(closeIntent())).toEqual({ kind: 'placed', orderKey: 'key-3', orderId: 'ORD3' });
    expect(h.s.commits).toHaveLength(3);
    expect(h.s.creates).toHaveLength(3);
    expect(h.s.logs).toEqual([LINE_PLACED, LINE_PLACED, LINE_CLOSE_PLACED]);
  });

  it('a confirm left on the options is never called: the order goes in one pass', async () => {
    const confirm = vi.fn(async () => false);
    const h = setup({ confirm } as never);
    h.s.bestBid = null;
    h.s.bestAsk = 5100;
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(confirm).not.toHaveBeenCalled();
    expectOnePass(h, LINE_PLACED);
  });
});
