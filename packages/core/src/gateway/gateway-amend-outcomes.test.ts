/**
 * A move's send and what comes of it (gateway.ts, "A move"; fluffyfiesta's decision 29 point 1): the amend request as sent, its last looks (`mayStillSend`), the
 * result and line for each of Kalshi's answers, `amend-pending` while a move is in flight or its outcome unknown, a failed amend toward the error
 * alarm, the one audit row of each move, and a stopped gateway. Every check before the send passes here unless a test makes it fail.
 */
import { describe, expect, it } from 'vitest';
import type { AmendOutcome, AmendRequest } from '../kalshi/orders';
import type { AuditInput } from '../ledger/types';
import { NOW, restingIntent } from './gateway-confirm-test-support';
import type { GatewayOptions } from './gateway';
import {
  expectMoveRefused,
  KEY,
  kalshiOrder,
  LINE_MOVE_UNKNOWN,
  LINE_MOVED,
  moveIntent,
  moveNotMadeLine,
  moveSetup,
  ORDER_ID,
  type MoveHarness,
} from './gateway-amend-test-support';

const invalidOrder: AmendOutcome = { kind: 'refused', status: 400, code: 'invalid_order' as never };
const withdrawn: AmendOutcome = { kind: 'refused', status: 0, code: 'withdrawn' };

/** A promise settled from outside. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets promise chains run until `done` says so (at most 50 turns of the event loop). */
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 50 && !done(); i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** Kalshi's order client as the harness's, with each cancel recorded (the harness's own answers unknown and records nothing). */
function ordersRecordingCancels(h: () => MoveHarness, cancels: string[]): GatewayOptions['orders'] {
  return {
    getOrders: async (q) => {
      if (q.status !== 'resting') return { kind: 'ok', orders: [], cursor: '', skipped: 0 };
      const orders = h().s.resting.filter((k) => q.eventTicker === undefined || k.ticker.split('-')[0] === q.eventTicker);
      return { kind: 'ok', orders, cursor: '', skipped: 0 };
    },
    getHistoricalOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
    historicalCutoff: async () => ({ kind: 'ok', ordersUpdatedMs: 0 }),
    create: async () => ({ kind: 'unknown' }),
    cancel: async (orderId) => {
      cancels.push(orderId);
      return { kind: 'canceled', reducedBy: 100 };
    },
  };
}

describe('the amend request sent', () => {
  it('the stored order moved to the new yes price, with the key kept and no updated client order ID', async () => {
    const h = moveSetup();
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'amended', orderKey: KEY });
    expect(h.m.amends).toHaveLength(1);
    const request = h.m.amends[0]?.request;
    expect(request).toStrictEqual({ orderId: ORDER_ID, ticker: 'KXTEST-1', bookSide: 'bid', yesPrice: 3900, filledCount: 0, remainingCount: 100, clientOrderId: KEY, subaccount: 0 });
    expect(request).not.toHaveProperty('updatedClientOrderId');
  });

  it('a move written the old way, with a side (here NO at 61 cents), is malformed and sends nothing, never read as YES 61 (fluffyfiesta\'s decision 30)', async () => {
    const h = moveSetup();
    await expectMoveRefused(h, moveIntent({ side: 'no', price: 6100 }), 'malformed');
    expect(h.m.reads).toEqual([]);
  });

  it('what has filled is the fresh read of Kalshi, not the store', async () => {
    const h = moveSetup({ capsLifted: () => true, order: { count: 300 }, onKalshi: { fillCount: 100, remainingCount: 200, initialCount: 300 } });
    expect(await h.gateway.amend(moveIntent({ count: 200 }))).toEqual({ kind: 'amended', orderKey: KEY });
    expect(h.m.amends.map((a) => [a.request.filledCount, a.request.remainingCount])).toEqual([[100, 200]]);
  });
});

