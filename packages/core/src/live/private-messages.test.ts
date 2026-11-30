import { describe, expect, it } from 'vitest';
import { parsePrivateMessage, UPDATE_REASONS } from './private-messages';

/** Kalshi's own list (docs.kalshi.com, 2026-11-17), written out here so a change to the module's list is noticed. */
const KALSHI_REASONS = ['Decrease', 'Amend', 'MarginCancel', 'SelfTradeCancel', 'ExpiryCancel', 'CloseCancel', 'HaltCancel', 'Trade', 'PostOnlyCrossCancel', 'ReduceOnlyCancel', 'SettlementBoundsCancel'];

const wrap = (type: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}): string => JSON.stringify({ type, sid: 7, ...extra, msg: body });

const fillBody = (): Record<string, unknown> => ({
  trade_id: 'tr-1',
  order_id: 'ord-1',
  client_order_id: 'cl-1',
  market_ticker: 'KXTEST-1',
  exchange_index: 2,
  is_taker: true,
  side: 'no',
  purchased_side: 'yes',
  outcome_side: 'yes',
  book_side: 'bid',
  action: 'buy',
  ts: 1_700_000_000,
  ts_ms: 1_700_000_000_123,
  yes_price_dollars: '0.7500',
  count_fp: '278.00',
  fee_cost: '0.010000',
  post_position_fp: '-12.34',
  subaccount: 3,
});
const fill = (over: Record<string, unknown> = {}, drop: string[] = []): string => {
  const b = { ...fillBody(), ...over };
  for (const k of drop) delete b[k];
  return wrap('fill', b);
};

const orderBody = (): Record<string, unknown> => ({
  order_id: 'ord-1',
  user_id: 'u-1',
  ticker: 'KXTEST-1',
  exchange_index: 0,
  status: 'resting',
  side: 'yes',
  outcome_side: 'no',
  book_side: 'ask',
  yes_price_dollars: '0.4200',
  fill_count_fp: '1.50',
  remaining_count_fp: '8.50',
  initial_count_fp: '10.00',
  taker_fill_cost_dollars: '0.630000',
  maker_fill_cost_dollars: '0.000100',
  taker_fees_dollars: '0.020000',
  maker_fees_dollars: '0.000001',
  client_order_id: 'cl-1',
  order_group_id: 'g-1',
  self_trade_prevention_type: 'taker_at_cross',
  created_ts_ms: 1_700_000_000_000,
  last_updated_ts_ms: 1_700_000_001_000,
  expiration_ts_ms: 1_700_009_000_000,
  last_update_reason: 'Trade',
  subaccount_number: 5,
});
const order = (over: Record<string, unknown> = {}, drop: string[] = []): string => {
  const b = { ...orderBody(), ...over };
  for (const k of drop) delete b[k];
  return wrap('user_order', b);
};

const NO_SEQ = Symbol('no seq');
const group = (over: Record<string, unknown> = {}, drop: string[] = [], seq: unknown = 4): string => {
  const b: Record<string, unknown> = { event_type: 'created', order_group_id: 'g-1', contracts_limit_fp: '25.00', ts_ms: 1_700_000_002_000, ...over };
  for (const k of drop) delete b[k];
  return wrap('order_group_updates', b, seq === NO_SEQ ? {} : { seq });
};

const isBad = (text: string): boolean => parsePrivateMessage(text).kind === 'bad';

