/**
 * SYNTHETIC fixtures shaped like Kalshi's public responses (the data boundary in
 * CLAUDE.md: committed test data is never production data). Tickers and values are invented.
 */
import { parseEvent, parseMarket, parseSeries } from './parse';
import type { KalshiEvent, Market, Raw, Series } from './types';

export function syntheticMarket(overrides: Raw = {}): Raw {
  return {
    ticker: 'KXTEST-26JAN01-T50',
    event_ticker: 'KXTEST-26JAN01',
    exchange_index: 0,
    market_type: 'binary',
    status: 'active',
    title: 'Will the synthetic index close above 50?',
    yes_sub_title: 'Above 50',
    no_sub_title: 'At or below 50',
    rules_primary: 'Resolves Yes if the synthetic index closes above 50.',
    rules_secondary: 'Rounded to one decimal.',
    expected_expiration_time: '2026-01-02T06:00:00Z',
    notional_value_dollars: '1.0000',
    created_time: '2026-01-01T00:00:00.500000Z',
    open_time: '2026-01-01T01:00:00Z',
    close_time: '2026-01-02T00:00:00Z',
    expiration_time: '2026-01-02T00:00:00Z',
    updated_time: '2026-01-01T12:00:00.250000Z',
    strike_type: 'greater',
    floor_strike: 50.5,
    price_level_structure: 'linear_cent',
    price_ranges: [{ start: '0.0000', end: '1.0000', step: '0.0100' }],
    result: '',
    yes_bid_dollars: '0.4200',
    yes_ask_dollars: '0.4500',
    no_bid_dollars: '0.5500',
    no_ask_dollars: '0.5800',
    last_price_dollars: '0.4400',
    volume_fp: '1234.50',
    volume_24h_fp: '100.00',
    open_interest_fp: '999.99',
    yes_bid_size_fp: '10.00',
    yes_ask_size_fp: '5.00',
    ...overrides,
  };
}

