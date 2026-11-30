/**
 * `parseRestFill` (step 10a, KaDesk's decision 48): each rule, each field missing or bad, the two name pairs, the time, the never-set fields, the
 * same facts as the private feed's parser gives, and the ledger store's own fill check. Synthetic data only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { parsePrivateMessage, type PrivateFill } from '../live/private-messages';
import { LedgerStore } from '../ledger/ledger-store';
import { useTempDir } from '../test-support/temp-dir';
import { parseRestFill } from './fills-map';

/** 2023-11-14T22:13:20Z */
const T0_MS = 1_700_000_000_000;

function item(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fill_id: 'fill-1',
    order_id: 'order-1',
    ticker: 'KXTEST-26NOV17-T50',
    is_taker: true,
    outcome_side: 'yes',
    yes_price_dollars: '0.5600',
    count_fp: '1.50',
    fee_cost: '0.012345',
    created_time: '2023-11-14T22:13:20Z',
    ...over,
  };
}

/** The item with a key removed. */
function without(...keys: string[]): Record<string, unknown> {
  const o = item();
  for (const k of keys) delete o[k];
  return o;
}

const GOOD: PrivateFill = {
  tradeId: 'fill-1',
  orderId: 'order-1',
  ticker: 'KXTEST-26NOV17-T50',
  isTaker: true,
  outcomeSide: 'yes',
  yesPrice: 5600,
  count: 150,
  fee: 12_345,
  tsMs: T0_MS,
};

describe('parseRestFill: a good item', () => {
  it('reads the required facts exactly, and leaves out what REST never gives', () => {
    expect(parseRestFill(item())).toEqual(GOOD);
  });
  it('reads every optional field it has', () => {
    expect(parseRestFill(item({ book_side: 'bid', subaccount_number: 3, exchange_index: 7 }))).toEqual({ ...GOOD, bookSide: 'bid', subaccount: 3, exchangeIndex: 7 });
    expect(parseRestFill(item({ outcome_side: 'no', book_side: 'ask', subaccount_number: 0, exchange_index: 0 }))).toEqual({
      ...GOOD,
      outcomeSide: 'no',
      bookSide: 'ask',
      subaccount: 0,
      exchangeIndex: 0,
    });
  });
  it('reads a taker and a maker, a price of 0 and of $1, a fee of 0, and the finest units', () => {
    expect(parseRestFill(item({ is_taker: false }))?.isTaker).toBe(false);
    expect(parseRestFill(item({ yes_price_dollars: '0.0000' }))?.yesPrice).toBe(0);
    expect(parseRestFill(item({ yes_price_dollars: '1.0000' }))?.yesPrice).toBe(10_000);
    expect(parseRestFill(item({ fee_cost: '0.000000' }))?.fee).toBe(0);
    expect(parseRestFill(item({ fee_cost: '0' }))?.fee).toBe(0);
    expect(parseRestFill(item({ count_fp: '0.01' }))?.count).toBe(1);
    expect(parseRestFill(item({ yes_price_dollars: '0.0001' }))?.yesPrice).toBe(1);
  });
  it('has no key set to undefined, and the optional ones absent', () => {
    const out = parseRestFill(item())!;
    expect(Object.keys(out).sort()).toEqual(['count', 'fee', 'isTaker', 'orderId', 'outcomeSide', 'tradeId', 'ticker', 'tsMs', 'yesPrice'].sort());
  });
  it('ignores what it does not read, and never sets clientOrderId, postPosition, purchasedSide or action', () => {
    const out = parseRestFill(
      item({
        client_order_id: 'cid-1',
        post_position_fp: '12.00',
        purchased_side: 'yes',
        action: 'buy',
        side: 'yes',
        yes_price: 56,
        no_price_dollars: '0.4400',
        count: 2,
        extra: { a: 1 },
      }),
    )!;
    expect(out).toEqual(GOOD);
    for (const k of ['clientOrderId', 'postPosition', 'purchasedSide', 'action']) expect(k in out).toBe(false);
  });
});

describe('parseRestFill: not an item', () => {
  it.each([null, undefined, 'x', 5, true, [], [item()]])('%j is null', (v) => {
    expect(parseRestFill(v)).toBeNull();
  });
  it('an empty object is null', () => {
    expect(parseRestFill({})).toBeNull();
  });
});