describe('a fill', () => {
  it('is read with every field, in the right units', () => {
    expect(parsePrivateMessage(fill())).toEqual({
      kind: 'fill',
      sid: 7,
      fill: {
        tradeId: 'tr-1',
        orderId: 'ord-1',
        clientOrderId: 'cl-1',
        ticker: 'KXTEST-1',
        isTaker: true,
        outcomeSide: 'yes',
        bookSide: 'bid',
        purchasedSide: 'yes',
        action: 'buy',
        yesPrice: 7500, // $0.0001
        count: 27800, // 0.01 contract
        fee: 10000, // $0.000001
        postPosition: -1234,
        tsMs: 1_700_000_000_123,
        subaccount: 3,
        exchangeIndex: 2,
      },
    });
  });

  it('is read with only its required fields', () => {
    const m = parsePrivateMessage(
      wrap('fill', { trade_id: 't', order_id: 'o', market_ticker: 'M', is_taker: false, outcome_side: 'no', book_side: 'ask', yes_price_dollars: '0.0100', count_fp: '0.01', fee_cost: '0.000000', ts_ms: 5 }),
    );
    expect(m).toEqual({
      kind: 'fill',
      sid: 7,
      fill: { tradeId: 't', orderId: 'o', ticker: 'M', isTaker: false, outcomeSide: 'no', bookSide: 'ask', yesPrice: 100, count: 1, fee: 0, tsMs: 5 },
    });
    if (m.kind === 'fill') expect(Object.keys(m.fill)).not.toContain('postPosition'); // absent, not undefined
  });

  it.each(['trade_id', 'order_id', 'market_ticker', 'is_taker', 'yes_price_dollars', 'count_fp', 'fee_cost'])('is bad without %s', (key) => {
    expect(isBad(fill({}, [key]))).toBe(true);
    expect(isBad(fill({ [key]: null }))).toBe(true);
  });

  it('is bad without a side of either name, and without a time of either name', () => {
    expect(isBad(fill({}, ['outcome_side', 'side']))).toBe(true);
    expect(isBad(fill({}, ['ts_ms', 'ts']))).toBe(true);
  });

  it('uses `side` when `outcome_side` is not sent, and not otherwise', () => {
    expect(parsePrivateMessage(fill({ side: 'no' }, ['outcome_side']))).toMatchObject({ fill: { outcomeSide: 'no' } });
    expect(parsePrivateMessage(fill({ side: 'no', outcome_side: 'yes' }))).toMatchObject({ fill: { outcomeSide: 'yes' } });
    expect(isBad(fill({ side: 'yes', outcome_side: 'maybe' }))).toBe(true); // a bad outcome_side is not covered by side
    expect(isBad(fill({ side: 'maybe' }, ['outcome_side']))).toBe(true);
  });

  it('uses `ts` times 1000 when `ts_ms` is not sent, and not otherwise', () => {
    expect(parsePrivateMessage(fill({ ts: 1_700_000_005 }, ['ts_ms']))).toMatchObject({ fill: { tsMs: 1_700_000_005_000 } });
    expect(parsePrivateMessage(fill({ ts: 1, ts_ms: 99 }))).toMatchObject({ fill: { tsMs: 99 } });
    expect(isBad(fill({ ts: 1_700_000_005_000 }, ['ts_ms']))).toBe(true); // milliseconds in the seconds field
    expect(isBad(fill({ ts: 0 }, ['ts_ms']))).toBe(true);
    expect(isBad(fill({ ts: 1.5 }, ['ts_ms']))).toBe(true);
    expect(isBad(fill({ ts: '1700000000' }, ['ts_ms']))).toBe(true);
  });

  it('a `ts_ms` that is sent and unusable is bad, whatever `ts` says', () => {
    for (const v of [0, -5, 1.5, '1700000000000', true, Number.MAX_SAFE_INTEGER + 2]) expect(isBad(fill({ ts_ms: v }))).toBe(true);
    expect(parsePrivateMessage(fill({ ts_ms: 1 }))).toMatchObject({ fill: { tsMs: 1 } });
  });

  it('reads both sides of the book, and refuses an outcome side in another case', () => {
    expect(parsePrivateMessage(fill({ book_side: 'ask' }))).toMatchObject({ fill: { bookSide: 'ask' } });
    expect(parsePrivateMessage(fill({ book_side: 'bid' }))).toMatchObject({ fill: { bookSide: 'bid' } });
    expect(isBad(fill({ outcome_side: 'YES' }))).toBe(true);
  });

  it('reads the book side leniently: left out when missing, null or unreadable, and the fill is kept', () => {
    const texts = [fill({}, ['book_side']), ...[null, 'buy', 'BID', 'Ask', '', 5, true, {}].map((v) => fill({ book_side: v }))];
    for (const text of texts) {
      const m = parsePrivateMessage(text);
      expect(m, text).toMatchObject({ kind: 'fill', fill: { tradeId: 'tr-1', yesPrice: 7500 } });
      expect(m.kind === 'fill' && 'bookSide' in m.fill, text).toBe(false);
    }
  });

  it('refuses an is_taker that is not a boolean', () => {
    for (const v of ['true', 1, 0, 'yes']) expect(isBad(fill({ is_taker: v }))).toBe(true);
    expect(parsePrivateMessage(fill({ is_taker: false }))).toMatchObject({ fill: { isTaker: false } });
  });

  it('refuses a price, count or fee that is not a plain decimal string', () => {
    for (const key of ['yes_price_dollars', 'count_fp', 'fee_cost', 'post_position_fp']) {
      for (const v of ['abc', '1e3', '+1.00', '0x10', '', ' ', '1,5', '--1', '.', 1.5, 100, true, {}, [], '1.0000001']) {
        expect(isBad(fill({ [key]: v })), `${key}=${JSON.stringify(v)}`).toBe(true);
      }
    }
  });

  it('refuses more decimal places than the unit holds, and accepts the ones it holds', () => {
    expect(isBad(fill({ yes_price_dollars: '0.75001' }))).toBe(true);
    expect(isBad(fill({ count_fp: '1.001' }))).toBe(true);
    expect(isBad(fill({ fee_cost: '0.0000001' }))).toBe(true);
    expect(parsePrivateMessage(fill({ yes_price_dollars: '0.75', count_fp: '3', fee_cost: '1' }))).toMatchObject({ fill: { yesPrice: 7500, count: 300, fee: 1_000_000 } });
  });

  it('keeps the sign of the post position exactly, and refuses a negative anywhere else', () => {
    expect(parsePrivateMessage(fill({ post_position_fp: '-0.01' }))).toMatchObject({ fill: { postPosition: -1 } });
    expect(parsePrivateMessage(fill({ post_position_fp: '-1234567.89' }))).toMatchObject({ fill: { postPosition: -123456789 } });
    expect(parsePrivateMessage(fill({ post_position_fp: '12.34' }))).toMatchObject({ fill: { postPosition: 1234 } });
    const zero = parsePrivateMessage(fill({ post_position_fp: '-0.00' }));
    expect(zero.kind === 'fill' && Object.is(zero.fill.postPosition, 0)).toBe(true); // never -0
    expect(isBad(fill({ count_fp: '-1.00' }))).toBe(true);
    expect(isBad(fill({ fee_cost: '-0.000001' }))).toBe(true);
    expect(isBad(fill({ yes_price_dollars: '-0.0100' }))).toBe(true);
  });

  it('refuses a price above $1 and accepts $0 and $1', () => {
    expect(isBad(fill({ yes_price_dollars: '1.0001' }))).toBe(true);
    expect(parsePrivateMessage(fill({ yes_price_dollars: '1.0000' }))).toMatchObject({ fill: { yesPrice: 10000 } });
    expect(parsePrivateMessage(fill({ yes_price_dollars: '0.0000' }))).toMatchObject({ fill: { yesPrice: 0 } });
  });

  it('refuses a number past the safe integers', () => {
    expect(isBad(fill({ count_fp: '99999999999999999999.00' }))).toBe(true);
    expect(isBad(fill({ fee_cost: '99999999999.000000' }))).toBe(true);
  });

  it('leaves out an empty or unreadable client order id only when it is empty', () => {
    const m = parsePrivateMessage(fill({ client_order_id: '' }));
    expect(m.kind === 'fill' && 'clientOrderId' in m.fill).toBe(false);
    expect(isBad(fill({ client_order_id: 5 }))).toBe(true);
    expect(isBad(fill({ client_order_id: 'x'.repeat(201) }))).toBe(true);
    expect(parsePrivateMessage(fill({ client_order_id: 'x'.repeat(200) }))).toMatchObject({ fill: { clientOrderId: 'x'.repeat(200) } });
  });

  it('limits the strings to 200 characters and wants the IDs non-empty', () => {
    for (const key of ['trade_id', 'order_id', 'market_ticker']) {
      expect(isBad(fill({ [key]: 'x'.repeat(201) }))).toBe(true);
      expect(isBad(fill({ [key]: '' }))).toBe(true);
      expect(isBad(fill({ [key]: 12 }))).toBe(true);
      expect(parsePrivateMessage(fill({ [key]: 'x'.repeat(200) })).kind).toBe('fill');
    }
  });

  it('reads the subaccount from 0 to 63 and refuses the rest', () => {
    expect(parsePrivateMessage(fill({ subaccount: 0 }))).toMatchObject({ fill: { subaccount: 0 } });
    expect(parsePrivateMessage(fill({ subaccount: 63 }))).toMatchObject({ fill: { subaccount: 63 } });
    for (const v of [-1, 64, 1.5, '3']) expect(isBad(fill({ subaccount: v }))).toBe(true);
    const m = parsePrivateMessage(fill({}, ['subaccount']));
    expect(m.kind === 'fill' && 'subaccount' in m.fill).toBe(false);
  });

  it('reads the exchange index and refuses a negative or odd one', () => {
    expect(parsePrivateMessage(fill({ exchange_index: 0 }))).toMatchObject({ fill: { exchangeIndex: 0 } });
    for (const v of [-1, 1.5, '1']) expect(isBad(fill({ exchange_index: v }))).toBe(true);
  });

  it('leaves out an unreadable legacy action or purchased side, and keeps the fill', () => {
    const m = parsePrivateMessage(fill({ action: 5, purchased_side: 'both' }));
    expect(m.kind).toBe('fill');
    if (m.kind === 'fill') {
      expect('action' in m.fill).toBe(false);
      expect('purchasedSide' in m.fill).toBe(false);
    }
    const empty = parsePrivateMessage(fill({ action: '' }));
    expect(empty.kind === 'fill' && 'action' in empty.fill).toBe(false);
    const long = parsePrivateMessage(fill({ action: 'x'.repeat(201) }));
    expect(long.kind === 'fill' && 'action' in long.fill).toBe(false);
    expect(parsePrivateMessage(fill({ action: 'x'.repeat(200) }))).toMatchObject({ fill: { action: 'x'.repeat(200) } });
    for (const action of ['sell', 'sell_partial', 'sell_to_close']) expect(parsePrivateMessage(fill({ action }))).toMatchObject({ fill: { action } });
    expect(parsePrivateMessage(fill({ purchased_side: 'no' }))).toMatchObject({ fill: { purchasedSide: 'no' } });
  });

  it('reads a null optional field as not sent', () => {
    const m = parsePrivateMessage(fill({ post_position_fp: null, subaccount: null, exchange_index: null, purchased_side: null, action: null, client_order_id: null }));
    expect(m.kind).toBe('fill');
    if (m.kind === 'fill') expect(Object.keys(m.fill).sort()).toEqual(['bookSide', 'count', 'fee', 'isTaker', 'orderId', 'outcomeSide', 'ticker', 'tradeId', 'tsMs', 'yesPrice']);
  });

  it('is bad without a sid or a msg', () => {
    expect(isBad(JSON.stringify({ type: 'fill', msg: fillBody() }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'fill', sid: 'x', msg: fillBody() }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'fill', sid: 1 }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'fill', sid: 1, msg: [] }))).toBe(true);
  });
});

