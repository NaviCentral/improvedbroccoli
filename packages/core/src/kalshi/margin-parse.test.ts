import { describe, expect, it } from 'vitest';
import {
  parseMarginBookReply,
  parseMarginCandlesReply,
  parseMarginFundingEstimate,
  parseMarginFundingHistoryReply,
  parseMarginMarket,
  parseMarginMarketsReply,
  parseMarginRiskParameters,
  parseMarginTradesReply,
} from './margin-parse';

/** A margin market as Kalshi sends one; the values are invented. */
const raw = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  market_id: 'syn-id', ticker: 'KXSYNTESTPERP', title: '0.0001 SYN', status: 'active', asset_class: 'Crypto', market_version: 2,
  contract_size: '0.000100', underlying_multiplier: '1000.000000', tick_size: '0.0001', fractional_trading_enabled: true, minimum_quantity: '0.01',
  price: '5.123456', bid: '5.1200', bid_size_fp: '12.50', ask: '5.1300', ask_size_fp: '3.00',
  settlement_mark_price: { price: '5.1250', ts_ms: 1_795_000_000_123 }, liquidation_mark_price: { price: '5.1251', ts_ms: 1_795_000_000_456 },
  reference_price: { price: '5.1100', ts_ms: 1_795_000_000_000 },
  leverage_estimate: 6.27, leverage_estimates: { '1000000': 6.11, '1000': 6.27, '10000': null }, long_leverage_estimates: null,
  schedule: { is_open: false, next_close_ts: null, next_open_ts: 1_795_003_600 }, halt_sources: ['corporate_action'],
  volume: '514.00', volume_24h: '20.00', open_interest: '7.25', volume_notional_value_dollars: '2634.123456',
  ...over,
});

/** The fixed message a refusal carries, checked to hold none of the values it was given. */
function refusal(run: () => unknown, ...values: string[]): string {
  try {
    run();
  } catch (err) {
    const message = (err as Error).message;
    for (const v of values) expect(message).not.toContain(v);
    return message;
  }
  throw new Error('expected a refusal');
}

describe('a margin market', () => {
  it("doesn't read the lifetime notional, which KXETHPERP's passed the safe range in $0.000001 units: no warning (decision 51's 137a)", () => {
    const warned: string[] = [];
    const market = parseMarginMarket(raw({ volume_notional_value_dollars: '45066771749.564200' }), (w) => void warned.push(w));
    expect(warned).toEqual([]);
    expect(market).not.toHaveProperty('volumeNotional');
  });

  it('reads every field into integer units, exact ratios and Unix ms', () => {
    expect(parseMarginMarket(raw())).toEqual({
      marketId: 'syn-id', ticker: 'KXSYNTESTPERP', title: '0.0001 SYN', status: 'active', assetClass: 'Crypto', marketVersion: 2,
      contractSize: 100, underlyingMultiplier: 1_000_000_000, tickSize: 100, fractionalTrading: true, minimumQuantity: 1,
      lastPrice: 5_123_456, bid: 5_120_000, bidSize: 1250, ask: 5_130_000, askSize: 300,
      settlementMark: { price: 5_125_000, tsMs: 1_795_000_000_123 }, liquidationMark: { price: 5_125_100, tsMs: 1_795_000_000_456 },
      referencePrice: { price: 5_110_000, tsMs: 1_795_000_000_000 },
      leverageEstimate: '6.27',
      leverageEstimates: [{ notionalDollars: 1000, leverage: '6.27' }, { notionalDollars: 10000, leverage: null }, { notionalDollars: 1_000_000, leverage: '6.11' }],
      longLeverageEstimates: null, shortLeverageEstimates: null,
      schedule: { isOpen: false, nextCloseMs: null, nextOpenMs: 1_795_003_600_000 }, haltSources: ['corporate_action'],
      volume: 51_400, volume24h: 2000, openInterest: 725, volume24hNotional: null, openInterestNotional: null,
    });
  });

  it('reads the placeholders, a zero size and a missing size as no quote, and a null schedule as around the clock', () => {
    const quotes = (over: Record<string, unknown>) => {
      const m = parseMarginMarket(raw(over));
      return [m.bid, m.bidSize, m.ask, m.askSize];
    };
    expect(quotes({ ask: '922337203685477.5807', ask_size_fp: '0.00' })).toEqual([5_120_000, 1250, null, 0]);
    expect(quotes({ ask: '922337203685477.5807', ask_size_fp: '5.00' })).toEqual([5_120_000, 1250, null, 500]);
    expect(quotes({ ask: '0.0000', ask_size_fp: '0.00', bid: '0.0000', bid_size_fp: '0.00' })).toEqual([null, 0, null, 0]);
    expect(quotes({ bid_size_fp: undefined, ask_size_fp: undefined })).toEqual([null, null, null, null]);
    const bare = parseMarginMarket(raw({ settlement_mark_price: undefined, reference_price: null, leverage_estimate: null, leverage_estimates: null, schedule: null }));
    expect([bare.settlementMark, bare.referencePrice, bare.leverageEstimate, bare.leverageEstimates, bare.schedule]).toEqual([null, null, null, null, null]);
  });

  it('refuses a market without a ticker, size, multiplier, tick or readable schedule, naming no value', () => {
    expect(refusal(() => parseMarginMarket(raw({ ticker: '' })))).toBe('margin market: missing "ticker"');
    expect(refusal(() => parseMarginMarket(raw({ contract_size: '0.0000001234' })), '1234')).toMatch(/contract_size/);
    expect(refusal(() => parseMarginMarket(raw({ underlying_multiplier: '0.000000' })))).toMatch(/out of range/);
    expect(refusal(() => parseMarginMarket(raw({ tick_size: 'tick' })), 'tick"')).toMatch(/tick_size/);
    expect(refusal(() => parseMarginMarket(raw({ schedule: undefined })))).toBe('margin market: missing "schedule"');
    expect(refusal(() => parseMarginMarket(raw({ schedule: { is_open: 'yes' } })), 'yes')).toBe('margin market: "schedule" cannot be read');
  });

  it('leaves an unreadable market out of a list and counts it; a reply without a list is refused', () => {
    const list = parseMarginMarketsReply({ markets: [raw(), raw({ tick_size: null })] });
    expect([list.map((m) => m.ticker), list.skipped]).toEqual([['KXSYNTESTPERP'], 1]);
    expect(refusal(() => parseMarginMarketsReply({ markets: 'none' }), 'none')).toBe('margin markets: missing "markets"');
  });
});

