/**
 * A move's fresh read and what it is judged on (fluffyfiesta's decision 29 point 1; gateway.ts, "A move"): the order read again from Kalshi by its order ID at
 * check 9, anything but an order still resting as the store has it refusing the move (`order-changed`, or `orders-unreadable` for a read that
 * fails, throws or misses its deadline); the sizes judged against that read (no growing, no empty move, the per-order cap on what has filled
 * plus what will rest); the exposure checks with the order left out of Kalshi's lists and judged once at what rests now; and a Close's put-back
 * judged closing-only again in the run that placed it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KalshiOrder, OrderRead } from '../kalshi/orders';
import { READ_DEADLINE_MS } from './gateway';
import { expectMoveRefused, kalshiOrder, LINE_MOVED, moveIntent, moveSetup, ORDER_ID, type MoveHarness, type MoveOverrides } from './gateway-amend-test-support';
import { NOW, restingIntent } from './gateway-confirm-test-support';

/** A move that passed every check: Kalshi was asked once, and the order moved. */
async function expectMoved(h: MoveHarness, intent: unknown = moveIntent()): Promise<void> {
  const result = await h.gateway.amend(intent);
  expect(result.kind).toBe('amended');
  expect(h.s.logs).toContain(LINE_MOVED);
  expect(h.m.amends).toHaveLength(1);
}

describe('a move: the fresh read of the order on Kalshi', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the order once, by its Kalshi order ID', async () => {
    const h = moveSetup();
    await expectMoved(h);
    expect(h.m.reads).toEqual([ORDER_ID]);
  });

  it.each<[string, OrderRead | Error]>([
    ['a read that failed', { kind: 'failed', code: 'unreadable' }],
    ['a read that threw', new Error('network down')],
  ])('refuses it orders-unreadable on %s', async (_name, read) => {
    const h = moveSetup();
    h.m.read = read;
    await expectMoveRefused(h, moveIntent(), 'orders-unreadable');
  });

  it('refuses it orders-unreadable when the read does not answer within its 20 s deadline', async () => {
    vi.useFakeTimers();
    const h = moveSetup();
    h.m.read = () => new Promise<OrderRead>(() => undefined);
    const result = h.gateway.amend(moveIntent());
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(await result).toEqual({ kind: 'refused', reason: 'orders-unreadable' });
    expect(h.m.amends).toEqual([]);
    expect(h.m.rows).toEqual([]);
  });

  it('refuses it order-changed when Kalshi no longer has the order (not-found)', async () => {
    const h = moveSetup();
    h.m.read = { kind: 'not-found' };
    await expectMoveRefused(h, moveIntent(), 'order-changed');
  });

  it.each<[string, Partial<KalshiOrder>]>([
    ['canceled', { status: 'canceled' }],
    ['executed', { status: 'executed' }],
    ['in another market', { ticker: 'KXTEST-2' }],
    ['on the other book side', { bookSide: 'ask' }],
    ['under another client order ID', { clientOrderId: '99999999-2222-4333-8444-555555555555' }],
    ['in another subaccount', { subaccount: 1 }],
    ['with a fill count of -1', { fillCount: -1 }],
    ['with a fill count of 1.5', { fillCount: 1.5 }],
    ['with nothing left resting', { remainingCount: 0 }],
    ['under another order ID', { orderId: 'ORD-OTHER' }],
  ])('refuses it order-changed when Kalshi reads it %s', async (_name, onKalshi) => {
    const h = moveSetup();
    h.m.read = { kind: 'ok', order: kalshiOrder(onKalshi) };
    await expectMoveRefused(h, moveIntent(), 'order-changed');
  });

  it('passes a read that names no subaccount (Kalshi did not say)', async () => {
    const h = moveSetup();
    const { subaccount: _dropped, ...noSubaccount } = kalshiOrder();
    h.m.read = { kind: 'ok', order: noSubaccount as KalshiOrder };
    await expectMoved(h);
  });
});

describe('a move: the sizes, judged against the fresh read', () => {
  it('refuses it amend-grows when the count asked is above what rests now', async () => {
    // The caps lifted, so the per-order cap (1 contract) does not answer first.
    const h = moveSetup({ capsLifted: () => true, order: { count: 200 }, onKalshi: { remainingCount: 100, initialCount: 200 } });
    await expectMoveRefused(h, moveIntent({ count: 200 }), 'amend-grows');
  });

  it('refuses it no-change at the price and count Kalshi reads now, even where the store has another price', async () => {
    const h = moveSetup({ onKalshi: { yesPrice: 3900 } });
    await expectMoveRefused(h, moveIntent({ price: 3900, count: 100 }), 'no-change');
  });

  it('moves it to the store price when Kalshi reads another (the read, not the store, is what rests now)', async () => {
    const h = moveSetup({ onKalshi: { yesPrice: 3900 } });
    await expectMoved(h, moveIntent({ price: 4000, count: 100 }));
  });

  it('refuses it per-order-cap when what has filled plus what will rest is above the cap', async () => {
    const h = moveSetup({ order: { count: 200 }, onKalshi: { fillCount: 100, remainingCount: 100, initialCount: 200 } });
    await expectMoveRefused(h, moveIntent({ price: 3900, count: 100 }), 'per-order-cap');
  });

  it('moves it to a smaller count when what has filled plus the new count is within the cap', async () => {
    const h = moveSetup({ order: { count: 200 }, onKalshi: { fillCount: 0, remainingCount: 200, initialCount: 200 } });
    await expectMoved(h, moveIntent({ price: 3900, count: 100 }));
    expect(h.m.amends[0]?.request).toMatchObject({ orderId: ORDER_ID, remainingCount: 100, filledCount: 0 });
  });
});

