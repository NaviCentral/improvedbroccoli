import { describe, expect, it } from 'vitest';
import { OrderBook } from './order-book';
import { parseServerMessage } from './messages';

const msg = (type: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}): string => JSON.stringify({ type, sid: 1, ...extra, msg: body });
const snapshot = (yes: unknown, no: unknown = []): string => msg('orderbook_snapshot', { market_ticker: 'M', yes_dollars_fp: yes, no_dollars_fp: no }, { seq: 1 });
const trade = (body: Record<string, unknown>): string => msg('trade', { market_ticker: 'M', trade_id: 't1', yes_price_dollars: '0.4500', count_fp: '2.00', ...body });
const feeUpdate = (body: Record<string, unknown>): string => msg('event_fee_update', { event_ticker: 'E', ...body });

describe('the reader refuses what a price or a count cannot be', () => {
  it('reads a good snapshot into $0.0001 and 0.01-contract units', () => {
    expect(parseServerMessage(snapshot([['0.4500', '300.00']]))).toMatchObject({ kind: 'snapshot', yes: [{ price: 4500, qty: 30000 }], no: [] });
  });

  it('a price above $1 or below $0 is bad', () => {
    expect(parseServerMessage(snapshot([['1.0001', '1.00']])).kind).toBe('bad');
    expect(parseServerMessage(snapshot([['-0.0100', '1.00']])).kind).toBe('bad');
    expect(parseServerMessage(trade({ yes_price_dollars: '1.5000' })).kind).toBe('bad');
    expect(parseServerMessage(snapshot([['1.0000', '1.00']])).kind).toBe('snapshot'); // $1 itself is a price
  });

  it('a negative level count is bad', () => {
    expect(parseServerMessage(snapshot([['0.4500', '-1.00']])).kind).toBe('bad');
  });

  it('a trade count of 0 or less is bad', () => {
    expect(parseServerMessage(trade({ count_fp: '0.00' })).kind).toBe('bad');
    expect(parseServerMessage(trade({ count_fp: '-1.00' })).kind).toBe('bad');
    expect(parseServerMessage(trade({ count_fp: '0.01' }))).toMatchObject({ kind: 'trade', count: 1 });
  });

  it('a price with more than 4 decimals, or a count with more than 2, is bad', () => {
    expect(parseServerMessage(snapshot([['0.45001', '1.00']])).kind).toBe('bad');
    expect(parseServerMessage(snapshot([['0.4500', '1.001']])).kind).toBe('bad');
  });

  it('never keeps the message text in a bad reason', () => {
    const r = parseServerMessage(snapshot([['secret-text', '1.00']]));
    expect(r).toEqual({ kind: 'bad', reason: 'orderbook_snapshot: unreadable value' });
  });
});

describe('the ticker and trade times', () => {
  const ticker = (ts_ms: unknown): string => msg('ticker', { market_ticker: 'M', ts_ms });

  it('a ticker reads a millisecond time as seconds, and a negative, fractional or unsafe one as none', () => {
    expect(parseServerMessage(ticker(1_700_000_123_456))).toMatchObject({ kind: 'ticker', ts: 1_700_000_123 });
    expect(parseServerMessage(ticker(-5000))).toMatchObject({ kind: 'ticker', ts: null });
    expect(parseServerMessage(ticker(1.5))).toMatchObject({ kind: 'ticker', ts: null });
    expect(parseServerMessage(ticker(2 ** 60))).toMatchObject({ kind: 'ticker', ts: null });
    expect(parseServerMessage(ticker(undefined))).toMatchObject({ kind: 'ticker', ts: null });
  });
});

describe('a trade\'s taker side', () => {
  it('is taker_outcome_side, or the deprecated taker_side when that is absent', () => {
    expect(parseServerMessage(trade({ taker_outcome_side: 'no', taker_side: 'yes' }))).toMatchObject({ takerSide: 'no' });
    expect(parseServerMessage(trade({ taker_side: 'yes' }))).toMatchObject({ takerSide: 'yes' });
    expect(parseServerMessage(trade({ taker_outcome_side: 'maybe', taker_side: 'no' }))).toMatchObject({ takerSide: 'no' });
    expect(parseServerMessage(trade({}))).toMatchObject({ takerSide: null });
  });
});

describe('a fee update', () => {
  it('a cleared override (null) is null, and a given one is kept', () => {
    expect(parseServerMessage(feeUpdate({ fee_type_override: null, fee_multiplier_override: null }))).toMatchObject({
      kind: 'fee-update',
      feeTypeOverride: null,
      feeMultiplierOverride: null,
    });
    expect(parseServerMessage(feeUpdate({ fee_type_override: 'quadratic', fee_multiplier_override: '0.5' }))).toMatchObject({
      feeTypeOverride: 'quadratic',
      feeMultiplierOverride: '0.5',
    });
  });

  it('a missing override is a malformed message, not a clearing', () => {
    expect(parseServerMessage(feeUpdate({ fee_type_override: null })).kind).toBe('bad');
    expect(parseServerMessage(feeUpdate({ fee_multiplier_override: null })).kind).toBe('bad');
  });
});

describe('the order book', () => {
  it('a delta that takes a level below zero returns false and clears the level', () => {
    const book = new OrderBook();
    book.snapshot([{ price: 4000, qty: 100 }], [], 1);
    expect(book.delta('yes', 4000, -150, 2)).toBe(false);
    expect(book.bestBid()).toBeNull();
    expect(book.clock).toBe(2);
    expect(book.delta('yes', 4100, -1, null)).toBe(false); // a level that was never there
    expect(book.levelCount).toBe(0);
  });

  it('a level whose count reaches zero is removed, and a zero-quantity snapshot level is not kept', () => {
    const book = new OrderBook();
    book.snapshot([{ price: 4000, qty: 100 }, { price: 3900, qty: 0 }], [], null);
    expect(book.levels(10).bids).toEqual([{ price: 4000, qty: 100 }]);
    expect(book.delta('yes', 4000, -100, null)).toBe(true);
    expect(book.levelCount).toBe(0);
  });

  it('crossed() is true when the best bid is at or above the best ask', () => {
    const book = new OrderBook();
    book.snapshot([{ price: 4000, qty: 100 }], [{ price: 4100, qty: 100 }], null);
    expect(book.crossed()).toBe(false);
    book.delta('no', 4000, 50, null);
    expect(book.crossed()).toBe(true); // the best bid equals the best ask
    expect(new OrderBook().crossed()).toBe(false); // an empty side is not crossed
  });
});