describe('parseRestFill: the trade ID, from fill_id and trade_id', () => {
  it('takes fill_id, or trade_id when fill_id is not given', () => {
    expect(parseRestFill(without('fill_id'))).toBeNull();
    expect(parseRestFill({ ...without('fill_id'), trade_id: 'trade-9' })?.tradeId).toBe('trade-9');
    expect(parseRestFill(item({ fill_id: null, trade_id: 'trade-9' }))?.tradeId).toBe('trade-9');
    expect(parseRestFill(item({ trade_id: null }))?.tradeId).toBe('fill-1');
  });
  it('takes both when they agree, and is null when they differ', () => {
    expect(parseRestFill(item({ trade_id: 'fill-1' }))?.tradeId).toBe('fill-1');
    expect(parseRestFill(item({ trade_id: 'fill-2' }))).toBeNull();
  });
  it.each([['empty', ''], ['a number', 5], ['an object', {}], ['too long', 'x'.repeat(201)], ['a boolean', false]])('a fill_id that is %s is null', (_n, v) => {
    expect(parseRestFill(item({ fill_id: v }))).toBeNull();
    // Nor does a good trade_id stand in for a fill_id that is there and bad.
    expect(parseRestFill(item({ fill_id: v, trade_id: 'trade-9' }))).toBeNull();
  });
  it('a trade_id that is there and bad is null, too', () => {
    expect(parseRestFill(item({ trade_id: '' }))).toBeNull();
    expect(parseRestFill(item({ trade_id: 7 }))).toBeNull();
  });
  it.each([['empty', ''], ['a number', 7], ['an object', {}], ['too long', 'x'.repeat(201)], ['a boolean', false]])(
    'a trade_id that is %s is null when there is no fill_id to disagree with it',
    (_n, v) => {
      expect(parseRestFill({ ...without('fill_id'), trade_id: v })).toBeNull();
      expect(parseRestFill(item({ fill_id: null, trade_id: v }))).toBeNull();
    },
  );
  it('keeps an ID of 200 characters', () => {
    expect(parseRestFill(item({ fill_id: 'x'.repeat(200) }))?.tradeId).toHaveLength(200);
  });
});

describe('parseRestFill: the ticker, from ticker and market_ticker', () => {
  it('takes ticker, or market_ticker when ticker is not given', () => {
    expect(parseRestFill(without('ticker'))).toBeNull();
    expect(parseRestFill({ ...without('ticker'), market_ticker: 'KXOTHER-1' })?.ticker).toBe('KXOTHER-1');
    expect(parseRestFill(item({ ticker: null, market_ticker: 'KXOTHER-1' }))?.ticker).toBe('KXOTHER-1');
  });
  it('takes both when they agree, and is null when they differ', () => {
    expect(parseRestFill(item({ market_ticker: 'KXTEST-26NOV17-T50' }))?.ticker).toBe('KXTEST-26NOV17-T50');
    expect(parseRestFill(item({ market_ticker: 'KXOTHER-1' }))).toBeNull();
  });
  it.each([['empty', ''], ['a number', 5], ['too long', 'x'.repeat(201)]])('a ticker that is %s is null, whatever market_ticker says', (_n, v) => {
    expect(parseRestFill(item({ ticker: v }))).toBeNull();
    expect(parseRestFill(item({ ticker: v, market_ticker: 'KXOTHER-1' }))).toBeNull();
  });
  it.each([['empty', ''], ['a number', 5], ['too long', 'x'.repeat(201)]])('a market_ticker that is %s is null when there is no ticker to disagree with it', (_n, v) => {
    expect(parseRestFill({ ...without('ticker'), market_ticker: v })).toBeNull();
    expect(parseRestFill(item({ ticker: null, market_ticker: v }))).toBeNull();
  });
});

describe('parseRestFill: the required fields', () => {
  it.each(['order_id', 'is_taker', 'outcome_side', 'yes_price_dollars', 'count_fp', 'fee_cost'])('%s missing or null is null', (key) => {
    expect(parseRestFill(without(key))).toBeNull();
    expect(parseRestFill(item({ [key]: null }))).toBeNull();
  });
  it.each([['empty', ''], ['a number', 5], ['too long', 'x'.repeat(201)], ['an object', {}]])('an order_id that is %s is null', (_n, v) => {
    expect(parseRestFill(item({ order_id: v }))).toBeNull();
  });
  it.each([['a string', 'true'], ['a number', 1], ['0', 0]])('an is_taker that is %s is null', (_n, v) => {
    expect(parseRestFill(item({ is_taker: v }))).toBeNull();
  });
  it.each(['buy', 'YES', '', 1, true, 'bid'])('an outcome_side of %j is null', (v) => {
    expect(parseRestFill(item({ outcome_side: v }))).toBeNull();
  });
});

