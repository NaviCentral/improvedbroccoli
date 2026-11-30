/**
 * The steps the order client's answers, Kalshi's order reads and the private feed's order updates write (step 7b; KaDesk's decision 26 point 4):
 * the key of an order, and each mapping, pinned; and each produced step is checked against the real ledger store's validation. Synthetic
 * data only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BatchCancelResult, CancelOutcome, CreateOutcome, KalshiOrder, LocalRefusal, OrderErrorCode } from '../kalshi/orders';
import type { PrivateOrderUpdate } from '../live/private-messages';
import { useTempDir } from '../test-support/temp-dir';
import { LedgerStore } from './ledger-store';
import { orderKeyOf, provesNothingPlaced, stepCancelAsked, stepsFromBatchCancel, stepsFromCancel, stepsFromCreate, stepsFromFeed, stepsFromOrderRead } from './order-steps';
import type { OrderCommitInput, OrderStepInput } from './types';

const KEY = '11111111-2222-3333-4444-555555555555';
const OID = 'ord-abc-123';
const AT = 1_800_000_123_456;

const ERROR_CODES: OrderErrorCode[] = [
  'order_already_exists',
  'trading_is_paused',
  'exchange_is_paused',
  'market_inactive',
  'insufficient_balance',
  'insufficient_shard_balance',
  'invalid_order',
  'invalid_parameters',
  'invalid_price',
  'invalid_order_size',
  'too_many_open_orders',
  'exceeded_order_group_contracts_limit',
  'too_many_orders_in_batch',
  'market_not_found',
  'order_group_not_found',
  'not_found',
  'permission_denied',
  'too_many_requests',
  'post_only_cross',
  'unauthorized',
  'other',
];
const LOCAL_REFUSALS: LocalRefusal[] = ['no-trading-key', 'no-read-key', 'synthetic', 'production-off', 'bad-request', 'too-large', 'withdrawn', 'not-sent'];
/** The codes that give `refused` at status 400 (KaDesk's decision 27): every code but the two that never prove nothing was placed. */
const REFUSED_CODES: Array<OrderErrorCode | LocalRefusal> = [...ERROR_CODES.filter((c) => c !== 'order_already_exists' && c !== 'insufficient_shard_balance'), ...LOCAL_REFUSALS];

function kalshiOrder(status: KalshiOrder['status'], over: Partial<KalshiOrder> = {}): KalshiOrder {
  return {
    orderId: OID,
    clientOrderId: KEY,
    ticker: 'KXTEST-1',
    bookSide: 'bid',
    status,
    yesPrice: 5000,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    ...over,
  };
}

function update(status: PrivateOrderUpdate['status'], over: Partial<PrivateOrderUpdate> = {}): PrivateOrderUpdate {
  return {
    orderId: OID,
    clientOrderId: KEY,
    ticker: 'KXTEST-1',
    status,
    bookSide: 'bid',
    yesPrice: 5000,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    ...over,
  };
}

const placed: CreateOutcome = { kind: 'placed', orderId: OID, clientOrderId: KEY, fillCount: 0, remainingCount: 100, tsMs: 1 };