describe('an order update', () => {
  it('is read with every field, in the right units', () => {
    expect(parsePrivateMessage(order())).toEqual({
      kind: 'order',
      sid: 7,
      order: {
        orderId: 'ord-1',
        clientOrderId: 'cl-1',
        ticker: 'KXTEST-1',
        status: 'resting',
        outcomeSide: 'no',
        bookSide: 'ask',
        yesPrice: 4200,
        fillCount: 150,
        remainingCount: 850,
        initialCount: 1000,
        takerFillCost: 630000,
        makerFillCost: 100,
        takerFees: 20000,
        makerFees: 1,
        orderGroupId: 'g-1',
        lastUpdateReason: 'Trade',
        createdTsMs: 1_700_000_000_000,
        lastUpdatedTsMs: 1_700_000_001_000,
        subaccount: 5,
      },
    });
  });

  it('is read with only its required fields, the client order id "" and the rest absent', () => {
    const m = parsePrivateMessage(
      wrap('user_order', { order_id: 'o', ticker: 'M', status: 'executed', book_side: 'bid', yes_price_dollars: '0.5000', fill_count_fp: '1.00', remaining_count_fp: '0.00', initial_count_fp: '1.00' }),
    );
    expect(m).toEqual({
      kind: 'order',
      sid: 7,
      order: { orderId: 'o', clientOrderId: '', ticker: 'M', status: 'executed', bookSide: 'bid', yesPrice: 5000, fillCount: 100, remainingCount: 0, initialCount: 100 },
    });
  });

  it.each(['order_id', 'ticker', 'status', 'book_side', 'yes_price_dollars', 'fill_count_fp', 'remaining_count_fp', 'initial_count_fp'])('is bad without %s', (key) => {
    expect(isBad(order({}, [key]))).toBe(true);
    expect(isBad(order({ [key]: null }))).toBe(true);
  });

  it('reads the four statuses, and anything else as unknown', () => {
    for (const status of ['resting', 'canceled', 'executed', 'unknown']) expect(parsePrivateMessage(order({ status }))).toMatchObject({ order: { status } });
    for (const status of ['pending', 'RESTING', 'cancelled', '']) expect(parsePrivateMessage(order({ status }))).toMatchObject({ order: { status: 'unknown' } });
    expect(isBad(order({ status: 5 }))).toBe(true);
    expect(isBad(order({ status: ['resting'] }))).toBe(true);
  });

  it('keeps each of Kalshi\'s update reasons, and reads any other text as "other"', () => {
    expect([...UPDATE_REASONS]).toEqual(KALSHI_REASONS);
    for (const r of KALSHI_REASONS) expect(parsePrivateMessage(order({ last_update_reason: r }))).toMatchObject({ order: { lastUpdateReason: r } });
    for (const r of ['Mystery', 'trade', '', 5, true, {}, ['Trade'], ['Amend']]) expect(parsePrivateMessage(order({ last_update_reason: r }))).toMatchObject({ order: { lastUpdateReason: 'other' } });
    const none = parsePrivateMessage(order({}, ['last_update_reason']));
    expect(none.kind === 'order' && 'lastUpdateReason' in none.order).toBe(false);
  });

  it('refuses a price, count or amount that is not a plain non-negative decimal string', () => {
    for (const key of ['yes_price_dollars', 'fill_count_fp', 'remaining_count_fp', 'initial_count_fp', 'taker_fill_cost_dollars', 'maker_fill_cost_dollars', 'taker_fees_dollars', 'maker_fees_dollars']) {
      for (const v of ['abc', '1e3', '+1.00', '', '-0.01', '1.0000001', 5, true]) expect(isBad(order({ [key]: v })), `${key}=${JSON.stringify(v)}`).toBe(true);
    }
    expect(isBad(order({ yes_price_dollars: '1.0001' }))).toBe(true);
    expect(parsePrivateMessage(order({ yes_price_dollars: '1.0000' }))).toMatchObject({ order: { yesPrice: 10000 } });
  });

  it('keeps a zero fill, remaining count and cost', () => {
    expect(parsePrivateMessage(order({ fill_count_fp: '0.00', remaining_count_fp: '0', taker_fill_cost_dollars: '0.000000' }))).toMatchObject({
      order: { fillCount: 0, remainingCount: 0, takerFillCost: 0 },
    });
  });

  it('reads the outcome side when sent, leaves it out when not, and refuses an odd one', () => {
    expect(parsePrivateMessage(order({ outcome_side: 'yes' }))).toMatchObject({ order: { outcomeSide: 'yes' } });
    const none = parsePrivateMessage(order({}, ['outcome_side']));
    expect(none.kind === 'order' && 'outcomeSide' in none.order).toBe(false);
    expect(isBad(order({ outcome_side: 'up' }))).toBe(true);
    expect(isBad(order({ book_side: 'sell' }))).toBe(true);
  });

  it('wants the book side, and in exactly Kalshi\'s case', () => {
    expect(isBad(order({}, ['book_side']))).toBe(true);
    for (const v of ['BID', 'Ask', '', 5, true, {}]) expect(isBad(order({ book_side: v })), JSON.stringify(v)).toBe(true);
    expect(parsePrivateMessage(order({ book_side: 'bid' }))).toMatchObject({ order: { bookSide: 'bid' } });
  });

  it('reads a null optional field as not sent', () => {
    const nulls = Object.fromEntries(
      ['outcome_side', 'taker_fill_cost_dollars', 'maker_fill_cost_dollars', 'taker_fees_dollars', 'maker_fees_dollars', 'order_group_id', 'last_update_reason', 'created_ts_ms', 'last_updated_ts_ms', 'subaccount_number'].map((k) => [k, null]),
    );
    const m = parsePrivateMessage(order(nulls));
    expect(m.kind).toBe('order');
    if (m.kind === 'order') {
      expect(Object.keys(m.order).sort()).toEqual(['bookSide', 'clientOrderId', 'fillCount', 'initialCount', 'orderId', 'remainingCount', 'status', 'ticker', 'yesPrice']);
    }
  });

  it('leaves out an empty order group, and a client order id defaults to ""', () => {
    const m = parsePrivateMessage(order({ order_group_id: '' }, ['client_order_id']));
    expect(m.kind === 'order' && 'orderGroupId' in m.order).toBe(false);
    expect(m).toMatchObject({ order: { clientOrderId: '' } });
    expect(isBad(order({ order_group_id: 3 }))).toBe(true);
    expect(isBad(order({ client_order_id: 'x'.repeat(201) }))).toBe(true);
  });

  it('limits the strings to 200 characters and wants the IDs non-empty', () => {
    for (const key of ['order_id', 'ticker']) {
      expect(isBad(order({ [key]: 'x'.repeat(201) }))).toBe(true);
      expect(isBad(order({ [key]: '' }))).toBe(true);
      expect(parsePrivateMessage(order({ [key]: 'x'.repeat(200) })).kind).toBe('order');
    }
  });

  it('reads the times as positive safe integers in milliseconds', () => {
    for (const key of ['created_ts_ms', 'last_updated_ts_ms']) {
      for (const v of [0, -1, 1.5, '1700000000000']) expect(isBad(order({ [key]: v })), `${key}=${JSON.stringify(v)}`).toBe(true);
    }
    const m = parsePrivateMessage(order({}, ['created_ts_ms', 'last_updated_ts_ms']));
    expect(m.kind === 'order' && 'createdTsMs' in m.order).toBe(false);
  });

  it('does not use the deprecated times and ignores the fields it does not read', () => {
    const m = parsePrivateMessage(order({ created_time: 'garbage', last_update_time: 5, expiration_time: {}, self_trade_prevention_type: 7, user_id: 9, exchange_index: 'x' }));
    expect(m.kind).toBe('order');
    // with the current times not sent, the deprecated ones do not stand in, whether usable or not
    for (const created_time of [1_700_000_000_000, 'garbage']) {
      const d = parsePrivateMessage(order({ created_time, last_updated_time: 1_700_000_000_000 }, ['created_ts_ms', 'last_updated_ts_ms']));
      expect(d.kind).toBe('order');
      if (d.kind === 'order') {
        expect('createdTsMs' in d.order).toBe(false);
        expect('lastUpdatedTsMs' in d.order).toBe(false);
      }
    }
  });

  it('reads the subaccount number from 0 to 63 and refuses the rest', () => {
    expect(parsePrivateMessage(order({ subaccount_number: 0 }))).toMatchObject({ order: { subaccount: 0 } });
    expect(parsePrivateMessage(order({ subaccount_number: 63 }))).toMatchObject({ order: { subaccount: 63 } });
    for (const v of [-1, 64, 1.5, '3']) expect(isBad(order({ subaccount_number: v }))).toBe(true);
  });

  it('is bad without a sid or a msg', () => {
    expect(isBad(JSON.stringify({ type: 'user_order', msg: orderBody() }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'user_order', sid: 1 }))).toBe(true);
  });
});