describe('parseRestFill: price, count and fee (as the feed reads them)', () => {
  it.each([
    ['a JSON number', 0.56],
    ['negative', '-0.0100'],
    ['above $1', '1.0001'],
    ['finer than $0.0001', '0.56001'],
    ['not a decimal', 'abc'],
    ['empty', ''],
    ['an exponent', '5.6e-1'],
    ['too large', '99999999999999999999'],
  ])('a yes_price_dollars that is %s is null', (_n, v) => {
    expect(parseRestFill(item({ yes_price_dollars: v }))).toBeNull();
  });
  it.each([
    ['a JSON number', 1.5],
    ['zero', '0.00'],
    ['negative', '-1.00'],
    ['finer than 0.01', '1.001'],
    ['not a decimal', 'x'],
    ['empty', ''],
  ])('a count_fp that is %s is null', (_n, v) => {
    expect(parseRestFill(item({ count_fp: v }))).toBeNull();
  });
  it.each([
    ['a JSON number', 0.01],
    ['negative', '-0.000001'],
    ['finer than $0.000001', '0.0000001'],
    ['not a decimal', 'x'],
    ['empty', ''],
  ])('a fee_cost that is %s is null', (_n, v) => {
    expect(parseRestFill(item({ fee_cost: v }))).toBeNull();
  });
  it('reads a count with trailing zeros past the scale exactly, and refuses non-zero ones', () => {
    expect(parseRestFill(item({ count_fp: '1.5000' }))?.count).toBe(150);
    expect(parseRestFill(item({ count_fp: '1.5001' }))).toBeNull();
  });
});

describe('parseRestFill: book_side', () => {
  it('leaves it out when absent, null or unreadable (as the feed does)', () => {
    for (const v of [undefined, null, '', 'buy', 5, true]) {
      const out = parseRestFill(item({ book_side: v }));
      expect(out, String(v)).toEqual(GOOD);
      expect('bookSide' in out!).toBe(false);
    }
  });
  it('reads a bid with outcome yes and an ask with outcome no', () => {
    expect(parseRestFill(item({ outcome_side: 'yes', book_side: 'bid' }))?.bookSide).toBe('bid');
    expect(parseRestFill(item({ outcome_side: 'no', book_side: 'ask' }))?.bookSide).toBe('ask');
  });
  it('is null when it contradicts the outcome side', () => {
    expect(parseRestFill(item({ outcome_side: 'yes', book_side: 'ask' }))).toBeNull();
    expect(parseRestFill(item({ outcome_side: 'no', book_side: 'bid' }))).toBeNull();
  });
});

describe('parseRestFill: the time, created_time and then ts', () => {
  it('reads created_time with a zone, an offset and fractional seconds', () => {
    expect(parseRestFill(item({ created_time: '2023-11-14T22:13:20Z' }))?.tsMs).toBe(T0_MS);
    expect(parseRestFill(item({ created_time: '2023-11-15T00:13:20+02:00' }))?.tsMs).toBe(T0_MS);
    expect(parseRestFill(item({ created_time: '2023-11-14T22:13:20.456Z' }))?.tsMs).toBe(T0_MS + 456);
  });
  it('reads ts, whole Unix seconds, times 1000, when created_time is not given', () => {
    expect(parseRestFill(item({ created_time: undefined, ts: 1_700_000_000 }))?.tsMs).toBe(T0_MS);
    expect(parseRestFill(item({ created_time: null, ts: 1_700_000_000 }))?.tsMs).toBe(T0_MS);
  });
  it('prefers created_time to ts when both are given', () => {
    expect(parseRestFill(item({ created_time: '2023-11-14T22:13:20Z', ts: 1_600_000_000 }))?.tsMs).toBe(T0_MS);
  });
  it('is null with neither', () => {
    expect(parseRestFill(without('created_time'))).toBeNull();
    expect(parseRestFill(item({ created_time: null, ts: null }))).toBeNull();
  });
  it.each([
    ['garbage', 'soon'],
    ['empty', ''],
    ['a number', 1_700_000_000_000],
    ['without a zone', '2023-11-14T22:13:20'],
    ['a date only', '2023-11-14'],
    ['a bare number-like string', '12'],
    ['the epoch itself', '1970-01-01T00:00:00Z'],
    ['before the epoch', '1969-12-31T23:59:59Z'],
  ])('a created_time that is %s is null, and does not fall back to ts', (_n, v) => {
    expect(parseRestFill(item({ created_time: v }))).toBeNull();
    expect(parseRestFill(item({ created_time: v, ts: 1_700_000_000 }))).toBeNull();
  });
  it.each([
    ['a string', '1700000000'],
    ['zero', 0],
    ['negative', -5],
    ['fractional', 1.5],
    ['in milliseconds', 1_700_000_000_000],
    ['not finite', Number.POSITIVE_INFINITY],
  ])('a ts that is %s is null', (_n, v) => {
    expect(parseRestFill(item({ created_time: undefined, ts: v }))).toBeNull();
  });
});