describe('a margin book', () => {
  it('sorts each side best first, reads an empty or null side as [], and refuses a level it cannot read', () => {
    const book = parseMarginBookReply({ orderbook: { bids: [['5.1000', '1.00'], ['5.1200', '2.00'], ['5.1100', '3.00']], asks: [['5.1400', '4.00'], ['5.1300', '5.50']] } });
    expect(book).toEqual({
      bids: [{ price: 5_120_000, count: 200 }, { price: 5_110_000, count: 300 }, { price: 5_100_000, count: 100 }],
      asks: [{ price: 5_130_000, count: 550 }, { price: 5_140_000, count: 400 }],
    });
    expect(parseMarginBookReply({ orderbook: { bids: [], asks: null } })).toEqual({ bids: [], asks: [] });
    expect(refusal(() => parseMarginBookReply({ orderbook: { bids: [['5.1', 1]], asks: [] } }))).toBe('margin orderbook: a level cannot be read');
    expect(refusal(() => parseMarginBookReply({ orderbook: { bids: [['0.0000', '1.00']], asks: [] } }))).toBe('margin orderbook: a level is out of range');
    expect(refusal(() => parseMarginBookReply({}))).toBe('margin orderbook: not an object');
  });
});

describe('margin candles', () => {
  const none = { open: null, high: null, low: null, close: null };
  it('reads trades as null when nothing traded, the ask as null with no asks or a placeholder, a zero bid as none, and an unusable notional or open interest as none', () => {
    const warned: string[] = [];
    const candles = parseMarginCandlesReply(
      {
        ticker: 'KXSYNTESTPERP',
        candlesticks: [
          { end_period_ts: 1_795_003_600, bid: { open: '5.1000', high: '5.1200', low: '5.0900', close: '5.1100' }, ask: none, price: { ...none, mean: null, previous: '5.1050' }, volume: '0.00', volume_notional_value_dollars: '0.000000', open_interest: '7.00', open_interest_notional_value_dollars: '35.770000' },
          { end_period_ts: 1_795_007_200, bid: { open: '0.0000', high: '5.1', low: '0.0000', close: '5.1' }, ask: { open: '922337203685477.5807', high: '5.2', low: '5.2', close: '5.2' }, price: { open: '5.15', high: '5.15', low: '5.15', close: '5.15', mean: '5.15', previous: null }, volume: '2.50', volume_notional_value_dollars: 'n/a', open_interest: 'seven' },
          { end_period_ts: 1_795_010_800, price: { open: 'five' } },
        ],
      },
      60, (w) => warned.push(w),
    );
    expect([candles.skipped, warned]).toEqual([1, ['margin candle: "volume_notional_value_dollars" is not a usable number', 'margin candle: "open_interest" is not a usable number', 'candlesticks[2] skipped: margin candle: not a usable number']]);
    expect(candles[0]).toEqual({
      startMs: 1_795_000_000_000, endMs: 1_795_003_600_000, periodMinutes: 60,
      price: { ...none, mean: null, previous: 5_105_000 }, bid: { open: 5_100_000, high: 5_120_000, low: 5_090_000, close: 5_110_000 }, ask: none,
      volume: 0, volumeNotional: 0, openInterest: 700, openInterestNotional: 35_770_000,
    });
    const kept = candles[1]!;
    expect([kept.bid, kept.ask.open, kept.price.close, kept.price.previous, kept.volume, kept.volumeNotional, kept.openInterest]).toEqual([{ open: null, high: 5_100_000, low: null, close: 5_100_000 }, null, 5_150_000, null, 250, null, null]);
    expect(refusal(() => parseMarginCandlesReply({ candlesticks: null }, 1))).toBe('margin candles: missing "candlesticks"');
  });
});