describe('a move: the exposure checks, the order left out and judged at what rests now', () => {
  /** Two other resting orders of the account beside the moved one: three listed, the open-orders cap's 3. */
  const atTheOpenOrdersCap = (): MoveHarness => {
    const h = moveSetup();
    h.s.resting.push(
      kalshiOrder({ orderId: 'ORD-OTHER-1', clientOrderId: '', ticker: 'KXTEST-2', bookSide: 'ask', yesPrice: 6000 }),
      kalshiOrder({ orderId: 'ORD-OTHER-2', clientOrderId: '', ticker: 'KXELSE-1', yesPrice: 2000 }),
    );
    return h;
  };

  it('counts the moved order once against the open-orders cap: three listed with it, the move passes', async () => {
    const h = atTheOpenOrdersCap();
    await expectMoved(h);
  });

  it('refuses a new order open-orders-cap in the same state (the cap is really full)', async () => {
    const h = atTheOpenOrdersCap();
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'refused', reason: 'open-orders-cap' });
  });

  it('passes never-flip for an order on the far side of a NO position that it fits', async () => {
    const h = moveSetup();
    h.s.positions['KXTEST-1'] = -100;
    await expectMoved(h);
  });

  it('refuses it never-flip when the order resting now is larger than the position it closes, even moved smaller (fail closed)', async () => {
    // A YES bid of 2 contracts against a NO position of 1: judged at the 2 that rest now, not the 1 asked.
    const h = moveSetup({ order: { count: 200 }, onKalshi: { remainingCount: 200, initialCount: 200 } });
    h.s.positions['KXTEST-1'] = -100;
    await expectMoveRefused(h, moveIntent({ price: 3900, count: 100 }), 'never-flip');
  });

  it.each<[string, MoveOverrides, string]>([
    [
      "the store's open orders cannot be read",
      {
        ledger: {
          openOrders: async () => {
            throw new Error('store down');
          },
        },
      },
      'store-failed',
    ],
    [
      'the positions cannot be read',
      {
        portfolio: {
          positions: async () => {
            throw new Error('positions down');
          },
          userDataTimestamp: async () => NOW + 200_000,
        },
      },
      'positions-unreadable',
    ],
  ])('refuses it when %s', async (_name, overrides, reason) => {
    await expectMoveRefused(moveSetup(overrides), moveIntent(), reason);
  });
});

describe("a move: a Close's put-back, judged closing-only again in the run that placed it", () => {
  const PUT_KEY = '22222222-3333-4444-8555-666666666666';
  const PUT_ID = 'ORD-PUT-1';

  /** The put-back placed while holding NO (its far side), accepted and resting on Kalshi; the harness's own stored order taken away. */
  async function putBackPlaced(): Promise<MoveHarness> {
    const h = moveSetup({ newOrderKey: () => PUT_KEY });
    h.s.orders.clear();
    h.s.resting.length = 0;
    h.s.positions['KXTEST-1'] = -100;
    h.s.queue.push({ kind: 'placed', orderId: PUT_ID, fillCount: 0, remainingCount: 100, tsMs: NOW });
    const placed = await h.gateway.place({ ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 3800, count: 100, closingOnly: true });
    expect(placed).toMatchObject({ kind: 'placed' });
    const held = h.s.orders.get(PUT_KEY);
    if (held === undefined) throw new Error('test setup: the put-back was not stored');
    h.s.orders.set(PUT_KEY, { ...held, state: 'accepted', orderId: PUT_ID });
    const onKalshi = kalshiOrder({ orderId: PUT_ID, clientOrderId: PUT_KEY, yesPrice: 3800 });
    h.m.read = { kind: 'ok', order: onKalshi };
    h.s.resting.push(onKalshi);
    return h;
  }

  it('moves it while the position it closes is still held', async () => {
    const h = await putBackPlaced();
    await expectMoved(h, moveIntent({ orderKey: PUT_KEY, price: 3700 }));
  });

  it('refuses it not-a-close once the market is flat', async () => {
    const h = await putBackPlaced();
    h.s.positions = {};
    await expectMoveRefused(h, moveIntent({ orderKey: PUT_KEY, price: 3700 }), 'not-a-close');
  });
});