describe('parseRestFill: subaccount_number and exchange_index', () => {
  it('leaves the subaccount out when absent or null', () => {
    expect('subaccount' in parseRestFill(item())!).toBe(false);
    expect('subaccount' in parseRestFill(item({ subaccount_number: null }))!).toBe(false);
  });
  it.each([0, 1, 32, 63])('keeps a subaccount of %i', (n) => {
    expect(parseRestFill(item({ subaccount_number: n }))?.subaccount).toBe(n);
  });
  it.each([-1, 64, 1.5, '1', true, Number.NaN, 2 ** 60])('a subaccount_number of %j is null (the item is not recorded)', (n) => {
    expect(parseRestFill(item({ subaccount_number: n }))).toBeNull();
  });
  it('leaves the exchange index out when absent or null, and keeps a whole number from 0', () => {
    expect('exchangeIndex' in parseRestFill(item())!).toBe(false);
    expect('exchangeIndex' in parseRestFill(item({ exchange_index: null }))!).toBe(false);
    expect(parseRestFill(item({ exchange_index: 0 }))?.exchangeIndex).toBe(0);
    expect(parseRestFill(item({ exchange_index: 12_345 }))?.exchangeIndex).toBe(12_345);
  });
  it.each([-1, 1.5, '1', true, Number.NaN])('an exchange_index of %j is null', (n) => {
    expect(parseRestFill(item({ exchange_index: n }))).toBeNull();
  });
});

/** The feed's message for the fill in `item`, built from the same facts. */
function feedFill(over: Record<string, unknown> = {}): PrivateFill {
  const msg = parsePrivateMessage(
    JSON.stringify({
      type: 'fill',
      sid: 1,
      msg: {
        trade_id: 'fill-1',
        order_id: 'order-1',
        client_order_id: 'cid-1',
        market_ticker: 'KXTEST-26NOV17-T50',
        is_taker: true,
        outcome_side: 'yes',
        book_side: 'bid',
        yes_price_dollars: '0.5600',
        count_fp: '1.50',
        fee_cost: '0.012345',
        post_position_fp: '3.00',
        ts_ms: T0_MS,
        subaccount: 2,
        exchange_index: 9,
        ...over,
      },
    }),
  );
  if (msg.kind !== 'fill') throw new Error('the feed did not read the fill');
  return msg.fill;
}

describe('the same fill from the feed and from REST', () => {
  it('gives equal required facts, bookSide, subaccount and exchangeIndex', () => {
    const rest = parseRestFill(item({ book_side: 'bid', subaccount_number: 2, exchange_index: 9 }))!;
    const feed = feedFill();
    for (const k of ['tradeId', 'orderId', 'ticker', 'isTaker', 'outcomeSide', 'yesPrice', 'count', 'fee', 'tsMs', 'bookSide', 'subaccount', 'exchangeIndex'] as const) {
      expect(rest[k], k).toEqual(feed[k]);
    }
    // What only the feed has: the client order ID and the post-position.
    expect(feed.clientOrderId).toBe('cid-1');
    expect(feed.postPosition).toBe(300);
    expect('clientOrderId' in rest).toBe(false);
    expect('postPosition' in rest).toBe(false);
  });
  it.each([
    ['no side', { outcome_side: 'no', book_side: 'ask' }, { outcome_side: 'no', book_side: 'ask' }],
    ['a maker at 0', { is_taker: false, yes_price_dollars: '0.0000' }, { is_taker: false, yes_price_dollars: '0.0000' }],
    ['a fee of 0 and a $1 price', { fee_cost: '0.000000', yes_price_dollars: '1.0000' }, { fee_cost: '0.000000', yes_price_dollars: '1.0000' }],
    ['the finest units', { count_fp: '0.01', fee_cost: '0.000001', yes_price_dollars: '0.0001' }, { count_fp: '0.01', fee_cost: '0.000001', yes_price_dollars: '0.0001' }],
  ])('agrees for %s', (_n, feedOver, restOver) => {
    const rest = parseRestFill(item({ subaccount_number: 2, exchange_index: 9, ...restOver }))!;
    const feed = feedFill(feedOver);
    expect(rest.yesPrice).toBe(feed.yesPrice);
    expect(rest.count).toBe(feed.count);
    expect(rest.fee).toBe(feed.fee);
    expect(rest.outcomeSide).toBe(feed.outcomeSide);
    expect(rest.isTaker).toBe(feed.isTaker);
    expect(rest.subaccount).toBe(feed.subaccount);
    expect(rest.exchangeIndex).toBe(feed.exchangeIndex);
  });
  it('refuses what the feed refuses: a JSON number, a negative, a price above $1', () => {
    for (const over of [{ yes_price_dollars: 0.56 }, { count_fp: -1 }, { fee_cost: 0.01 }, { yes_price_dollars: '1.0001' }, { count_fp: '-1.00' }]) {
      const feed = parsePrivateMessage(JSON.stringify({ type: 'fill', sid: 1, msg: { trade_id: 'f', order_id: 'o', market_ticker: 'T', is_taker: true, outcome_side: 'yes', yes_price_dollars: '0.5000', count_fp: '1.00', fee_cost: '0.000000', ts_ms: T0_MS, ...over } }));
      expect(feed.kind, JSON.stringify(over)).toBe('bad');
      expect(parseRestFill(item(over)), JSON.stringify(over)).toBeNull();
    }
  });
});