describe('the last looks right before the send (mayStillSend)', () => {
  it('a normal move: true', async () => {
    const h = moveSetup();
    await h.gateway.amend(moveIntent());
    expect(h.m.amends.map((a) => a.mayStillSend)).toEqual([true]);
  });

  type Flags = { group: string; alarm: boolean };
  it.each<[string, (h: MoveHarness, f: Flags) => void]>([
    ['a press of the kill switch is under way', (h) => h.s.stopping.set(true)],
    ["the order group of the order's market is replaced", (_h, f) => void (f.group = 'GRP2')],
    // decision 47 lets an immediate close through the alarm; a move stays refused
    ['the error alarm turns on', (_h, f) => void (f.alarm = true)],
  ])('%s between the commit and the send: false, the move is withdrawn, and the amended row stays', async (_name, stop) => {
    const flags: Flags = { group: 'GRP1', alarm: false };
    const h: MoveHarness = moveSetup({
      alarm: { on: () => flags.alarm, note: () => undefined },
      groups: { orderGroupId: () => flags.group, onOrderRefused: () => undefined, isTripped: () => false },
      ledger: {
        addOrderStep: async (row) => {
          h.m.rows.push(row);
          stop(h, flags);
          return 'added';
        },
      },
    });
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'not-amended', orderKey: KEY, code: 'withdrawn' });
    expect(h.m.amends.map((a) => a.mayStillSend)).toEqual([false]);
    expect(h.s.logs).toContain(moveNotMadeLine('withdrawn'));
    expect(h.m.rows).toHaveLength(1);
  });
});

describe("Kalshi's answer", () => {
  it('amended, with the counts Kalshi gave: amended with them, and the line', async () => {
    const h = moveSetup();
    h.m.amendQueue.push({ kind: 'amended', orderId: ORDER_ID, filledByAmend: 0, remainingCount: 100, tsMs: NOW });
    expect(await h.gateway.amend(moveIntent())).toStrictEqual({ kind: 'amended', orderKey: KEY, filledByAmend: 0, remainingCount: 100 });
    expect(h.s.logs).toContain(LINE_MOVED);
  });

  it('amended, with no counts: amended with no count keys at all (unknown, never 0)', async () => {
    const h = moveSetup();
    h.m.amendQueue.push({ kind: 'amended', orderId: ORDER_ID, tsMs: NOW });
    expect(await h.gateway.amend(moveIntent())).toStrictEqual({ kind: 'amended', orderKey: KEY });
    expect(h.s.logs).toContain(LINE_MOVED);
  });

  it("Kalshi's refusal: not amended with its code and line, and the amended row stays", async () => {
    const h = moveSetup();
    h.m.amendQueue.push(invalidOrder);
    expect(await h.gateway.amend(moveIntent())).toStrictEqual({ kind: 'not-amended', orderKey: KEY, code: 'invalid_order' });
    expect(h.s.logs).toContain(moveNotMadeLine('invalid_order'));
    expect(h.m.rows).toHaveLength(1);
  });

  it.each<[string, AmendOutcome | Error]>([
    ['an unknown outcome', { kind: 'unknown' }],
    ['a throw from the amend', new Error('socket hang up')],
  ])('%s: unknown, and the line', async (_name, answer) => {
    const h = moveSetup();
    h.m.amendQueue.push(answer);
    expect(await h.gateway.amend(moveIntent())).toStrictEqual({ kind: 'unknown', orderKey: KEY });
    expect(h.s.logs).toContain(LINE_MOVE_UNKNOWN);
  });
});