describe('an order group update', () => {
  it('is read with its seq and every field', () => {
    expect(parsePrivateMessage(group())).toEqual({
      kind: 'group',
      sid: 7,
      seq: 4,
      update: { eventType: 'created', orderGroupId: 'g-1', contractsLimit: 2500, tsMs: 1_700_000_002_000 },
    });
  });

  it('reads each event type, and refuses another', () => {
    for (const eventType of ['created', 'triggered', 'reset', 'deleted', 'limit_updated']) expect(parsePrivateMessage(group({ event_type: eventType }))).toMatchObject({ update: { eventType } });
    expect(isBad(group({ event_type: 'exploded' }))).toBe(true);
    expect(isBad(group({ event_type: 'Created' }))).toBe(true);
    expect(isBad(group({ event_type: 3 }))).toBe(true);
  });

  it('leaves out the limit and the time when not sent', () => {
    const m = parsePrivateMessage(group({ event_type: 'triggered' }, ['contracts_limit_fp', 'ts_ms']));
    expect(m).toEqual({ kind: 'group', sid: 7, seq: 4, update: { eventType: 'triggered', orderGroupId: 'g-1' } });
  });

  it('is bad without a seq, an event type or a group id, or with a seq that is not an integer from 1 up', () => {
    expect(isBad(group({}, [], NO_SEQ))).toBe(true);
    for (const seq of [-1, 0, 1.5, '4', null, Number.MAX_SAFE_INTEGER + 2]) expect(isBad(group({}, [], seq)), String(seq)).toBe(true);
    expect(parsePrivateMessage(group({}, [], 1))).toMatchObject({ kind: 'group', seq: 1 });
    expect(parsePrivateMessage(group({}, [], 2))).toMatchObject({ kind: 'group', seq: 2 });
    expect(isBad(group({}, ['event_type']))).toBe(true);
    expect(isBad(group({}, ['order_group_id']))).toBe(true);
    expect(isBad(group({ order_group_id: '' }))).toBe(true);
  });

  it('refuses a limit that is not a plain non-negative decimal string, and a time that is not a positive integer', () => {
    for (const v of ['abc', '-1.00', 25, '1.001', '']) expect(isBad(group({ contracts_limit_fp: v })), String(v)).toBe(true);
    for (const v of [0, -1, 1.5, '1']) expect(isBad(group({ ts_ms: v })), String(v)).toBe(true);
    expect(parsePrivateMessage(group({ contracts_limit_fp: '0.01' }))).toMatchObject({ update: { contractsLimit: 1 } });
  });

  it('reads a null limit or time as not sent', () => {
    const m = parsePrivateMessage(group({ event_type: 'reset', contracts_limit_fp: null, ts_ms: null }));
    expect(m).toStrictEqual({ kind: 'group', sid: 7, seq: 4, update: { eventType: 'reset', orderGroupId: 'g-1' } });
  });

  it('is bad without a sid or a msg', () => {
    expect(isBad(JSON.stringify({ type: 'order_group_updates', seq: 1, msg: { event_type: 'created', order_group_id: 'g' } }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'order_group_updates', seq: 1, sid: 1 }))).toBe(true);
  });
});