describe('margin trades, funding and risk', () => {
  it('reads a trades page, leaves an unreadable trade out, and reads an empty cursor as the last page', () => {
    const trade = { trade_id: 't1', ticker: 'KXSYNTESTPERP', count: '0.25', price: '5.1300', created_time: '2026-11-27T10:15:42.123456Z', taker_side: 'ask', is_block_trade: false };
    const page = parseMarginTradesReply({ trades: [trade, { ...trade, taker_side: 'yes' }], cursor: '' });
    expect(page).toEqual({
      items: [{ tradeId: 't1', ticker: 'KXSYNTESTPERP', count: 25, price: 5_130_000, createdMs: Date.UTC(2026, 10, 27, 10, 15, 42, 123), takerSide: 'ask', isBlockTrade: false }],
      cursor: null,
      skipped: 1,
    });
    expect(parseMarginTradesReply({ trades: [], cursor: 'next' }).cursor).toBe('next');
    expect(refusal(() => parseMarginTradesReply({ trades: [], cursor: 7 }))).toBe('margin trades: "cursor" is not text');
  });

  it('keeps funding rates and the premium index as exact text, and refuses an estimate without its next time', () => {
    const estimate = { market_ticker: 'KXSYNTESTPERP', computed_time: '2026-11-27T16:00:00Z', funding_rate: 1e-7, mark_price: '5.9643', next_funding_time: '2026-11-27T21:00:00Z', premium_index: '-0.000150', premium_index_ts: '2026-11-27T15:59:59Z' };
    expect(parseMarginFundingEstimate(estimate)).toEqual({
      ticker: 'KXSYNTESTPERP', computedMs: Date.UTC(2026, 10, 27, 16), rate: '0.0000001', markPrice: 5_964_300,
      nextFundingMs: Date.UTC(2026, 10, 27, 21), premiumIndex: '-0.00015', premiumIndexMs: Date.UTC(2026, 10, 27, 15, 59, 59),
    });
    expect(parseMarginFundingEstimate({ next_funding_time: '2026-11-27T21:00:00Z' }).rate).toBeNull();
    expect(refusal(() => parseMarginFundingEstimate({ ...estimate, next_funding_time: 'soon' }), 'soon')).toBe('margin funding estimate: missing "next_funding_time"');
    const history = parseMarginFundingHistoryReply({ funding_rates: [{ market_ticker: 'KXSYNTESTPERP', funding_time: '2026-11-27T13:00:00Z', funding_rate: 0.0000125, mark_price: '5.9' }, { market_ticker: 'KXSYNTESTPERP' }] });
    expect([[...history], history.skipped]).toEqual([[{ ticker: 'KXSYNTESTPERP', fundingMs: Date.UTC(2026, 10, 27, 13), rate: '0.0000125', markPrice: 5_900_000 }], 1]);
  });

  it('reads the risk parameters, leaving out a multiplier it cannot read', () => {
    const risk = parseMarginRiskParameters({ liquidation_margin_ratio_threshold: 1, queue_entry_margin_ratio_threshold: 1.1, initial_margin_multiplier: { KXSYNTESTPERP: 1.5, KXSYNBADPERP: 'x' } });
    expect([risk.liquidationMarginRatio, risk.queueEntryMarginRatio, [...risk.initialMarginMultipliers], risk.skipped]).toEqual(['1', '1.1', [['KXSYNTESTPERP', '1.5']], 1]);
    expect(refusal(() => parseMarginRiskParameters({ initial_margin_multiplier: {} }))).toMatch(/liquidation_margin_ratio_threshold/);
  });
});