describe('amend-pending', () => {
  it('after an unknown outcome, the next move of the order is refused amend-pending, with nothing read or sent', async () => {
    const h = moveSetup();
    h.m.amendQueue.push({ kind: 'unknown' });
    await h.gateway.amend(moveIntent());
    const reads = h.m.reads.length;
    expect(await h.gateway.amend(moveIntent({ price: 3800 }))).toEqual({ kind: 'refused', reason: 'amend-pending' });
    expect(h.m.amends).toHaveLength(1);
    expect(h.m.rows).toHaveLength(1);
    expect(h.m.reads).toHaveLength(reads);
  });

  it('after an unknown outcome, a cancel of the order still goes', async () => {
    const cancels: string[] = [];
    const h: MoveHarness = moveSetup({ orders: ordersRecordingCancels(() => h, cancels) });
    h.m.amendQueue.push({ kind: 'unknown' });
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'unknown', orderKey: KEY });
    expect(await h.gateway.cancel(KEY)).toEqual({ kind: 'canceled' });
    expect(cancels).toEqual([ORDER_ID]);
  });

  it.each<[string, AmendOutcome, number]>([
    ['amended', { kind: 'amended', orderId: ORDER_ID, tsMs: NOW }, 3900],
    ['not amended', invalidOrder, 4000],
  ])('after %s, the order may be moved again', async (_name, answer, nowOnKalshi) => {
    const h = moveSetup();
    h.m.amendQueue.push(answer);
    await h.gateway.amend(moveIntent());
    h.m.onKalshi = kalshiOrder({ yesPrice: nowOnKalshi });
    expect(await h.gateway.amend(moveIntent({ price: 3800 }))).toEqual({ kind: 'amended', orderKey: KEY });
    expect(h.m.amends.map((a) => a.request.yesPrice)).toEqual([3900, 3800]);
  });

  it('while a move is in flight, a second move of the order is refused amend-pending; once the first is answered, a third goes', async () => {
    const first = deferred<AmendOutcome>();
    const sent: AmendRequest[] = [];
    const h: MoveHarness = moveSetup({
      amender: {
        getOrder: async () => ({ kind: 'ok', order: h.m.onKalshi }),
        amend: async (request) => {
          sent.push(request);
          return sent.length === 1 ? first.promise : { kind: 'amended', orderId: request.orderId, tsMs: NOW };
        },
      },
    });
    const moving = h.gateway.amend(moveIntent());
    await until(() => sent.length === 1);
    expect(sent).toHaveLength(1);
    expect(await h.gateway.amend(moveIntent({ price: 3800 }))).toEqual({ kind: 'refused', reason: 'amend-pending' });
    expect(sent).toHaveLength(1);
    first.resolve({ kind: 'amended', orderId: ORDER_ID, tsMs: NOW });
    expect(await moving).toEqual({ kind: 'amended', orderKey: KEY });
    h.m.onKalshi = kalshiOrder({ yesPrice: 3900 });
    expect(await h.gateway.amend(moveIntent({ price: 3700 }))).toEqual({ kind: 'amended', orderKey: KEY });
    expect(sent.map((r) => r.yesPrice)).toEqual([3900, 3700]);
  });
});