describe('the ledger store accepts a parsed REST fill', () => {
  const tmp = useTempDir('improvedbroccoli-fills-map-');
  const opened: LedgerStore[] = [];
  afterEach(() => {
    while (opened.length > 0) opened.pop()?.close();
  });

  it('adds a REST fill, with and without every optional field', () => {
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    const plain = parseRestFill(item())!;
    const full = parseRestFill(item({ fill_id: 'fill-2', book_side: 'bid', subaccount_number: 63, exchange_index: 4 }))!;
    const zero = parseRestFill(item({ fill_id: 'fill-3', yes_price_dollars: '0.0000', fee_cost: '0', count_fp: '0.01', created_time: undefined, ts: 1_700_000_000 }))!;
    for (const fill of [plain, full, zero]) {
      expect(store.addFill({ source: 'rest', receivedAtMs: T0_MS + 1, fill, raw: JSON.stringify(item()) })).toBe('added');
    }
    // The same fill again is a repeat, not a conflict.
    expect(store.addFill({ source: 'rest', receivedAtMs: T0_MS + 2, fill: parseRestFill(item())!, raw: JSON.stringify(item()) })).toBe('repeat');
  });

  describe('the same fill from both parsers', () => {
    // The feed's ts_ms and REST's created_time fall in the same second but are different milliseconds: the ledger compares seconds.
    const restItem = (): Record<string, unknown> => item({ created_time: '2023-11-14T22:13:20.456Z', book_side: 'bid', subaccount_number: 2, exchange_index: 9 });
    const feedCopy = (): PrivateFill => feedFill({ ts_ms: T0_MS + 123 });

    it('the feed\'s copy first, then REST\'s copy of it, is a repeat, with no conflict', () => {
      const store = LedgerStore.open(tmp.file('feed-first', 'ledger.db'), 'production');
      opened.push(store);
      const feed = feedCopy();
      const rest = parseRestFill(restItem())!;
      expect(rest.tsMs).not.toBe(feed.tsMs);
      expect(Math.floor(rest.tsMs / 1000)).toBe(Math.floor(feed.tsMs / 1000));
      expect(store.addFill({ source: 'feed', receivedAtMs: T0_MS + 1, fill: feed, raw: '{"type":"fill"}' })).toBe('added');
      expect(store.addFill({ source: 'rest', receivedAtMs: T0_MS + 2, fill: rest, raw: JSON.stringify(restItem()) })).toBe('repeat');
      expect(store.conflictCount()).toBe(0);
      expect(store.fillCount()).toBe(1);
    });
    it('REST\'s copy first, then the feed\'s, which adds the client order ID and the post-position, is an extra, with no conflict', () => {
      const store = LedgerStore.open(tmp.file('rest-first', 'ledger.db'), 'production');
      opened.push(store);
      const feed = feedCopy();
      const rest = parseRestFill(restItem())!;
      expect(feed.clientOrderId).toBe('cid-1');
      expect(feed.postPosition).toBe(300);
      expect(store.addFill({ source: 'rest', receivedAtMs: T0_MS + 1, fill: rest, raw: JSON.stringify(restItem()) })).toBe('added');
      expect(store.addFill({ source: 'feed', receivedAtMs: T0_MS + 2, fill: feed, raw: '{"type":"fill"}' })).toBe('extra');
      expect(store.conflictCount()).toBe(0);
      expect(store.fillCount()).toBe(1);
    });
  });
});