describe('the envelopes', () => {
  it('reads subscribed', () => {
    expect(parsePrivateMessage(JSON.stringify({ id: 3, type: 'subscribed', msg: { channel: 'fill', sid: 11 } }))).toEqual({ kind: 'subscribed', id: 3, channel: 'fill', sid: 11 });
    expect(parsePrivateMessage(JSON.stringify({ type: 'subscribed', msg: { channel: 'user_orders', sid: 12 } }))).toEqual({ kind: 'subscribed', channel: 'user_orders', sid: 12 });
  });

  it('is bad when subscribed has no channel or sid in its msg', () => {
    expect(isBad(JSON.stringify({ type: 'subscribed', msg: { sid: 1 } }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'subscribed', msg: { channel: 'fill' } }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'subscribed', msg: { channel: '', sid: 1 } }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'subscribed', msg: { channel: 'x'.repeat(201), sid: 1 } }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'subscribed', msg: { channel: 'fill', sid: '1' } }))).toBe(true);
    expect(isBad(JSON.stringify({ type: 'subscribed', sid: 1 }))).toBe(true); // the sid is read from msg
  });

  it('reads ok and unsubscribed with or without an id and a sid', () => {
    expect(parsePrivateMessage(JSON.stringify({ id: 5, sid: 2, type: 'ok' }))).toEqual({ kind: 'ok', id: 5, sid: 2 });
    expect(parsePrivateMessage(JSON.stringify({ type: 'ok' }))).toEqual({ kind: 'ok' });
    expect(parsePrivateMessage(JSON.stringify({ id: 6, sid: 2, seq: 9, type: 'unsubscribed' }))).toEqual({ kind: 'unsubscribed', id: 6, sid: 2 });
    expect(parsePrivateMessage(JSON.stringify({ type: 'unsubscribed' }))).toEqual({ kind: 'unsubscribed' });
    expect(parsePrivateMessage(JSON.stringify({ id: 'x', sid: 1.5, type: 'ok' }))).toEqual({ kind: 'ok' }); // an unusable id or sid is left out
  });

  it('reads an error as its code only', () => {
    const m = parsePrivateMessage(JSON.stringify({ id: 1, type: 'error', msg: { code: 9, msg: 'Authentication required SECRET-DETAIL' } }));
    expect(m).toEqual({ kind: 'error', id: 1, code: 9 });
    expect(JSON.stringify(m)).not.toContain('SECRET-DETAIL');
    expect(parsePrivateMessage(JSON.stringify({ type: 'error', sid: 4, msg: { code: 8 } }))).toEqual({ kind: 'error', sid: 4, code: 8 });
  });

  it('is bad when an error has no integer code, and never repeats the error text', () => {
    for (const msg of [{ msg: 'Authentication required SECRET-DETAIL' }, { code: '9', msg: 'SECRET-DETAIL' }, { code: 9.5 }, undefined]) {
      const m = parsePrivateMessage(JSON.stringify({ type: 'error', msg }));
      expect(m.kind).toBe('bad');
      expect(JSON.stringify(m)).not.toContain('SECRET-DETAIL');
    }
  });

  it('ignores a type it does not use, naming at most 40 characters of it', () => {
    expect(parsePrivateMessage(JSON.stringify({ type: 'ticker', msg: {} }))).toEqual({ kind: 'ignored', type: 'ticker' });
    const long = parsePrivateMessage(JSON.stringify({ type: 'x'.repeat(100) }));
    expect(long).toEqual({ kind: 'ignored', type: 'x'.repeat(40) });
    const longWithSid = parsePrivateMessage(JSON.stringify({ type: 'x'.repeat(100), sid: 3 }));
    expect(longWithSid).toEqual({ kind: 'ignored', type: 'x'.repeat(40), sid: 3 });
  });

  it('carries the top-level sid of an ignored type when it is a safe integer, and leaves the key out otherwise', () => {
    expect(parsePrivateMessage(JSON.stringify({ type: 'order_group_updates_v2', sid: 1 }))).toEqual({ kind: 'ignored', type: 'order_group_updates_v2', sid: 1 });
    expect(parsePrivateMessage(JSON.stringify({ type: 'ticker', sid: 0, msg: {} }))).toEqual({ kind: 'ignored', type: 'ticker', sid: 0 });
    for (const sid of [1.5, '7', null, true, 1e300]) {
      const m = parsePrivateMessage(JSON.stringify({ type: 'ticker', sid }));
      expect(m).toEqual({ kind: 'ignored', type: 'ticker' });
      expect('sid' in m).toBe(false);
    }
    const none = parsePrivateMessage(JSON.stringify({ type: 'ticker' }));
    expect('sid' in none).toBe(false);
    // The sid is the top-level one, not a field of `msg`.
    const inMsg = parsePrivateMessage(JSON.stringify({ type: 'ticker', msg: { sid: 9 } }));
    expect(inMsg).toEqual({ kind: 'ignored', type: 'ticker' });
    expect('sid' in inMsg).toBe(false);
  });

  it('is bad when it is not JSON, not an object, or has no type', () => {
    expect(parsePrivateMessage('not json')).toEqual({ kind: 'bad', reason: 'not JSON' });
    expect(parsePrivateMessage('')).toEqual({ kind: 'bad', reason: 'not JSON' });
    for (const text of ['null', '5', '"fill"', '[]', '{}', '{"type":5}', '{"type":null}']) expect(parsePrivateMessage(text)).toEqual({ kind: 'bad', reason: 'no type' });
  });
});