describe('the error alarm', () => {
  /** Five moves of the order, each to a new price (no `no-change`, no identical order), each answered from `answers`. */
  const fiveMoves = async (h: MoveHarness, answers: (AmendOutcome | Error)[]): Promise<void> => {
    h.m.amendQueue.push(...answers);
    for (const price of [3900, 3800, 3700, 3600, 3500]) await h.gateway.amend(moveIntent({ price }));
    expect(h.m.amends).toHaveLength(5);
  };

  it("five moves Kalshi refused with a status within 60 s turn it on: a new order is refused error-alarm", async () => {
    const h = moveSetup();
    await fiveMoves(h, [invalidOrder, invalidOrder, invalidOrder, invalidOrder, invalidOrder]);
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('five withdrawn moves (status 0) do not: a new order is placed', async () => {
    const h = moveSetup();
    await fiveMoves(h, [withdrawn, withdrawn, withdrawn, withdrawn, withdrawn]);
    expect(await h.gateway.place(restingIntent())).toMatchObject({ kind: 'placed' });
  });

  it.each<[string, AmendOutcome | Error]>([
    ['an unknown outcome', { kind: 'unknown' }],
    ['a throw from the amend', new Error('socket hang up')],
  ])('%s counts too: after four refusals, it turns the alarm on', async (_name, last) => {
    const h = moveSetup();
    await fiveMoves(h, [invalidOrder, invalidOrder, invalidOrder, invalidOrder, last]);
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });
});

describe('the audit row', () => {
  const ROW = { atMs: NOW, source: 'core', kind: 'intent', orderKey: KEY, ticker: 'KXTEST-1' } as const;

  it.each<[string, AmendOutcome | undefined, Record<string, unknown>, Record<string, unknown>]>([
    ['amended', undefined, moveIntent(), { outcome: 'amended' }],
    ['refused before the send', undefined, moveIntent({ price: 4000 }), { outcome: 'amend-refused', code: 'no-change' }],
    ['not amended', invalidOrder, moveIntent(), { outcome: 'not-amended', code: 'invalid_order' }],
    ['unknown', { kind: 'unknown' }, moveIntent(), { outcome: 'amend-unknown' }],
  ])('a move %s: exactly one row, with its outcome and code and nothing else (no price, no count)', async (_name, answer, intent, outcome) => {
    const rows: AuditInput[] = [];
    const h = moveSetup({ audit: (row) => void rows.push(row) });
    if (answer !== undefined) h.m.amendQueue.push(answer);
    await h.gateway.amend(intent);
    expect(rows).toStrictEqual([{ ...ROW, ...outcome }]);
  });

  it('a malformed intent: one row, amend-refused malformed, with no key and no market', async () => {
    const rows: AuditInput[] = [];
    const h = moveSetup({ audit: (row) => void rows.push(row) });
    await h.gateway.amend(moveIntent({ price: 0 }));
    expect(rows).toStrictEqual([{ atMs: NOW, source: 'core', kind: 'intent', outcome: 'amend-refused', code: 'malformed' }]);
  });
});

describe('a stopped gateway', () => {
  it('a move after stop() is refused stopped, with nothing read or sent', async () => {
    const h = moveSetup();
    h.gateway.stop();
    await expectMoveRefused(h, moveIntent(), 'stopped');
    expect(h.m.reads).toEqual([]);
  });
});

describe('the review fixes', () => {
  it.each(['exceeded_order_group_contracts_limit', 'order_group_not_found'])('a move Kalshi refused %s tells the group keeper, as a create does', async (code) => {
    const told: [string, string][] = [];
    const h = moveSetup({ groups: { orderGroupId: () => 'GRP1', onOrderRefused: (g, c) => void told.push([g, c]), isTripped: () => false } });
    h.m.amendQueue.push({ kind: 'refused', status: 400, code: code as never });
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'not-amended', orderKey: KEY, code });
    expect(told).toEqual([['GRP1', code]]);
  });

  it("a move Kalshi refused not_found doesn't tell the keeper: for an amend it names the order, not the group", async () => {
    const told: [string, string][] = [];
    const h = moveSetup({ groups: { orderGroupId: () => 'GRP1', onOrderRefused: (g, c) => void told.push([g, c]), isTripped: () => false } });
    h.m.amendQueue.push({ kind: 'refused', status: 404, code: 'not_found' as never });
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'not-amended', orderKey: KEY, code: 'not_found' });
    expect(told).toEqual([]);
  });

  // (the harness answers its default for an empty queue entry, so the odd answers here are ones it hands on as they are)
  it.each([7, 'amended', {}, { kind: 'moved' }])('an answer that is not one of the client\'s three (%s) is unknown, never refused: the order is held', async (odd) => {
    const h = moveSetup();
    h.m.amendQueue.push(odd as never);
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'unknown', orderKey: KEY });
    expect(h.s.logs).toContain(LINE_MOVE_UNKNOWN);
    await expectMoveRefused({ ...h, m: { ...h.m, amends: [], rows: [] } }, moveIntent({ price: 3800 }), 'amend-pending');
  });

  it.each([null, undefined])('an amend that answers %s (it may have gone out) is unknown, never refused, and counts toward the error alarm', async (odd) => {
    const h = moveSetup({ amender: { getOrder: async () => ({ kind: 'ok', order: kalshiOrder() }), amend: async () => odd as never } });
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'unknown', orderKey: KEY });
    expect(h.s.logs).toContain(LINE_MOVE_UNKNOWN);
    await expectMoveRefused({ ...h, m: { ...h.m, amends: [], rows: [] } }, moveIntent({ price: 3800 }), 'amend-pending');
  });
});
