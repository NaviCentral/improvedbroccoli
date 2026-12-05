/**
 * Turns the replies of Kalshi's margin (perps) market-data reads into improvedbroccoli's own values (docs/kalshi-facts.md, "Perpetuals").
 *
 * Units, all integers and never a float:
 *   - prices and dollar amounts in $0.000001 units (scale 6): perp prices come with up to 6 decimals, so the event markets'
 *     $0.0001 unit would refuse some; `"5.9643"` is 5,964,300;
 *   - counts in 0.01-contract units (money.ts's quantity scale): `"514.00"` is 51,400;
 *   - `contract_size` and `underlying_multiplier` in 0.000001 units: `"0.000100"` is 100, `"1.000000"` is 1,000,000;
 *   - every time in Unix milliseconds, named `...Ms` (Kalshi mixes seconds, milliseconds and RFC 3339 text). The queries the
 *     client sends keep Kalshi's Unix seconds.
 * Kalshi's ratios (the leverage estimates, funding rates, the premium index, the risk thresholds and multipliers) are kept as exact
 * plain decimal text (decimal.ts), as Kalshi sent them, never computed with here.
 *
 * Required fields refuse the record; optional ones read as null when absent or unusable (an unusable one is reported). Every
 * message is fixed text naming the record and the field, never a value or Kalshi's own words, so it can be logged.
 */
import { parseDecimal, QUANTITY_SCALE } from '../money';
import { toPlainDecimal } from './decimal';
import { isoToMs, parseItems, type Warn } from './parse';
import type { CountedList, Page, Raw } from './types';

/** Perp prices and dollar amounts: $0.000001 units. */
export const PERP_PRICE_SCALE = 6;
/** `contract_size` and `underlying_multiplier`: 0.000001 units. */
export const PERP_SIZE_SCALE = 6;
/** The candle periods Kalshi serves, in minutes. */
export type PerpPeriod = 1 | 60 | 1440;
export const PERP_PERIODS: readonly PerpPeriod[] = [1, 60, 1440];

/** A price with its source time: a mark, or the underlying's index scaled to one contract (`{price, ts_ms}`). */
export interface PerpMark {
  /** $0.000001 units. */
  price: number;
  /** The source's time, Unix ms; null when absent or unusable. */
  tsMs: number | null;
}

/** One leverage estimate (1 / margin rate) at a position's notional size. */
export interface PerpLeverage {
  notionalDollars: number;
  /** Exact decimal text; null when Kalshi has none for this size. */
  leverage: string | null;
}

/** A market's current session. A market with no schedule (`PerpMarket.schedule` null) trades around the clock. */
export interface PerpSchedule {
  isOpen: boolean;
  /** Unix ms; null while closed. */
  nextCloseMs: number | null;
  /** Unix ms; null while open. */
  nextOpenMs: number | null;
}

/** A perpetual market (`GET /margin/markets`, `GET /margin/markets/{ticker}`). */
export interface PerpMarket {
  /** `market_id`, kept across ticker renames; null when absent. */
  marketId: string | null;
  ticker: string;
  title: string;
  /** Kalshi's own word: `inactive`, `active` or `finalized`. */
  status: string;
  assetClass: string | null;
  marketVersion: number | null;
  /** The underlying's units in one contract, 0.000001 units; above 0. */
  contractSize: number;
  /** The asset's units in one underlying unit, 0.000001 units; above 0. The underlying's price is the contract's price / (size × multiplier). */
  underlyingMultiplier: number;
  /** $0.000001 units; above 0. */
  tickSize: number;
  fractionalTrading: boolean;
  /** 0.01-contract units. */
  minimumQuantity: number | null;
  /** The last trade (`price`). */
  lastPrice: number | null;
  /** Null unless its size is above 0 and it is a real price: `0.0000` is no bid. */
  bid: number | null;
  /** 0.01-contract units; null when Kalshi has no market stats. */
  bidSize: number | null;
  /** Null unless its size is above 0 and it is a real price: the placeholders `922337203685477.5807` and `0.0000` are no ask. */
  ask: number | null;
  askSize: number | null;
  /** Used for settlement and funding. */
  settlementMark: PerpMark | null;
  /** Used for liquidation. */
  liquidationMark: PerpMark | null;
  /** The underlying index, scaled to one contract. */
  referencePrice: PerpMark | null;
  /** At a small retail notional; exact decimal text. */
  leverageEstimate: string | null;
  /** By notional, ascending; null when Kalshi has none. */
  leverageEstimates: PerpLeverage[] | null;
  longLeverageEstimates: PerpLeverage[] | null;
  shortLeverageEstimates: PerpLeverage[] | null;
  schedule: PerpSchedule | null;
  /** `initial_setup`, `corporate_action`; empty is no proof the market is live. */
  haltSources: string[];
  /** 0.01-contract units. */
  volume: number | null;
  volume24h: number | null;
  openInterest: number | null;
  // The market's lifetime notional (`volume_notional_value_dollars`) isn't read (decision 51's 137a): KXETHPERP's passed the largest
  // whole number in $0.000001 units, and nothing used it.
  /** $0.000001 units. */
  volume24hNotional: number | null;
  openInterestNotional: number | null;
}