describe('what a bad reason says', () => {
  it('is fixed and holds none of the message text', () => {
    const texts = [
      fill({ trade_id: 'LEAK-ID' }, ['order_id']),
      fill({ yes_price_dollars: 'LEAK-PRICE' }),
      fill({ fee_cost: 'LEAK-FEE' }),
      fill({ market_ticker: 'LEAK-TICKER'.repeat(30) }),
      order({ ticker: 'LEAK-TICKER'.repeat(30) }),
      order({ fill_count_fp: 'LEAK-COUNT' }),
      order({ client_order_id: 'LEAK-CLIENT'.repeat(30) }),
      group({ event_type: 'LEAK-EVENT' }),
      group({ order_group_id: 'LEAK'.repeat(100) }),
      group({ contracts_limit_fp: 'LEAK-LIMIT' }),
      JSON.stringify({ type: 'fill', sid: 1, msg: { trade_id: 'LEAK-ID' }, extra: 'LEAK-EXTRA' }),
    ];
    for (const t of texts) {
      const m = parsePrivateMessage(t);
      expect(m.kind).toBe('bad');
      if (m.kind === 'bad') {
        expect(m.reason).not.toMatch(/LEAK/);
        expect(m.reason.length).toBeLessThan(40);
      }
    }
  });

  it('names the kind of message and whether a field is missing or unreadable', () => {
    expect(parsePrivateMessage(fill({}, ['order_id']))).toStrictEqual({ kind: 'bad', reason: 'fill: missing field', what: 'fill' });
    expect(parsePrivateMessage(fill({}, ['is_taker']))).toStrictEqual({ kind: 'bad', reason: 'fill: missing field', what: 'fill' });
    expect(parsePrivateMessage(fill({}, ['count_fp']))).toStrictEqual({ kind: 'bad', reason: 'fill: missing field', what: 'fill' });
    expect(parsePrivateMessage(fill({ count_fp: 'abc' }))).toStrictEqual({ kind: 'bad', reason: 'fill: unreadable value', what: 'fill' });
    expect(parsePrivateMessage(JSON.stringify({ type: 'fill', sid: 1 }))).toStrictEqual({ kind: 'bad', reason: 'fill: fields', what: 'fill' });
    expect(parsePrivateMessage(JSON.stringify({ type: 'order_group_updates', sid: 1, seq: 1 }))).toStrictEqual({ kind: 'bad', reason: 'group: fields', what: 'group' });
    expect(parsePrivateMessage(JSON.stringify({ type: 'order_group_updates', seq: 1, msg: { event_type: 'created', order_group_id: 'g' } }))).toStrictEqual({ kind: 'bad', reason: 'group: fields', what: 'group' });
    expect(parsePrivateMessage(order({}, ['status']))).toStrictEqual({ kind: 'bad', reason: 'order: missing field', what: 'order' });
    expect(parsePrivateMessage(order({ yes_price_dollars: 'abc' }))).toStrictEqual({ kind: 'bad', reason: 'order: unreadable value', what: 'order' });
    expect(parsePrivateMessage(group({}, ['order_group_id']))).toStrictEqual({ kind: 'bad', reason: 'group: missing field', what: 'group' });
    expect(parsePrivateMessage(group({ event_type: 'exploded' }))).toStrictEqual({ kind: 'bad', reason: 'group: unreadable value', what: 'group' });
    expect(parsePrivateMessage(JSON.stringify({ type: 'fill', msg: {} }))).toStrictEqual({ kind: 'bad', reason: 'fill: fields', what: 'fill' });
    expect(parsePrivateMessage(JSON.stringify({ type: 'user_order', sid: 1 }))).toStrictEqual({ kind: 'bad', reason: 'order: fields', what: 'order' });
    expect(parsePrivateMessage(group({}, [], NO_SEQ))).toStrictEqual({ kind: 'bad', reason: 'group: fields', what: 'group' });
    expect(parsePrivateMessage(JSON.stringify({ type: 'subscribed', msg: {} }))).toStrictEqual({ kind: 'bad', reason: 'subscribed: fields' });
    expect(parsePrivateMessage(JSON.stringify({ type: 'error' }))).toStrictEqual({ kind: 'bad', reason: 'error: code' });
  });
});

