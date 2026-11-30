/**
 * A move's checks (fluffyfiesta's decision 29 point 1; gateway.ts, "A move"): the intent's exact shape (`malformed`), check 0 on the order itself from the store,
 * the checks a move shares with a new resting order, the per-order cap while the caps are lifted, and the lift looked at again right before the
 * commit (`caps-restored`). Every refusal here sends no amend and writes no amended row.
 */
import { describe, expect, it } from 'vitest';
import type { Market } from '../kalshi/types';
import type { CommittedOrder } from '../ledger/types';
import { KEY, TICKER, expectMoveRefused, moveIntent, moveSetup, type MoveHarness, type MoveOverrides } from './gateway-amend-test-support';
import { NOW } from './gateway-confirm-test-support';

describe("a move's intent is exactly { orderKey, price, count }, the price the YES price (fluffyfiesta's decision 30)", () => {
  const malformed: [string, unknown][] = [
    // (the stored key is all digits, so an upper-case key needs letters of its own)
    ['an upper-case key', moveIntent({ orderKey: 'ABCDEF01-2222-4333-8444-555555555555' })],
    ['a key that is not a UUID', moveIntent({ orderKey: 'not-a-key' })],
    // a side is the old framing (its price may be a NO price), refused whatever its value, never read as YES
    ["a side of 'yes'", moveIntent({ side: 'yes' })],
    ["a side of 'no'", moveIntent({ side: 'no', price: 6100 })],
    ['a side present with no value', moveIntent({ side: undefined })],
    ['price 0', moveIntent({ price: 0 })],
    ['price 10000', moveIntent({ price: 10_000 })],
    ['price 39.5', moveIntent({ price: 39.5 })],
    ['count 0', moveIntent({ count: 0 })],
    ['count 150 (not whole contracts)', moveIntent({ count: 150 })],
    ['count -100', moveIntent({ count: -100 })],
    ['null', null],
    ['an array', [moveIntent()]],
    ['a string', 'move it'],
  ];
  it.each(malformed)('%s is refused malformed', async (_name, intent) => {
    await expectMoveRefused(moveSetup(), intent, 'malformed');
  });

  const extras: [string, Record<string, unknown>][] = [
    ['postOnly: false', { postOnly: false }],
    ["ticker: 'OTHER'", { ticker: 'OTHER' }],
  ];
  it.each(extras)('an extra field (%s) is not read: the move passes and is sent for the stored market, as without it', async (_name, extra) => {
    const plain = moveSetup();
    expect((await plain.gateway.amend(moveIntent())).kind).toBe('amended');
    const h = moveSetup();
    expect(await h.gateway.amend(moveIntent(extra))).toEqual({ kind: 'amended', orderKey: KEY });
    expect(h.m.amends).toHaveLength(1);
    expect(h.m.amends[0]?.request.ticker).toBe(TICKER);
    expect(h.m.amends[0]?.request).toEqual(plain.m.amends[0]?.request);
  });
});

describe('check 0: the order itself, from the store', () => {
  it('an unknown key is no-such-order', async () => {
    await expectMoveRefused(moveSetup(), moveIntent({ orderKey: '99999999-2222-4333-8444-555555555555' }), 'no-such-order');
  });

  it("an order placed on Kalshi's site (source kalshi) is placed-elsewhere", async () => {
    await expectMoveRefused(moveSetup({ order: { source: 'kalshi' } }), moveIntent(), 'placed-elsewhere');
  });

  it('an immediate close is not-resting', async () => {
    await expectMoveRefused(moveSetup({ order: { immediateClose: true } }), moveIntent(), 'not-resting');
  });

  const notAccepted: CommittedOrder['state'][] = ['committed', 'unknown', 'cancel-asked', 'canceled', 'executed', 'refused'];
  it.each(notAccepted)('an order in state %s is not-resting', async (state) => {
    await expectMoveRefused(moveSetup({ order: { state } }), moveIntent(), 'not-resting');
  });

  it('an accepted order with no Kalshi order ID is not-accepted', async () => {
    await expectMoveRefused(moveSetup({ order: { orderId: undefined } }), moveIntent(), 'not-accepted');
  });

  it('an order committed in another account than the trading one is no-subaccount', async () => {
    await expectMoveRefused(moveSetup({ order: { subaccount: 1 }, account: () => 0 }), moveIntent(), 'no-subaccount');
  });

  it('no amender is amend-off', async () => {
    await expectMoveRefused(moveSetup({ amender: undefined }), moveIntent(), 'amend-off');
  });

  it("a store without addOrderStep is amend-off", async () => {
    await expectMoveRefused(moveSetup({ ledger: { addOrderStep: undefined } }), moveIntent(), 'amend-off');
  });

  it('a stopped gateway is stopped', async () => {
    const h = moveSetup();
    h.gateway.stop();
    await expectMoveRefused(h, moveIntent(), 'stopped');
  });
});