export interface PerpBookLevel {
  /** $0.000001 units. */
  price: number;
  /** 0.01-contract units. */
  count: number;
}

/** A market's book, each side best first (bids high to low, asks low to high); an empty side is `[]`. */
export interface PerpBook {
  bids: PerpBookLevel[];
  asks: PerpBookLevel[];
}

/** Open, high, low and close, $0.000001 units; null where there was none. */
export interface PerpOhlc {
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
}

export interface PerpCandle {
  /** The period's start, Unix ms: `endMs` less one period. */
  startMs: number;
  /** `end_period_ts`, the period's inclusive end, Unix ms: Kalshi stamps a candle by its end. */
  endMs: number;
  periodMinutes: PerpPeriod;
  /** Trades: OHLC and `mean` (volume-weighted) null when nothing traded; `previous` the prior period's close, null with no prior trade. */
  price: PerpOhlc & { mean: number | null; previous: number | null };
  /** Bid quotes; a 0 is read as no bid (what an empty bid side gives is unverified). */
  bid: PerpOhlc;
  /** Ask quotes; null when the book had no asks (a placeholder or 0 too). */
  ask: PerpOhlc;
  /** 0.01-contract units; 0 when nothing traded. */
  volume: number;
  /** $0.000001 units. */
  volumeNotional: number | null;
  /** At the period's end, 0.01-contract units. */
  openInterest: number | null;
  openInterestNotional: number | null;
}

export interface PerpTrade {
  tradeId: string;
  ticker: string;
  /** 0.01-contract units. */
  count: number;
  /** $0.000001 units. */
  price: number;
  /** Unix ms (Kalshi sends microseconds; two trades can share one time). */
  createdMs: number;
  takerSide: 'bid' | 'ask';
  isBlockTrade: boolean;
}

/** The in-progress period's funding estimate (`GET /margin/funding_rates/estimate`). */
export interface PerpFundingEstimate {
  ticker: string | null;
  computedMs: number | null;
  /** The estimated rate, exact decimal text, final only at `nextFundingMs`. Which side pays when it is positive is unverified. */
  rate: string | null;
  /** $0.000001 units: the settlement mark when it was computed. */
  markPrice: number | null;
  nextFundingMs: number;
  /** The last bar's premium, a signed fraction as exact decimal text; null when unavailable. */
  premiumIndex: string | null;
  premiumIndexMs: number | null;
}

/** One past funding (`GET /margin/funding_rates/historical`). */
export interface PerpFundingPeriod {
  ticker: string;
  fundingMs: number;
  /** Exact decimal text. */
  rate: string;
  /** $0.000001 units. */
  markPrice: number;
}

/** `GET /margin/risk_parameters`. The ratios are exact decimal text. */
export interface PerpRiskParameters {
  liquidationMarginRatio: string;
  queueEntryMarginRatio: string;
  /** Ticker to initial-margin multiplier (initial margin is the maintenance margin times it). */
  initialMarginMultipliers: Map<string, string>;
  /** Entries of `initial_margin_multiplier` that couldn't be read and were left out. */
  skipped: number;
}

const ignore: Warn = () => undefined;
/** What `ask` carries when the book has no ask; `0.0000` is the other placeholder. */
const NO_ASK = /^922337203685477\.58070*$/;