describe('orderKeyOf', () => {
  it('keeps a lower-case UUID', () => {
    expect(orderKeyOf(KEY, OID)).toBe(KEY);
    expect(orderKeyOf('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', OID)).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  it.each<[string, string]>([
    ['an upper-case UUID', 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'],
    ['a mixed-case UUID', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeeE'],
    ['a short text', 'abc'],
    ['a UUID missing a group', '11111111-2222-3333-4444'],
    ['a UUID with a trailing character', `${KEY}0`],
    ['a UUID with a leading character', `x${KEY}`],
    ['a UUID with a non-hex digit', '1111111g-2222-3333-4444-555555555555'],
    ['an empty text', ''],
    ['other text', 'my-order-1'],
  ])('gives kalshi:<order ID> for %s', (_name, clientOrderId) => {
    expect(orderKeyOf(clientOrderId, OID)).toBe(`kalshi:${OID}`);
  });
});

describe('stepsFromCreate', () => {
  it('placed gives accepted with the order ID and nothing else', () => {
    const steps = stepsFromCreate(KEY, placed, AT);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'accepted', atMs: AT, orderId: OID }]);
    expect(Object.keys(steps[0] ?? {}).sort()).toEqual(['atMs', 'kind', 'orderId', 'orderKey']);
  });

  it('placed ignores a partly filled order (its fills and its end come from the feed)', () => {
    const filled: CreateOutcome = { ...placed, fillCount: 100, remainingCount: 0 };
    expect(stepsFromCreate(KEY, filled, AT)).toEqual([{ orderKey: KEY, kind: 'accepted', atMs: AT, orderId: OID }]);
  });

  it('placed is keyed by the key given, whatever client order ID the answer carries', () => {
    const other: CreateOutcome = { ...placed, clientOrderId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };
    expect(stepsFromCreate(KEY, other, AT)).toEqual([{ orderKey: KEY, kind: 'accepted', atMs: AT, orderId: OID }]);
  });

  it.each(REFUSED_CODES)('refused with %s gives refused with that code', (code) => {
    const status = (LOCAL_REFUSALS as string[]).includes(code) ? 0 : 400;
    const steps = stepsFromCreate(KEY, { kind: 'refused', status, code }, AT);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'refused', atMs: AT, code }]);
    expect(Object.keys(steps[0] ?? {}).sort()).toEqual(['atMs', 'code', 'kind', 'orderKey']);
  });

  it.each<[string, CreateOutcome]>([
    ['order_already_exists at 409', { kind: 'refused', status: 409, code: 'order_already_exists' }],
    ['order_already_exists at 400', { kind: 'refused', status: 400, code: 'order_already_exists' }],
    ['insufficient_shard_balance at 400', { kind: 'refused', status: 400, code: 'insufficient_shard_balance' }],
    ['insufficient_shard_balance at 0', { kind: 'refused', status: 0, code: 'insufficient_shard_balance' }],
  ])('refused with %s gives unknown with no code', (_name, outcome) => {
    const steps = stepsFromCreate(KEY, outcome, AT);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'unknown', atMs: AT }]);
    expect(steps[0]).not.toHaveProperty('code');
  });

  // KaDesk's decision 27: a refusal writes `refused` only when it proves nothing was placed.
  const NOTHING_PLACED: Array<[number, string, OrderErrorCode | LocalRefusal]> = [
    [0, 'a local refusal', 'not-sent'],
    [400, 'a bad request', 'invalid_order'],
    [401, 'unauthorized', 'unauthorized'],
    [403, 'permission denied', 'permission_denied'],
    [404, 'not found', 'market_not_found'],
    [409, 'trading paused', 'trading_is_paused'],
    [409, 'exchange paused', 'exchange_is_paused'],
    [429, 'too many requests', 'too_many_requests'],
  ];
  const NOT_PROVEN: Array<[number, string, OrderErrorCode | LocalRefusal]> = [
    [409, 'a duplicate client order ID', 'order_already_exists'],
    [409, 'an unlisted 409 code', 'other'],
    [409, 'a 409 invalid_order', 'invalid_order'],
    [409, 'a 409 not_found', 'not_found'],
    [400, 'insufficient shard balance', 'insufficient_shard_balance'],
    [0, 'insufficient shard balance', 'insufficient_shard_balance'],
    [408, 'a timeout status', 'other'],
    [408, 'a timeout status with a listed code', 'invalid_order'],
    [500, 'a server error', 'other'],
    [500, 'a server error with a pause code', 'trading_is_paused'],
    [503, 'a service-unavailable status with a pause code', 'exchange_is_paused'],
    [418, 'an odd status', 'invalid_order'],
    [200, 'an odd success status', 'invalid_order'],
    [-1, 'a negative status', 'invalid_order'],
  ];

  it.each(NOTHING_PLACED)('status %i (%s, code %s) proves nothing was placed: refused with its code', (status, _name, code) => {
    expect(provesNothingPlaced(status, code)).toBe(true);
    expect(stepsFromCreate(KEY, { kind: 'refused', status, code }, AT)).toEqual([{ orderKey: KEY, kind: 'refused', atMs: AT, code }]);
  });

  it.each(NOT_PROVEN)('status %i (%s, code %s) proves nothing: unknown', (status, _name, code) => {
    expect(provesNothingPlaced(status, code)).toBe(false);
    expect(stepsFromCreate(KEY, { kind: 'refused', status, code }, AT)).toEqual([{ orderKey: KEY, kind: 'unknown', atMs: AT }]);
  });

  it.each([0, 400, 401, 403, 404, 429])('status %i gives refused for a typical code, and unknown for order_already_exists or insufficient_shard_balance', (status) => {
    expect(provesNothingPlaced(status, 'invalid_parameters')).toBe(true);
    expect(provesNothingPlaced(status, 'other')).toBe(true);
    expect(provesNothingPlaced(status, 'order_already_exists')).toBe(false);
    expect(provesNothingPlaced(status, 'insufficient_shard_balance')).toBe(false);
  });

  it.each([408, 409, 500, 502, 503, 504, 302])('status %i with an ordinary code is not proven (at 409 only the two pause codes are)', (status) => {
    expect(provesNothingPlaced(status, 'invalid_parameters')).toBe(false);
    expect(provesNothingPlaced(status, 'other')).toBe(false);
  });

  it.each(['trading_is_paused', 'exchange_is_paused'])('%s is proven at 409 and at no status outside the set', (code) => {
    expect(provesNothingPlaced(409, code)).toBe(true);
    for (const status of [408, 500, 503]) expect(provesNothingPlaced(status, code)).toBe(false);
  });

  it.each(LOCAL_REFUSALS)('the local refusal %s at status 0 gives refused with that code', (code) => {
    expect(provesNothingPlaced(0, code)).toBe(true);
    expect(stepsFromCreate(KEY, { kind: 'refused', status: 0, code }, AT)).toEqual([{ orderKey: KEY, kind: 'refused', atMs: AT, code }]);
  });

  it('unknown gives unknown', () => {
    expect(stepsFromCreate(KEY, { kind: 'unknown' }, AT)).toEqual([{ orderKey: KEY, kind: 'unknown', atMs: AT }]);
  });

  it('is run for every error code and every local refusal listed', () => {
    expect(new Set(ERROR_CODES).size).toBe(21);
    expect(new Set(LOCAL_REFUSALS).size).toBe(8);
    expect(REFUSED_CODES).toHaveLength(27);
  });
});

