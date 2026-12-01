/**
 * The would-cross tests' shared harness (gateway-confirm-band.test.ts; the name is kept for the mutation scripts that point at it): the gateway built
 * over fakes (`setup`), the refusal check, the resting-order intent and the log lines. Named *-test-support so the budgets
 * check counts it as test code; only the tests import it.
 */
import { expect } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, KalshiOrder, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { createGateway, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';
import { createStoppingState, stoppingView } from './stopping-state';

export const NOW = 1_800_000_000_000;
export const DATE = '2026-11-18';
export const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

export const placedOutcome = (orderId: string): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 100, remainingCount: 0, tsMs: NOW });

/** A resting order: buy YES at 49 cents (a bid). */
export const restingIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'buy',
  price: 4900,
  count: 100,
  ...over,
});

export const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;
export const LINE_PLACED = 'gateway: an order was placed';

export const OPEN_STATES = ['committed', 'unknown', 'accepted', 'cancel-asked'];
export const MONO0 = 1_000;

export type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

export function setup(overrides: Overrides = {}) {
  const s = {
    nowMs: NOW,
    /** The gateway's steady clock (`alarmNow`). */
    mono: MONO0,
    keys: 0,
    /** The signed positions of the event's markets (0.01-contract units): flat, for a resting order. */
    positions: {} as Record<string, number>,
    resting: [] as KalshiOrder[],
    /** A book with no bid: no midpoint, and no last trade, so no centre. */
    bestBid: null as number | null,
    bestAsk: 5100 as number | null,
    /** A book of its own for a market, instead of the two above. */
    bookOf: undefined as undefined | ((ticker: string) => { bestBid: unknown; bestAsk: unknown }),
    lastPrice: undefined as number | undefined,
    /** The core's stopping state (a press of the kill switch under way, decision 43): `s.stopping.set(true)` refuses every new order `stopping`. */
    stopping: createStoppingState(false),
    /** Runs inside the book's read; `n` is its call number (1: the live-feed guard at 8, 2: the book read again at 11). */
    onBook: undefined as undefined | ((n: number) => void),
    bookCalls: 0,
    creates: [] as { request: OrderRequest; mayStillSend: boolean | undefined }[],
    queue: [] as CreateOutcome[],
    commits: [] as OrderCommitInput[],
    steps: [] as OrderStepInput[][],
    logs: [] as string[],
    orders: new Map<string, CommittedOrder>(),
    timers: [] as { fn: () => void; ms: number; cleared: boolean; fired: boolean }[],
  };
  const { ledger: ledgerOverrides, ...rest0 } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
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
    stopping: stoppingView(s.stopping),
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
    book: (ticker) => {
      s.bookCalls += 1;
      s.onBook?.(s.bookCalls);
      const b = s.bookOf?.(ticker) ?? { bestBid: s.bestBid, bestAsk: s.bestAsk };
      return { feedLive: true, silentMs: 0, reliable: true, bestBid: b.bestBid as number | null, bestAsk: b.bestAsk as number | null };
    },
    market: async (ticker) =>
      ({ ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], lastPrice: s.lastPrice }) as unknown as Market,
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
    alarmNow: () => s.mono,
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

export type Harness = ReturnType<typeof setup>;

/** A refusal: the result and the line; nothing committed or sent. */
export async function expectRefused(h: Harness, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await h.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(h.s.logs).toContain(refusedLine(reason));
  expect(h.s.creates).toEqual([]);
  expect(h.s.commits).toEqual([]);
}

export const HEX64 = /^[0-9a-f]{64}$/;