function isObject(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function objectOf(v: unknown, what: string): Raw {
  if (!isObject(v)) throw new TypeError(`${what}: not an object`);
  return v;
}

function reqText(raw: Raw, key: string, what: string): string {
  const v = raw[key];
  if (typeof v !== 'string' || v === '') throw new TypeError(`${what}: missing "${key}"`);
  return v;
}

function optText(raw: Raw, key: string): string | null {
  const v = raw[key];
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Decimal text (or a JSON number, through its text) at `scale`; throws a fixed message when unusable. */
function units(v: unknown, scale: number, what: string): number {
  const text = typeof v === 'number' ? String(v) : v;
  if (typeof text !== 'string' || text === '') throw new TypeError(`${what}: missing`);
  try {
    return parseDecimal(text, scale);
  } catch {
    throw new TypeError(`${what}: not a usable number`);
  }
}

function reqUnits(raw: Raw, key: string, scale: number, what: string, positive = false): number {
  const n = units(raw[key], scale, `${what} "${key}"`);
  if (n < 0 || (positive && n === 0)) throw new TypeError(`${what}: "${key}" is out of range`);
  return n;
}

/** Null when absent, null or empty; null and reported when unusable. */
function optUnits(raw: Raw, key: string, scale: number, warn: Warn, what: string): number | null {
  const v = raw[key];
  if (v === undefined || v === null || v === '') return null;
  try {
    return units(v, scale, what);
  } catch {
    warn(`${what}: "${key}" is not a usable number`);
    return null;
  }
}

const optPrice = (raw: Raw, key: string, warn: Warn, what: string) => optUnits(raw, key, PERP_PRICE_SCALE, warn, what);
const optCount = (raw: Raw, key: string, warn: Warn, what: string) => optUnits(raw, key, QUANTITY_SCALE, warn, what);

/** A ratio (a JSON number or decimal text) as exact plain decimal text; null when absent, null and reported when unusable. */
function optRatio(v: unknown, warn: Warn, what: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  const text = toPlainDecimal(v);
  if (text === null) warn(`${what}: not a usable number`);
  return text;
}

function reqRatio(v: unknown, what: string): string {
  const text = v === null || v === undefined ? null : toPlainDecimal(v);
  if (text === null) throw new TypeError(`${what}: missing or not a usable number`);
  return text;
}

/** Unix seconds (a whole number) to ms; null when absent or null; throws when present and unusable. */
function secondsToMs(v: unknown, what: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || !Number.isSafeInteger(v * 1000)) throw new TypeError(`${what}: not whole seconds`);
  return v * 1000;
}

function optIso(raw: Raw, key: string, warn: Warn, what: string): number | null {
  const v = raw[key];
  if (v === undefined || v === null || v === '') return null;
  const ms = isoToMs(v);
  if (ms === null) warn(`${what}: "${key}" is not a usable time`);
  return ms;
}

function reqIso(raw: Raw, key: string, what: string): number {
  const ms = isoToMs(raw[key]);
  if (ms === null) throw new TypeError(`${what}: missing "${key}"`);
  return ms;
}

/** A best bid or ask: the price only when its size is above 0 and the price is real (above 0, not the no-ask placeholder). */
function quote(raw: Raw, priceKey: string, sizeKey: string, warn: Warn, what: string): { price: number | null; size: number | null } {
  const size = optCount(raw, sizeKey, warn, what);
  const v = raw[priceKey];
  if (size === null || size <= 0 || (typeof v === 'string' && NO_ASK.test(v))) return { price: null, size };
  const price = optPrice(raw, priceKey, warn, what);
  return { price: price !== null && price > 0 ? price : null, size };
}

function markOf(raw: Raw, key: string, warn: Warn, what: string): PerpMark | null {
  const v = raw[key];
  if (v === undefined || v === null) return null;
  if (!isObject(v)) {
    warn(`${what}: "${key}" is not an object`);
    return null;
  }
  const price = optPrice(v, 'price', warn, `${what} "${key}"`);
  if (price === null) return null;
  const ts = v.ts_ms;
  return { price, tsMs: typeof ts === 'number' && Number.isSafeInteger(ts) && ts >= 0 ? ts : null };
}

function leverageOf(raw: Raw, key: string, warn: Warn, what: string): PerpLeverage[] | null {
  const v = raw[key];
  if (v === undefined || v === null) return null;
  if (!isObject(v)) {
    warn(`${what}: "${key}" is not an object`);
    return null;
  }
  const out: PerpLeverage[] = [];
  for (const [notional, lev] of Object.entries(v)) {
    if (!/^\d{1,15}$/.test(notional)) {
      warn(`${what}: "${key}" has a size that isn't whole dollars`);
      continue;
    }
    out.push({ notionalDollars: Number(notional), leverage: optRatio(lev, warn, `${what} "${key}"`) });
  }
  return out.sort((a, b) => a.notionalDollars - b.notionalDollars);
}

/** Required (null for a market that trades around the clock); absent or unreadable refuses the market, never reads as always open. */
function scheduleOf(raw: Raw, what: string): PerpSchedule | null {
  const v = raw.schedule;
  if (v === undefined) throw new TypeError(`${what}: missing "schedule"`);
  if (v === null) return null;
  if (!isObject(v) || typeof v.is_open !== 'boolean') throw new TypeError(`${what}: "schedule" cannot be read`);
  return { isOpen: v.is_open, nextCloseMs: secondsToMs(v.next_close_ts, `${what} schedule`), nextOpenMs: secondsToMs(v.next_open_ts, `${what} schedule`) };
}

export function parseMarginMarket(raw: unknown, warn: Warn = ignore): PerpMarket {
  const what = 'margin market';
  const m = objectOf(raw, what);
  const bid = quote(m, 'bid', 'bid_size_fp', warn, what);
  const ask = quote(m, 'ask', 'ask_size_fp', warn, what);
  const version = m.market_version;
  return {
    marketId: optText(m, 'market_id'),
    ticker: reqText(m, 'ticker', what),
    title: optText(m, 'title') ?? '',
    status: reqText(m, 'status', what),
    assetClass: optText(m, 'asset_class'),
    marketVersion: typeof version === 'number' && Number.isSafeInteger(version) ? version : null,
    contractSize: reqUnits(m, 'contract_size', PERP_SIZE_SCALE, what, true),
    underlyingMultiplier: reqUnits(m, 'underlying_multiplier', PERP_SIZE_SCALE, what, true),
    tickSize: reqUnits(m, 'tick_size', PERP_PRICE_SCALE, what, true),
    fractionalTrading: m.fractional_trading_enabled === true,
    minimumQuantity: optCount(m, 'minimum_quantity', warn, what),
    lastPrice: optPrice(m, 'price', warn, what),
    bid: bid.price,
    bidSize: bid.size,
    ask: ask.price,
    askSize: ask.size,
    settlementMark: markOf(m, 'settlement_mark_price', warn, what),
    liquidationMark: markOf(m, 'liquidation_mark_price', warn, what),
    referencePrice: markOf(m, 'reference_price', warn, what),
    leverageEstimate: optRatio(m.leverage_estimate, warn, `${what} "leverage_estimate"`),
    leverageEstimates: leverageOf(m, 'leverage_estimates', warn, what),
    longLeverageEstimates: leverageOf(m, 'long_leverage_estimates', warn, what),
    shortLeverageEstimates: leverageOf(m, 'short_leverage_estimates', warn, what),
    schedule: scheduleOf(m, what),
    haltSources: Array.isArray(m.halt_sources) ? m.halt_sources.filter((s): s is string => typeof s === 'string') : [],
    volume: optCount(m, 'volume', warn, what),
    volume24h: optCount(m, 'volume_24h', warn, what),
    openInterest: optCount(m, 'open_interest', warn, what),
    volume24hNotional: optPrice(m, 'volume_24h_notional_value_dollars', warn, what),
    openInterestNotional: optPrice(m, 'open_interest_notional_value_dollars', warn, what),
  };
}

/** A list with its skipped count (types.ts, `CountedList`). */
function counted<T>(items: T[], skipped: number): CountedList<T> {
  return Object.assign(items, { skipped });
}

/** A reply's list under `key`: refused when it isn't a list; an item that can't be read is left out and counted. */
function listOf<T>(body: unknown, key: string, what: string, parse: (item: unknown, warn: Warn) => T, warn: Warn): CountedList<T> {
  const list = objectOf(body, what)[key];
  if (!Array.isArray(list)) throw new TypeError(`${what}: missing "${key}"`);
  let skipped = 0;
  return counted(parseItems(list, key, parse, warn, () => (skipped += 1)), skipped);
}

/** `{markets: [...]}`. */
export function parseMarginMarketsReply(body: unknown, warn: Warn = ignore): CountedList<PerpMarket> {
  return listOf(body, 'markets', 'margin markets', parseMarginMarket, warn);
}

/** `{market: {...}}`. */
export function parseMarginMarketReply(body: unknown, warn: Warn = ignore): PerpMarket {
  return parseMarginMarket(objectOf(body, 'margin market').market, warn);
}

/** One side: `[price, count]` text pairs, in any order; refused whole when a level can't be read. Null or absent is an empty side. */
function sideOf(v: unknown, what: string): PerpBookLevel[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new TypeError(`${what}: a side is not a list`);
  return v.map((level: unknown) => {
    if (!Array.isArray(level) || level.length !== 2 || typeof level[0] !== 'string' || typeof level[1] !== 'string') {
      throw new TypeError(`${what}: a level cannot be read`);
    }
    const price = units(level[0], PERP_PRICE_SCALE, `${what} level`);
    const count = units(level[1], QUANTITY_SCALE, `${what} level`);
    if (price <= 0 || count < 0) throw new TypeError(`${what}: a level is out of range`);
    return { price, count };
  });
}

/** `{orderbook: {bids, asks}}`, sorted here best first: production serves both sides best last, against the spec. */
export function parseMarginBookReply(body: unknown): PerpBook {
  const what = 'margin orderbook';
  const book = objectOf(objectOf(body, what).orderbook, what);
  return {
    bids: sideOf(book.bids, what).sort((a, b) => b.price - a.price),
    asks: sideOf(book.asks, what).sort((a, b) => a.price - b.price),
  };
}

/** A quoted or traded price in a candle: null when absent, null, 0 or the no-ask placeholder; throws when present and unusable. */
function candlePrice(v: unknown, what: string): number | null {
  if (v === undefined || v === null || v === '' || (typeof v === 'string' && NO_ASK.test(v))) return null;
  const n = units(v, PERP_PRICE_SCALE, what);
  return n > 0 ? n : null;
}

function ohlcOf(v: unknown, what: string): PerpOhlc {
  const o = isObject(v) ? v : {};
  return { open: candlePrice(o.open, what), high: candlePrice(o.high, what), low: candlePrice(o.low, what), close: candlePrice(o.close, what) };
}

/**
 * One candle; a price or volume that is present and unusable throws, so the bar is skipped instead of drawn with a made-up value. The
 * notionals and the open interest, which no bar reads, are null when unusable (reported), as a market's optional fields are.
 */
export function parseMarginCandle(raw: unknown, periodMinutes: PerpPeriod, warn: Warn = ignore): PerpCandle {
  const what = 'margin candle';
  const c = objectOf(raw, what);
  const endMs = secondsToMs(c.end_period_ts, `${what} "end_period_ts"`);
  if (endMs === null) throw new TypeError(`${what}: missing "end_period_ts"`);
  const price = isObject(c.price) ? c.price : {};
  return {
    startMs: endMs - periodMinutes * 60_000,
    endMs,
    periodMinutes,
    price: { ...ohlcOf(price, what), mean: candlePrice(price.mean, what), previous: candlePrice(price.previous, what) },
    bid: ohlcOf(c.bid, what),
    ask: ohlcOf(c.ask, what),
    volume: c.volume === undefined || c.volume === null ? 0 : units(c.volume, QUANTITY_SCALE, what),
    volumeNotional: optPrice(c, 'volume_notional_value_dollars', warn, what),
    openInterest: optCount(c, 'open_interest', warn, what),
    openInterestNotional: optPrice(c, 'open_interest_notional_value_dollars', warn, what),
  };
}

/** `{ticker, candlesticks: [...]}`; a candle that can't be read is left out and counted in `skipped`. */
export function parseMarginCandlesReply(body: unknown, periodMinutes: PerpPeriod, warn: Warn = ignore): CountedList<PerpCandle> {
  return listOf(body, 'candlesticks', 'margin candles', (c, w) => parseMarginCandle(c, periodMinutes, w), warn);
}

export function parseMarginTrade(raw: unknown): PerpTrade {
  const what = 'margin trade';
  const t = objectOf(raw, what);
  const side = t.taker_side;
  if (side !== 'bid' && side !== 'ask') throw new TypeError(`${what}: missing "taker_side"`);
  return {
    tradeId: reqText(t, 'trade_id', what),
    ticker: reqText(t, 'ticker', what),
    count: reqUnits(t, 'count', QUANTITY_SCALE, what, true),
    price: reqUnits(t, 'price', PERP_PRICE_SCALE, what, true),
    createdMs: reqIso(t, 'created_time', what),
    takerSide: side,
    isBlockTrade: t.is_block_trade === true,
  };
}

/** `{trades, cursor}`: a trade that can't be read is left out and counted; an empty or absent cursor is the last page. */
export function parseMarginTradesReply(body: unknown, warn: Warn = ignore): Page<PerpTrade> {
  const items = listOf(body, 'trades', 'margin trades', parseMarginTrade, warn);
  const cursor = (body as Raw).cursor;
  if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') throw new TypeError('margin trades: "cursor" is not text');
  return { items: [...items], cursor: cursor ? cursor : null, skipped: items.skipped };
}

export function parseMarginFundingEstimate(body: unknown, warn: Warn = ignore): PerpFundingEstimate {
  const what = 'margin funding estimate';
  const e = objectOf(body, what);
  return {
    ticker: optText(e, 'market_ticker'),
    computedMs: optIso(e, 'computed_time', warn, what),
    rate: optRatio(e.funding_rate, warn, `${what} "funding_rate"`),
    markPrice: optPrice(e, 'mark_price', warn, what),
    nextFundingMs: reqIso(e, 'next_funding_time', what),
    premiumIndex: optRatio(e.premium_index, warn, `${what} "premium_index"`),
    premiumIndexMs: optIso(e, 'premium_index_ts', warn, what),
  };
}

export function parseMarginFundingPeriod(raw: unknown): PerpFundingPeriod {
  const what = 'margin funding period';
  const f = objectOf(raw, what);
  return {
    ticker: reqText(f, 'market_ticker', what),
    fundingMs: reqIso(f, 'funding_time', what),
    rate: reqRatio(f.funding_rate, `${what} "funding_rate"`),
    markPrice: reqUnits(f, 'mark_price', PERP_PRICE_SCALE, what),
  };
}

/** One second's premium index (Kalshi's informational series, `/margin/funding_rates/premium_index`): when (Unix ms) and its value, exact decimal text. */
export interface PerpPremiumPoint {
  timeMs: number;
  value: string;
}

export function parseMarginPremiumPoint(raw: unknown): PerpPremiumPoint {
  const what = 'margin premium index point';
  const p = objectOf(raw, what);
  return { timeMs: reqIso(p, 'second_ts', what), value: reqRatio(p.premium_index, `${what} "premium_index"`) };
}

/** `{points: [...]}`, one a second (Kalshi read 2026-12-04: `second_ts` an ISO time); a point that can't be read is left out and counted. */
export function parseMarginPremiumReply(body: unknown, warn: Warn = ignore): CountedList<PerpPremiumPoint> {
  return listOf(body, 'points', 'margin premium index', parseMarginPremiumPoint, warn);
}

/** `{funding_rates: [...]}`, newest first as Kalshi sends it; a period that can't be read is left out and counted. */
export function parseMarginFundingHistoryReply(body: unknown, warn: Warn = ignore): CountedList<PerpFundingPeriod> {
  return listOf(body, 'funding_rates', 'margin funding history', parseMarginFundingPeriod, warn);
}

export function parseMarginRiskParameters(body: unknown, warn: Warn = ignore): PerpRiskParameters {
  const what = 'margin risk parameters';
  const r = objectOf(body, what);
  const map = objectOf(r.initial_margin_multiplier, `${what} "initial_margin_multiplier"`);
  const multipliers = new Map<string, string>();
  let skipped = 0;
  for (const [ticker, v] of Object.entries(map)) {
    const text = v === null ? null : toPlainDecimal(v);
    if (ticker === '' || text === null) {
      skipped += 1;
      warn(`${what}: an initial margin multiplier cannot be read`);
    } else multipliers.set(ticker, text);
  }
  return {
    liquidationMarginRatio: reqRatio(r.liquidation_margin_ratio_threshold, `${what} "liquidation_margin_ratio_threshold"`),
    queueEntryMarginRatio: reqRatio(r.queue_entry_margin_ratio_threshold, `${what} "queue_entry_margin_ratio_threshold"`),
    initialMarginMultipliers: multipliers,
    skipped,
  };
}