describe('stepCancelAsked', () => {
  it('carries the order ID, the key and the time, and nothing else', () => {
    const step = stepCancelAsked(KEY, AT, OID);
    expect(step).toEqual({ orderKey: KEY, kind: 'cancel-asked', atMs: AT, orderId: OID });
    expect(Object.keys(step).sort()).toEqual(['atMs', 'kind', 'orderId', 'orderKey']);
  });
});

describe('stepsFromCancel', () => {
  it('canceled gives canceled with the order ID', () => {
    const steps = stepsFromCancel(KEY, { kind: 'canceled', reducedBy: 100 }, AT, OID);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID, count: 100 }]);
    expect(Object.keys(steps[0] ?? {}).sort()).toEqual(['atMs', 'count', 'kind', 'orderId', 'orderKey']);
  });

  it('carries what the cancel took off as the count: 0 and the store\'s largest count too', () => {
    expect(stepsFromCancel(KEY, { kind: 'canceled', reducedBy: 0 }, AT, OID)).toEqual([{ orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID, count: 0 }]);
    expect(stepsFromCancel(KEY, { kind: 'canceled', reducedBy: 1_000_000 }, AT, OID)[0]?.count).toBe(1_000_000);
  });

  it.each([1.5, -1, 1_000_001, Number.NaN, Number.POSITIVE_INFINITY])('reducedBy %s is not a count: the step carries none (nothing is given back)', (reducedBy) => {
    const steps = stepsFromCancel(KEY, { kind: 'canceled', reducedBy }, AT, OID);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID }]);
    expect(steps[0]).not.toHaveProperty('count');
  });

  it.each<[string, CancelOutcome]>([
    ['not-found', { kind: 'not-found' }],
    ['refused (Kalshi)', { kind: 'refused', status: 400, code: 'invalid_order' }],
    ['refused (not found code)', { kind: 'refused', status: 404, code: 'not_found' }],
    ['refused (local)', { kind: 'refused', status: 0, code: 'not-sent' }],
    ['unknown', { kind: 'unknown' }],
  ])('%s writes nothing', (_name, outcome) => {
    expect(stepsFromCancel(KEY, outcome, AT, OID)).toEqual([]);
  });
});