describe('which kind of message a bad one was', () => {
  const what = (text: string): unknown => {
    const m = parsePrivateMessage(text);
    expect(m.kind).toBe('bad');
    return m.kind === 'bad' ? m.what : 'not bad';
  };

  it('is fill for a bad fill, whether a field is missing, unreadable or the envelope is short', () => {
    expect(what(fill({}, ['order_id']))).toBe('fill');
    expect(what(fill({ count_fp: 'abc' }))).toBe('fill');
    expect(what(JSON.stringify({ type: 'fill', sid: 1 }))).toBe('fill');
    expect(what(JSON.stringify({ type: 'fill', msg: fillBody() }))).toBe('fill');
  });

  it('is order for a bad order update', () => {
    expect(what(order({}, ['status']))).toBe('order');
    expect(what(order({ yes_price_dollars: 'abc' }))).toBe('order');
    expect(what(order({}, ['book_side']))).toBe('order');
    expect(what(JSON.stringify({ type: 'user_order', sid: 1 }))).toBe('order');
    expect(what(JSON.stringify({ type: 'user_order', msg: orderBody() }))).toBe('order');
  });

  it('is group for a bad order group update', () => {
    expect(what(group({}, ['order_group_id']))).toBe('group');
    expect(what(group({ event_type: 'exploded' }))).toBe('group');
    expect(what(group({}, [], NO_SEQ))).toBe('group');
    expect(what(group({}, [], 0))).toBe('group');
    expect(what(JSON.stringify({ type: 'order_group_updates', sid: 1, seq: 1 }))).toBe('group');
  });

  it('is left out, not set to undefined, for anything else that is bad', () => {
    for (const text of ['not json', '', 'null', '{}', '{"type":5}', JSON.stringify({ type: 'subscribed', msg: {} }), JSON.stringify({ type: 'error' }), JSON.stringify({ type: 'error', msg: { code: '9' } })]) {
      const m = parsePrivateMessage(text);
      expect(m.kind, text).toBe('bad');
      expect(Object.keys(m).sort(), text).toEqual(['kind', 'reason']);
    }
  });

  it('is set, as a key of its own, on a bad fill', () => {
    const m = parsePrivateMessage(fill({}, ['order_id']));
    expect(Object.keys(m).sort()).toEqual(['kind', 'reason', 'what']);
  });
});