describe('a move faces the checks of a new resting order', () => {
  const closedMarket = async (ticker: string): Promise<Market> =>
    ({ ticker, eventTicker: 'KXTEST', status: 'closed', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] }) as unknown as Market;
  const cases: [string, MoveOverrides, ((h: MoveHarness) => void) | undefined][] = [
    ['production-off', { productionOrdersOn: () => false }, undefined],
    ['simulated', { synthetic: true }, undefined],
    ['cancels-only', { ordersAllowed: () => false }, undefined],
    ['latched', {}, (h) => void (h.s.latched = true)],
    ['locked', { tradingLocked: () => true }, undefined],
    ['no-order-group', { groups: { orderGroupId: () => undefined, onOrderRefused: () => undefined, isTripped: () => false } }, undefined],
    ['trading-paused', { exchangeStatus: async () => ({ exchangeActive: true, tradingActive: false, shards: [] }) }, undefined],
    ['clock-off', { clock: { offsetMs: () => 6000, kalshiNow: () => NOW } }, undefined],
    ['private-feed-stale', { privateSilentMs: () => 31_000 }, undefined],
    ['book-not-watched', { book: () => undefined }, undefined],
    ['market-not-active', { market: closedMarket }, undefined],
    ['orders-not-checked', { ordersChecked: () => false }, undefined],
  ];
  it.each(cases)('%s', async (reason, overrides, prepare) => {
    const h = moveSetup(overrides);
    prepare?.(h);
    await expectMoveRefused(h, moveIntent(), reason);
  });
});

describe('the caps lifted (KaDesk\'s decision 59): the per-order cap on what has filled plus what will rest is 100 contracts', () => {
  // 1 contract filled of 3; 2 rest. Moving the 2 to a new price makes the order's total 3 contracts, over the per-order cap of 1.
  const partFilled: MoveOverrides = { order: { count: 300 }, onKalshi: { fillCount: 100, remainingCount: 200, initialCount: 300 } };
  const move = moveIntent({ count: 200 });

  it('lifted, a move whose fill count plus count is over 1 contract passes', async () => {
    const h = moveSetup({ ...partFilled, capsLifted: () => true });
    expect(await h.gateway.amend(move)).toEqual({ kind: 'amended', orderKey: KEY });
    expect(h.m.amends).toHaveLength(1);
    expect(h.m.amends[0]?.request).toMatchObject({ filledCount: 100, remainingCount: 200 });
  });

  it('not lifted, the same move is per-order-cap', async () => {
    await expectMoveRefused(moveSetup(partFilled), move, 'per-order-cap');
  });

  it('lifted at the move\'s start but restored before the commit, the move is caps-restored', async () => {
    let lifted = true;
    const h = moveSetup({
      ...partFilled,
      capsLifted: () => lifted,
      ledger: {
        // read after the caps' first look and before the last one
        dayCost: async () => {
          lifted = false;
          return 0;
        },
      },
    });
    await expectMoveRefused(h, move, 'caps-restored');
  });
});