describe('stepsFromBatchCancel', () => {
  it('canceled gives canceled with the result\'s order ID, the key and the time', () => {
    const steps = stepsFromBatchCancel(KEY, { orderId: OID, kind: 'canceled', reducedBy: 50 }, AT);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID, count: 50 }]);
    expect(Object.keys(steps[0] ?? {}).sort()).toEqual(['atMs', 'count', 'kind', 'orderId', 'orderKey']);
  });

  it('carries 0 and the store\'s largest count too', () => {
    expect(stepsFromBatchCancel(KEY, { orderId: OID, kind: 'canceled', reducedBy: 0 }, AT)[0]?.count).toBe(0);
    expect(stepsFromBatchCancel(KEY, { orderId: OID, kind: 'canceled', reducedBy: 1_000_000 }, AT)[0]?.count).toBe(1_000_000);
  });

  it.each([1.5, -1, 1_000_001, Number.NaN])('reducedBy %s is not a count: the step carries none', (reducedBy) => {
    const steps = stepsFromBatchCancel(KEY, { orderId: OID, kind: 'canceled', reducedBy }, AT);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID }]);
    expect(steps[0]).not.toHaveProperty('count');
  });

  it('takes the order ID from the result, not from the key', () => {
    expect(stepsFromBatchCancel('kalshi:other', { orderId: 'ord-zzz', kind: 'canceled', reducedBy: 1 }, AT)).toEqual([
      { orderKey: 'kalshi:other', kind: 'canceled', atMs: AT, orderId: 'ord-zzz', count: 1 },
    ]);
  });

  it.each<[string, BatchCancelResult]>([
    ['not-found', { orderId: OID, kind: 'not-found' }],
    ['refused (not found code)', { orderId: OID, kind: 'refused', code: 'not_found' }],
    ['refused (other code)', { orderId: OID, kind: 'refused', code: 'invalid_order' }],
    ['unknown', { orderId: OID, kind: 'unknown' }],
  ])('%s writes nothing', (_name, result) => {
    expect(stepsFromBatchCancel(KEY, result, AT)).toEqual([]);
  });
});