export function syntheticEvent(overrides: Raw = {}): Raw {
  return {
    event_ticker: 'KXTEST-26JAN01',
    series_ticker: 'KXTEST',
    title: 'Synthetic index close',
    sub_title: 'On Jan 1',
    category: 'Economics',
    exchange_index: 0,
    mutually_exclusive: true,
    collateral_return_type: '',
    strike_period: 'day',
    settlement_sources: [{ name: 'Synthetic Source', url: 'https://source.test' }],
    last_updated_ts: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export function syntheticSeries(overrides: Raw = {}): Raw {
  return {
    ticker: 'KXTEST',
    title: 'Synthetic index',
    category: 'Economics',
    tags: ['Synthetic', 'Test'],
    frequency: 'daily',
    settlement_sources: [{ name: 'Synthetic Source', url: 'https://source.test' }],
    fee_type: 'quadratic',
    fee_multiplier: 1,
    exchange_index: 0,
    last_updated_ts: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

/** The parsed forms: `parseMarket(syntheticMarket(overrides))` and its two siblings. */
export const market = (overrides: Raw = {}): Market => parseMarket(syntheticMarket(overrides));
export const event = (overrides: Raw = {}): KalshiEvent => parseEvent(syntheticEvent(overrides));
export const series = (overrides: Raw = {}): Series => parseSeries(syntheticSeries(overrides));

/** `GET /portfolio/balance`'s reply: `portfolio_value` in whole cents, `updated_ts` a Unix time. */
export function syntheticBalance(overrides: Raw = {}): Raw {
  return {
    balance: 12345,
    balance_dollars: '123.4500',
    portfolio_value: 20000,
    updated_ts: 1_767_225_600,
    // Kalshi's docs name the item's field `balance` (a dollar string), not `balance_dollars`.
    balance_breakdown: [{ exchange_index: 0, balance: '123.4500' }],
    ...overrides,
  };
}

/** One `market_positions` entry: a YES position of 10 contracts. */
export function syntheticMarketPosition(overrides: Raw = {}): Raw {
  return {
    ticker: 'KXTEST-26JAN01-T50',
    exchange_index: 0,
    total_traded_dollars: '4.200000',
    position_fp: '10.00',
    market_exposure_dollars: '4.200000',
    realized_pnl_dollars: '0.000000',
    fees_paid_dollars: '0.123456',
    last_updated_ts: '2026-01-01T12:00:00Z',
    netting_enabled: false,
    ...overrides,
  };
}

/** One `event_positions` entry. */
export function syntheticEventPosition(overrides: Raw = {}): Raw {
  return {
    event_ticker: 'KXTEST-26JAN01',
    total_cost_dollars: '4.200000',
    total_cost_shares_fp: '10.00',
    event_exposure_dollars: '4.200000',
    realized_pnl_dollars: '0.000000',
    fees_paid_dollars: '0.123456',
    ...overrides,
  };
}

/** One `series_fee_change_arr` entry. `fee_multiplier` is a JSON number, as Kalshi sends it. */
export function syntheticSeriesFeeChange(overrides: Raw = {}): Raw {
  return {
    id: 'fc-series-1',
    series_ticker: 'KXTEST',
    fee_type: 'quadratic_with_maker_fees',
    fee_multiplier: 0.5,
    scheduled_ts: '2026-02-01T00:00:00Z',
    ...overrides,
  };
}

/** One `event_fee_changes` entry. Both overrides are required and nullable. */
export function syntheticEventFeeChange(overrides: Raw = {}): Raw {
  return {
    id: 'fc-event-1',
    event_ticker: 'KXTEST-26JAN01',
    series_ticker: 'KXTEST',
    fee_type_override: 'quadratic',
    fee_multiplier_override: 0,
    scheduled_ts: '2026-02-01T00:00:00Z',
    ...overrides,
  };
}

/** One `incentive_programs` entry: rewards in integer centi-cents. */
export function syntheticIncentiveProgram(overrides: Raw = {}): Raw {
  return {
    id: 'inc-1',
    market_id: 'mkt-1',
    market_ticker: 'KXTEST-26JAN01-T50',
    incentive_type: 'liquidity',
    incentive_description: 'Synthetic liquidity programme',
    start_date: '2026-01-01T00:00:00Z',
    end_date: '2026-01-08T00:00:00Z',
    period_reward: 2_500_000,
    paid_out: false,
    discount_factor_bps: 5000,
    target_size_fp: '300.00',
    ...overrides,
  };
}

/** A live-tier candle (`*_dollars` and `*_fp` field names). */
export function syntheticLiveCandle(endTs: number, overrides: Raw = {}): Raw {
  return {
    end_period_ts: endTs,
    open_interest_fp: '500.00',
    volume_fp: '12.50',
    price: {
      open_dollars: '0.4000',
      high_dollars: '0.4500',
      low_dollars: '0.3900',
      close_dollars: '0.4400',
      mean_dollars: '0.4200',
    },
    yes_bid: { open_dollars: '0.3900', high_dollars: '0.4400', low_dollars: '0.3800', close_dollars: '0.4300' },
    yes_ask: { open_dollars: '0.4100', high_dollars: '0.4600', low_dollars: '0.4000', close_dollars: '0.4500' },
    ...overrides,
  };
}

/** A historical-tier candle (plain `open`/`close` and `volume` names, plus a null `previous`). */
export function syntheticHistoricalCandle(endTs: number, overrides: Raw = {}): Raw {
  return {
    end_period_ts: endTs,
    open_interest: '500.00',
    volume: '12.50',
    price: { open: '0.4000', high: '0.4500', low: '0.3900', close: '0.4400', mean: '0.4200', previous: null },
    yes_bid: { open: '0.3900', high: '0.4400', low: '0.3800', close: '0.4300' },
    yes_ask: { open: '0.4100', high: '0.4600', low: '0.4000', close: '0.4500' },
    ...overrides,
  };
}
