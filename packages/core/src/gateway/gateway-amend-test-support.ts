/**
 * The move's tests' shared harness (fluffyfiesta's decision 29 point 1; gateway.ts, "A move"): the gateway of gateway-confirm-test-support.ts with an amender (the
 * order read and the amend, both recorded and scripted) and the store's `addOrderStep` (recorded, raising the stored order's counted values as the
 * store does), over one stored resting order of improvedbroccoli's that Kalshi lists. Named *-test-support so the budgets check counts it as test
 * code; only the tests import it.
 */
import { expect } from 'vitest';
import type { AmendOutcome, AmendRequest, KalshiOrder, OrderRead } from '../kalshi/orders';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import type { CommittedOrder, OrderStepInput, OrderStepResult } from '../ledger/types';
import { DATE, MULTIPLIER, NOW, setup, type Overrides } from './gateway-confirm-test-support';
import type { AmendResult } from './gateway';

/** The stored order's key (a lower-case UUID) and its Kalshi order ID. */
export const KEY = '11111111-2222-4333-8444-555555555555';
export const ORDER_ID = 'ORD-MOVE-1';
export const TICKER = 'KXTEST-1';

const cost = (bookSide: 'bid' | 'ask', yesPrice: number, count: number): { maxCost: number; maxFee: number } => {
  const maxFee = maxOrderFee(MULTIPLIER, bookSide, yesPrice, count);
  if (maxFee === undefined) throw new Error('test setup: the fee did not price');
  return { maxCost: maxOrderCost(bookSide, yesPrice, count), maxFee };
};

/** The stored order: a YES bid at 40 cents for 1 contract, accepted and resting, committed a minute ago, counted at its commit. */
export function storedOrder(over: Partial<CommittedOrder> = {}): CommittedOrder {
  const bookSide = over.bookSide ?? 'bid';
  const yesPrice = over.yesPrice ?? 4000;
  const count = over.count ?? 100;
  const { maxCost, maxFee } = cost(bookSide, yesPrice, count);
  return {
    orderKey: KEY,
    source: 'improvedbroccoli',
    subaccount: 0,
    ticker: TICKER,
    eventTicker: 'KXTEST',
    bookSide,
    yesPrice,
    count,
    immediateClose: false,
    maxCost,
    maxFee,
    localDate: DATE,
    committedAtMs: NOW - 60_000,
    state: 'accepted',
    stateAtMs: NOW - 59_000,
    countedCost: maxCost,
    countedFee: maxFee,
    largestPaid: bookSide === 'bid' ? yesPrice : 10_000 - yesPrice,
    largestCount: count,
    orderId: ORDER_ID,
    ...over,
  };
}

/** The order as Kalshi reads it: resting, as stored, nothing filled. */
export function kalshiOrder(over: Partial<KalshiOrder> = {}): KalshiOrder {
  return {
    orderId: ORDER_ID,
    clientOrderId: KEY,
    ticker: TICKER,
    bookSide: 'bid',
    status: 'resting',
    yesPrice: 4000,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    subaccount: 0,
    ...over,
  };
}

/** A move of the stored order: to a YES price of 39 cents (a move's price is the YES price, fluffyfiesta's decision 30), still 1 contract. */
export const moveIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ orderKey: KEY, price: 3900, count: 100, ...over });

export const LINE_MOVED = 'gateway: an order was moved';
export const moveRefusedLine = (reason: string): string => `gateway: a move was refused (${reason})`;
export const moveNotMadeLine = (code: string): string => `gateway: a move was not made (${code})`;
export const LINE_MOVE_UNKNOWN = 'gateway: a move was sent and its outcome is unknown; the order is not moved again this run';

export type MoveOverrides = Overrides & { order?: Partial<CommittedOrder>; onKalshi?: Partial<KalshiOrder> };

/**
 * The gateway over the stored order. `m.read` scripts the order read (absent: the order as `m.onKalshi`); `m.amendQueue` the amends' answers
 * (empty: amended, naming the order); `m.rowAnswer` the store's answer to the amended row (absent: as the store would, `added` or `repeat`; an
 * Error: a throw). `amends`, `rows` and `reads` record what was asked. The order is in Kalshi's resting list (`h.s.resting`) and the store.
 */
export function moveSetup(overrides: MoveOverrides = {}) {
  const { order, onKalshi, ledger: ledgerOverrides, ...rest } = overrides;
  const m = {
    onKalshi: kalshiOrder(onKalshi),
    read: undefined as undefined | OrderRead | Error | (() => Promise<OrderRead>),
    amendQueue: [] as (AmendOutcome | Error)[],
    rowAnswer: undefined as undefined | OrderStepResult | Error,
    amends: [] as { request: AmendRequest; mayStillSend: boolean | undefined }[],
    rows: [] as OrderStepInput[],
    reads: [] as string[],
  };
  const h = setup({
    amender: {
      getOrder: async (orderId) => {
        m.reads.push(orderId);
        const r = m.read;
        if (r instanceof Error) throw r;
        if (typeof r === 'function') return r();
        return r ?? { kind: 'ok', order: m.onKalshi };
      },
      amend: async (request, opts) => {
        const may = opts?.mayStillSend?.();
        m.amends.push({ request, mayStillSend: may });
        if (may === false) return { kind: 'refused', status: 0, code: 'withdrawn' };
        const next = m.amendQueue.shift();
        if (next instanceof Error) throw next;
        return next ?? { kind: 'amended', orderId: request.orderId, tsMs: NOW };
      },
    },
    ...rest,
    ledger: {
      addOrderStep: async (row) => {
        m.rows.push(row);
        if (m.rowAnswer instanceof Error) throw m.rowAnswer;
        const held = h.s.orders.get(row.orderKey);
        if (held === undefined) return 'not-committed';
        const paid = held.bookSide === 'bid' ? (row.yesPrice ?? 0) : 10_000 - (row.yesPrice ?? 0);
        const rises = (row.maxCost ?? 0) > held.countedCost || (row.maxFee ?? 0) > held.countedFee || paid > held.largestPaid || (row.count ?? 0) > held.largestCount;
        if (rises) {
          h.s.orders.set(row.orderKey, {
            ...held,
            countedCost: Math.max(held.countedCost, row.maxCost ?? 0),
            countedFee: Math.max(held.countedFee, row.maxFee ?? 0),
            largestPaid: Math.max(held.largestPaid, paid),
            largestCount: Math.max(held.largestCount, row.count ?? 0),
          });
        }
        return m.rowAnswer ?? (rises ? 'added' : 'repeat');
      },
      ...ledgerOverrides,
    },
  });
  h.s.orders.set(KEY, storedOrder(order));
  h.s.resting.push(m.onKalshi);
  return { ...h, m };
}

export type MoveHarness = ReturnType<typeof moveSetup>;

/** A move refused before anything was sent: the result and the line, no amend sent, and no amended row written (refused before the commit). */
export async function expectMoveRefused(h: MoveHarness, intent: unknown, reason: string): Promise<void> {
  const result: AmendResult = await h.gateway.amend(intent);
  expect(result).toEqual({ kind: 'refused', reason });
  expect(h.s.logs).toContain(moveRefusedLine(reason));
  expect(h.m.amends).toEqual([]);
  expect(h.m.rows).toEqual([]);
}