describe('stepsFromOrderRead', () => {
  it.each<[KalshiOrder['status'], string]>([
    ['resting', 'accepted'],
    ['canceled', 'canceled'],
    ['executed', 'executed'],
  ])('%s gives %s with the order ID and the key given (a canceled one with its unfilled count)', (status, kind) => {
    const steps = stepsFromOrderRead('kalshi:given', kalshiOrder(status), AT);
    expect(steps).toEqual([{ orderKey: 'kalshi:given', kind, atMs: AT, orderId: OID, ...(status === 'canceled' ? { count: 100 } : {}) }]);
  });

  it('a canceled order carries its initial count less its fills as the count', () => {
    expect(stepsFromOrderRead(KEY, kalshiOrder('canceled', { initialCount: 200, fillCount: 50, remainingCount: 0 }), AT)).toEqual([
      { orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID, count: 150 },
    ]);
  });

  it('a canceled order is sized as the reconciler sizes it: the larger of its initial count and fills plus remaining (an amended one)', () => {
    expect(stepsFromOrderRead(KEY, kalshiOrder('canceled', { initialCount: 100, fillCount: 50, remainingCount: 100 }), AT)).toEqual([
      { orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID, count: 100 },
    ]);
    expect(stepsFromOrderRead(KEY, kalshiOrder('canceled', { initialCount: 60, fillCount: 50, remainingCount: 100 }), AT)[0]?.count).toBe(100);
    expect(stepsFromOrderRead(KEY, kalshiOrder('canceled', { initialCount: 300, fillCount: 50, remainingCount: 100 }), AT)[0]?.count).toBe(250);
  });

  it('a fully filled canceled order carries count 0, and one at the store\'s largest count carries it', () => {
    expect(stepsFromOrderRead(KEY, kalshiOrder('canceled', { initialCount: 100, fillCount: 100, remainingCount: 0 }), AT)[0]?.count).toBe(0);
    expect(stepsFromOrderRead(KEY, kalshiOrder('canceled', { initialCount: 1_000_000, fillCount: 0, remainingCount: 0 }), AT)[0]?.count).toBe(1_000_000);
  });

  it.each<[string, Partial<KalshiOrder>]>([
    ['a non-integer initial count', { initialCount: 100.5 }],
    ['a non-integer fill count', { initialCount: 200, fillCount: 0.5 }],
    ['a non-integer remaining count', { fillCount: 10, remainingCount: 100.5, initialCount: 50 }],
    ['a count above the store\'s largest', { initialCount: 1_000_001, fillCount: 0, remainingCount: 0 }],
    ['fills above the count', { initialCount: 100, fillCount: 200, remainingCount: -100 }],
    ['an unreadable count', { initialCount: Number.NaN }],
  ])('a canceled order with %s carries no count', (_name, over) => {
    const steps = stepsFromOrderRead(KEY, kalshiOrder('canceled', over), AT);
    expect(steps).toEqual([{ orderKey: KEY, kind: 'canceled', atMs: AT, orderId: OID }]);
    expect(steps[0]).not.toHaveProperty('count');
  });

  it('a resting or an executed order carries no count, whatever its counts', () => {
    for (const status of ['resting', 'executed'] as const) {
      const step = stepsFromOrderRead(KEY, kalshiOrder(status, { initialCount: 200, fillCount: 50, remainingCount: 0 }), AT)[0];
      expect(step).not.toHaveProperty('count');
    }
  });

  it('writes nothing for a status outside the three', () => {
    expect(stepsFromOrderRead(KEY, kalshiOrder('bogus' as unknown as KalshiOrder['status']), AT)).toEqual([]);
  });

  it('uses the key given, not one made from the order read', () => {
    expect(stepsFromOrderRead(KEY, kalshiOrder('resting', { clientOrderId: 'other' }), AT)[0]?.orderKey).toBe(KEY);
  });
});

describe('stepsFromFeed', () => {
  it.each<[PrivateOrderUpdate['status'], string]>([
    ['resting', 'accepted'],
    ['canceled', 'canceled'],
    ['executed', 'executed'],
  ])('%s gives %s with the order ID and the key (a canceled one with its unfilled count)', (status, kind) => {
    expect(stepsFromFeed(update(status), AT)).toEqual([{ orderKey: KEY, kind, atMs: AT, orderId: OID, ...(status === 'canceled' ? { count: 100 } : {}) }]);
  });

  it('a canceled update carries its initial count less its fills as the count, sized as the reconciler sizes it', () => {
    expect(stepsFromFeed(update('canceled', { initialCount: 200, fillCount: 50, remainingCount: 0 }), AT)[0]?.count).toBe(150);
    expect(stepsFromFeed(update('canceled', { initialCount: 100, fillCount: 50, remainingCount: 100 }), AT)[0]?.count).toBe(100);
    expect(stepsFromFeed(update('canceled', { initialCount: 100, fillCount: 100, remainingCount: 0 }), AT)[0]?.count).toBe(0);
  });

  it('a canceled update with a non-integer or out-of-range count carries none', () => {
    for (const over of [{ initialCount: 100.5 }, { initialCount: 200, fillCount: 0.5 }, { initialCount: 1_000_001, fillCount: 0, remainingCount: 0 }, { initialCount: 100, fillCount: 200, remainingCount: -100 }]) {
      const step = stepsFromFeed(update('canceled', over), AT)[0];
      expect(step?.kind).toBe('canceled');
      expect(step).not.toHaveProperty('count');
    }
  });

  it('a resting or an executed update carries no count', () => {
    for (const status of ['resting', 'executed'] as const) {
      expect(stepsFromFeed(update(status, { initialCount: 200, fillCount: 50, remainingCount: 0 }), AT)[0]).not.toHaveProperty('count');
    }
  });

  it('keys an order without a UUID client order ID by kalshi:<order ID>', () => {
    for (const clientOrderId of ['', 'abc', 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE']) {
      expect(stepsFromFeed(update('executed', { clientOrderId }), AT)).toEqual([{ orderKey: `kalshi:${OID}`, kind: 'executed', atMs: AT, orderId: OID }]);
    }
  });

  it('an unknown status writes nothing', () => {
    expect(stepsFromFeed(update('unknown'), AT)).toEqual([]);
  });
});

describe('every step carries the atMs given', () => {
  it('through every mapping', () => {
    const at = 42_424_242;
    const all: OrderStepInput[] = [
      ...stepsFromCreate(KEY, placed, at),
      ...stepsFromCreate(KEY, { kind: 'refused', status: 400, code: 'invalid_price' }, at),
      ...stepsFromCreate(KEY, { kind: 'refused', status: 409, code: 'order_already_exists' }, at),
      ...stepsFromCreate(KEY, { kind: 'refused', status: 400, code: 'insufficient_shard_balance' }, at),
      ...stepsFromCreate(KEY, { kind: 'unknown' }, at),
      stepCancelAsked(KEY, at, OID),
      ...stepsFromCancel(KEY, { kind: 'canceled', reducedBy: 1 }, at, OID),
      ...stepsFromBatchCancel(KEY, { orderId: OID, kind: 'canceled', reducedBy: 1 }, at),
      ...stepsFromOrderRead(KEY, kalshiOrder('resting'), at),
      ...stepsFromOrderRead(KEY, kalshiOrder('canceled'), at),
      ...stepsFromOrderRead(KEY, kalshiOrder('executed'), at),
      ...stepsFromFeed(update('resting'), at),
      ...stepsFromFeed(update('canceled'), at),
      ...stepsFromFeed(update('executed'), at),
    ];
    expect(all).toHaveLength(14);
    expect(all.map((s) => s.kind).filter((k) => k === 'canceled')).toHaveLength(4);
    for (const s of all) expect(s.atMs).toBe(at);
  });
});

describe('the real ledger store accepts the mapped steps', () => {
  const tmp = useTempDir('improvedbroccoli-order-steps-');
  const opened: LedgerStore[] = [];
  afterEach(() => {
    for (const s of opened.splice(0)) s.close();
  });

  /** A store holding one committed order, keyed by `KEY`; its `atMs` falls on its `localDate`. */
  function storeWithOrder(): LedgerStore {
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    const commit: OrderCommitInput = {
      orderKey: KEY,
      source: 'improvedbroccoli',
      subaccount: 0,
      ticker: 'KXTEST-1',
      eventTicker: 'KXTEST',
      bookSide: 'bid',
      yesPrice: 5000,
      count: 100,
      immediateClose: false,
      maxCost: 500_000,
      maxFee: 7_000,
      localDate: '2026-11-18',
      atMs: Date.parse('2026-11-18T15:00:00Z'),
    };
    expect(store.commitOrder(commit)).toBe('committed');
    return store;
  }

  // 15:30 UTC on the order's day, after the commit.
  const LATER = Date.parse('2026-11-18T15:30:00Z');

  it('accepts the step after a placed create, and the order is then accepted with its order ID', () => {
    const store = storeWithOrder();
    for (const s of stepsFromCreate(KEY, placed, LATER)) expect(store.addOrderStep(s)).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'accepted', orderId: OID });
  });

  it.each(REFUSED_CODES)('accepts the step after a create refused with %s', (code) => {
    const store = storeWithOrder();
    const status = (LOCAL_REFUSALS as string[]).includes(code) ? 0 : 400;
    for (const s of stepsFromCreate(KEY, { kind: 'refused', status, code }, LATER)) expect(store.addOrderStep(s)).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'refused', code });
  });

  it.each<[string, CreateOutcome]>([
    ['order_already_exists', { kind: 'refused', status: 409, code: 'order_already_exists' }],
    ['insufficient_shard_balance', { kind: 'refused', status: 400, code: 'insufficient_shard_balance' }],
    ['another 409', { kind: 'refused', status: 409, code: 'other' }],
    ['a server error', { kind: 'refused', status: 500, code: 'other' }],
    ['an unknown outcome', { kind: 'unknown' }],
  ])('accepts the unknown step for %s', (_name, outcome) => {
    const store = storeWithOrder();
    const steps = stepsFromCreate(KEY, outcome, LATER);
    expect(steps).toHaveLength(1);
    for (const s of steps) expect(store.addOrderStep(s)).toBe('added');
    expect(store.getOrder(KEY)?.state).toBe('unknown');
  });

  it('accepts the cancel-asked step with an order ID', () => {
    const store = storeWithOrder();
    expect(store.addOrderStep(stepCancelAsked(KEY, LATER, OID))).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'cancel-asked', orderId: OID });
  });

  it('accepts the canceled step of a confirmed cancel with an order ID', () => {
    const store = storeWithOrder();
    for (const s of stepsFromCancel(KEY, { kind: 'canceled', reducedBy: 100 }, LATER, OID)) expect(store.addOrderStep(s)).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'canceled', orderId: OID });
  });

  it('accepts the canceled step of a confirmed batch cancel, and the order is then canceled with its order ID', () => {
    const store = storeWithOrder();
    const steps = stepsFromBatchCancel(KEY, { orderId: OID, kind: 'canceled', reducedBy: 100 }, LATER);
    expect(steps).toHaveLength(1);
    for (const s of steps) expect(store.addOrderStep(s)).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'canceled', orderId: OID });
  });

  it('a batch cancel result short of confirmed leaves the order as it was', () => {
    const store = storeWithOrder();
    for (const s of stepsFromCreate(KEY, placed, LATER)) expect(store.addOrderStep(s)).toBe('added');
    for (const result of [{ orderId: OID, kind: 'not-found' }, { orderId: OID, kind: 'refused', code: 'invalid_order' }, { orderId: OID, kind: 'unknown' }] as BatchCancelResult[]) {
      expect(stepsFromBatchCancel(KEY, result, LATER + 1)).toEqual([]);
    }
    expect(store.getOrder(KEY)).toMatchObject({ state: 'accepted', orderId: OID });
  });

  it.each<[KalshiOrder['status'], string]>([
    ['resting', 'accepted'],
    ['canceled', 'canceled'],
    ['executed', 'executed'],
  ])('accepts the step of an order read of status %s', (status, state) => {
    const store = storeWithOrder();
    const steps = stepsFromOrderRead(KEY, kalshiOrder(status), LATER);
    expect(steps).toHaveLength(1);
    for (const s of steps) expect(store.addOrderStep(s)).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state, orderId: OID });
  });

  it.each<[PrivateOrderUpdate['status'], string]>([
    ['resting', 'accepted'],
    ['canceled', 'canceled'],
    ['executed', 'executed'],
  ])('accepts the step of a feed update of status %s, for the order the update names', (status, state) => {
    const store = storeWithOrder();
    const steps = stepsFromFeed(update(status), LATER);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.orderKey).toBe(KEY);
    for (const s of steps) expect(store.addOrderStep(s)).toBe('added');
    expect(store.getOrder(KEY)).toMatchObject({ state, orderId: OID });
  });

  it('accepts a whole life: create, cancel asked, cancel confirmed, then the same cancel from the feed is a repeat', () => {
    const store = storeWithOrder();
    for (const s of stepsFromCreate(KEY, placed, LATER)) expect(store.addOrderStep(s)).toBe('added');
    expect(store.addOrderStep(stepCancelAsked(KEY, LATER + 1, OID))).toBe('added');
    for (const s of stepsFromCancel(KEY, { kind: 'canceled', reducedBy: 100 }, LATER + 2, OID)) expect(store.addOrderStep(s)).toBe('added');
    for (const s of stepsFromFeed(update('canceled'), LATER + 3)) expect(store.addOrderStep(s)).toBe('repeat');
    expect(store.getOrder(KEY)).toMatchObject({ state: 'canceled', orderId: OID });
  });
});
