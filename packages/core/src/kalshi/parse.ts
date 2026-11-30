/**
 * Turns Kalshi's JSON into improvedbroccoli's integer types (types.ts).
 *
 * Parsing is strict about the fields improvedbroccoli can't work without (tickers, bar
 * times) and tolerant about the rest, so a new optional field from Kalshi can't
 * break the catalog. Prices and quantities never touch a float (money.ts).
 */
import { parseMoney, parsePrice, parseQuantity } from '../money';
import { toPlainDecimal } from './decimal';
import { safeText } from './sanitize';
import type {
  Balance,
  Candle,
  EventCandleBar,
  EventCandles,
  EventFeeChange,
  EventMarket,
  EventPosition,
  EventWithMarkets,
  HistoricalCutoff,
  IncentiveProgram,
  IsProvisional,
  KalshiEvent,
  Market,
  MarketPosition,
  Ohlc,
  Page,
  Positions,
  PriceRange,
  Raw,
  Series,
  SeriesFeeChange,
} from './types';

/**
 * Reports something odd without failing the whole page. Messages name the
 * record and field only, never values: logs hold events, not data.
 */
export type Warn = (message: string) => void;
const ignore: Warn = () => undefined;

function isObject(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(raw: Raw, key: string): string {
  const v = raw[key];
  return typeof v === 'string' ? v : '';
}

function reqStr(raw: Raw, key: string, what: string): string {
  const v = raw[key];
  if (typeof v !== 'string' || v === '') throw new TypeError(`${what}: missing "${key}"`);
  return v;
}

function optStr(raw: Raw, key: string): string | null {
  const v = raw[key];
  return typeof v === 'string' && v !== '' ? v : null;
}

function isWholeNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function int(raw: Raw, key: string): number {
  const v = raw[key];
  return isWholeNumber(v) ? v : 0;
}

/**
 * "Unreadable" is never "absent". A payout or fee field that is PRESENT but not of the expected type is
 * kept as its JSON text, capped, so the $1 test's allow-list and the pricing refuse it. Nothing here ever nulls it.
 */
const PAYOUT_TEXT_CAP = 2000;
const FEE_TEXT_CAP = 200;
/** A settled `result` kept as text can reach the chart's status line, so it is cut short; `expiration_value` keeps the payout cap. */
const RESULT_TEXT_CAP = 200;

function keptText(v: unknown, cap: number): string {
  let text: string;
  try {
    text = JSON.stringify(v) ?? String(v);
  } catch {
    text = '[unreadable]';
  }
  return text.length > cap ? text.slice(0, cap) : text;
}

/**
 * Text where only a string is expected, for a payout or fee field: null when absent, null or empty; the string when it is
 * one; any other present value as its JSON text (reported), so it is never read as absent.
 */
function textOrKept(raw: Raw, key: string, warn: Warn, what: string, cap: number): string | null {
  const v = raw[key];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string') return v;
  warn(`${what}: "${key}" has an unexpected type; kept as text`);
  return keptText(v, cap);
}

/**
 * A settled value (`result`, `expiration_value`): null when absent, null or empty; the string when it is one; any other present
 * value as its JSON text, capped at `cap` (reported), so the past-results check sees a value it can't read instead of a market with none.
 * A number's JSON text would read as a plain decimal, so it is kept in quotes, as a string's is for a
 * strike (`decimalOrKept`): the kept text never parses, and the check counts it off the grid.
 */
function settledTextOf(raw: Raw, key: string, warn: Warn, what: string, cap: number): string | null {
  const v = raw[key];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string') return v;
  warn(`${what}: "${key}" is not text; kept as text`);
  const text = keptText(v, cap);
  return toPlainDecimal(text) === null ? text : JSON.stringify(text);
}

/** A whole number that may be absent: null when absent, and when present but not a safe integer (reported). */
function optInt(raw: Raw, key: string, warn: Warn, what: string): number | null {
  const v = raw[key];
  if (v === undefined || v === null) return null;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  warn(`${what}: "${key}" is not a usable number`);
  return null;
}

/** Centi-cents ($0.0001) to money's $0.000001 units. */
const CENTI_CENTS_TO_MONEY = 100;

/** A reward in integer centi-cents, as money ($0.000001 units); null when absent, and when unusable or too large (reported). */
function rewardOf(raw: Raw, key: string, warn: Warn, what: string): number | null {
  const centiCents = optInt(raw, key, warn, what);
  if (centiCents === null) return null;
  const money = centiCents * CENTI_CENTS_TO_MONEY;
  if (Number.isSafeInteger(money)) return money;
  warn(`${what}: "${key}" is not a usable number`);
  return null;
}

/** ISO-8601 with a date, a time and an explicit zone (`Z` or an offset). Anything looser is refused. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * An ISO-8601 timestamp to Unix seconds; null when absent or unusable. A stamp with no zone would be read as the
 * computer's local time, and a bare number like "1" as a year, so both are refused rather than guessed at.
 */
export function isoToSeconds(v: unknown): number | null {
  if (typeof v !== 'string' || !ISO_WITH_ZONE.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/** Like `isoToSeconds`, in Unix milliseconds: the same strict form (a date, a time and an explicit zone), else null. */
export function isoToMs(v: unknown): number | null {
  if (typeof v !== 'string' || !ISO_WITH_ZONE.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isSafeInteger(ms) ? ms : null;
}

/** Like `isoToSeconds`, but reports (through `warn`) a value that is present and unusable. */
function timeOf(raw: Raw, key: string, warn: Warn, what: string): number | null {
  const v = raw[key];
  const t = isoToSeconds(v);
  if (t === null && v !== undefined && v !== null && v !== '') warn(`${what}: "${key}" is not a usable timestamp`);
  return t;
}

/**
 * A decimal field as an integer, or null if it is absent or unusable (reported
 * through `warn`). Kalshi sends decimals as strings; a bare JSON number is read
 * through its text form, never through float arithmetic.
 */
function decimalOf(
  raw: Raw,
  key: string,
  parse: (text: string) => number,
  warn: Warn,
  what: string,
): number | null {
  const v = raw[key];
  if (v === undefined || v === null || v === '') return null;
  const text = typeof v === 'number' ? String(v) : v;
  if (typeof text !== 'string') {
    warn(`${what}: "${key}" has an unexpected type`);
    return null;
  }
  try {
    return parse(text);
  } catch {
    warn(`${what}: "${key}" is not a usable number`);
    return null;
  }
}

const priceOf = (raw: Raw, key: string, warn: Warn, what: string) => decimalOf(raw, key, parsePrice, warn, what);
const qtyOf = (raw: Raw, key: string, warn: Warn, what: string) => decimalOf(raw, key, parseQuantity, warn, what);
const moneyOf = (raw: Raw, key: string, warn: Warn, what: string) => decimalOf(raw, key, parseMoney, warn, what);

/**
 * A decimal that isn't a price (a strike, a fee multiplier): plain decimal text when it can be read (decimal.ts), so no
 * exponent form is stored; null when absent, null or empty; and, when it is present but unreadable, kept as its JSON text
 * (reported), so the pricing refuses it instead of reading it as absent. Kept text never parses as a plain decimal: a string
 * keeps its quotes, and any other value that `toPlainDecimal` refuses isn't a plain decimal in JSON either.
 */
function decimalOrKept(raw: Raw, key: string, warn: Warn, what: string, cap: number): string | null {
  const v = raw[key];
  if (v === undefined || v === null || v === '') return null;
  const text = toPlainDecimal(v);
  if (text !== null) return text;
  warn(`${what}: "${key}" is not a usable number; kept as text`);
  return keptText(v, cap);
}

/** A fee multiplier, which the pricing refuses when it is kept as text instead of reading it as no fee. */
const feeMultiplierOf = (raw: Raw, key: string, warn: Warn, what: string) => decimalOrKept(raw, key, warn, what, FEE_TEXT_CAP);

/** A strike. One kept as text gives its market no numeric bounds, where a null one would read as a missing bound. */
const strikeOf = (raw: Raw, key: string, warn: Warn, what: string) => decimalOrKept(raw, key, warn, what, PAYOUT_TEXT_CAP);

/**
 * A decimal field of a candle: null when absent, but a value that is PRESENT and unusable (hidden precision, a
 * wrong type) throws, so the whole bar is skipped instead of being stored with a made-up zero or null.
 */
function strictDecimal(v: unknown, parse: (text: string) => number, what: string): number | null {
  if (v === undefined || v === null || v === '') return null;
  const text = typeof v === 'number' ? String(v) : v;
  if (typeof text !== 'string') throw new TypeError(`${what}: unexpected type`);
  try {
    return parse(text);
  } catch {
    throw new TypeError(`${what}: unusable number`);
  }
}

/** A list or object kept as JSON text; `[]` when absent. */
function jsonText(v: unknown): string {
  return v === undefined || v === null ? '[]' : JSON.stringify(v);
}

/**
 * `custom_strike`, an object whose shape depends on the series ("the expiration value for each target"), as JSON text.
 * Absent, null, '' and `{}` are none; any other type is kept as its JSON text (reported), never read as none.
 */
function customStrikeOf(raw: Raw, warn: Warn, what: string): string | null {
  const v = raw.custom_strike;
  if (v === undefined || v === null || v === '') return null;
  if (isObject(v)) return Object.keys(v).length === 0 ? null : JSON.stringify(v);
  warn(`${what}: "custom_strike" has an unexpected type; kept as text`);
  return keptText(v, PAYOUT_TEXT_CAP);
}

/**
 * `functional_strike`, documented as text mapping expiration values to settlement values. Absent, null, '' and `{}` are none,
 * as for `custom_strike`. Any other object is kept as its JSON text, and so is any other type (reported).
 */
function functionalStrikeOf(raw: Raw, warn: Warn, what: string): string | null {
  const v = raw.functional_strike;
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string') return v;
  if (isObject(v) && Object.keys(v).length === 0) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  warn(`${what}: "functional_strike" has an unexpected type; kept as text`);
  return keptText(v, PAYOUT_TEXT_CAP);
}

/**
 * The tick bands. A band that can't be read (not an object, a start, end or step that isn't a usable price, or a step of 0 or
 * less) makes the whole list unknown: `[]` (reported), as the live path makes a whole `price_ranges` none (null). The ticks
 * module reads `[]` as unknown, so no price is then judged valid; a list with a band left out would judge it by the rest.
 */
function priceRanges(v: unknown, warn: Warn, what: string): PriceRange[] {
  if (!Array.isArray(v)) return [];
  const out: PriceRange[] = [];
  for (const r of v) {
    const start = isObject(r) ? priceOf(r, 'start', warn, what) : null;
    const end = isObject(r) ? priceOf(r, 'end', warn, what) : null;
    const step = isObject(r) ? priceOf(r, 'step', warn, what) : null;
    if (start === null || end === null || step === null || step <= 0) {
      warn(`${what}: a tick band can't be read; the tick bands are unknown`);
      return [];
    }
    out.push({ start, end, step });
  }
  return out;
}

export function parseMarket(raw: unknown, warn: Warn = ignore): Market {
  if (!isObject(raw)) throw new TypeError('market: not an object');
  const ticker = reqStr(raw, 'ticker', 'market');
  const mve = optStr(raw, 'mve_collection_ticker');
  // A shard number Kalshi gives is a non-negative safe integer; anything else reads as not given, and as shard 0.
  const exchangeIndexGiven = Number.isSafeInteger(raw.exchange_index) && (raw.exchange_index as number) >= 0;
  const exchangeIndex = exchangeIndexGiven ? (raw.exchange_index as number) : 0;
  const what = `market ${safeText(ticker, 60)}`;
  // A combo is recognised by its collection ticker, by shard 1, or by the KXMVE prefix. Kalshi was asked to leave
  // combos out already, so a market caught only by the shard or the prefix is reported: it may be a heuristic mistake.
  const isCombo = mve !== null || exchangeIndex === 1 || ticker.startsWith('KXMVE');
  if (isCombo && mve === null) warn(`${what}: treated as a combo by its shard or ticker prefix alone`);
  return {
    ticker,
    eventTicker: reqStr(raw, 'event_ticker', what),
    exchangeIndex,
    exchangeIndexGiven,
    marketType: str(raw, 'market_type'),
    status: str(raw, 'status'),
    title: str(raw, 'title'),
    yesSubTitle: str(raw, 'yes_sub_title'),
    noSubTitle: str(raw, 'no_sub_title'),
    rulesPrimary: str(raw, 'rules_primary'),
    rulesSecondary: str(raw, 'rules_secondary'),
    createdTs: timeOf(raw, 'created_time', warn, what),
    openTs: timeOf(raw, 'open_time', warn, what),
    closeTs: timeOf(raw, 'close_time', warn, what),
    expirationTs: timeOf(raw, 'expiration_time', warn, what),
    expectedExpirationTs: timeOf(raw, 'expected_expiration_time', warn, what),
    settlementTs: timeOf(raw, 'settlement_ts', warn, what),
    updatedTs: timeOf(raw, 'updated_time', warn, what),
    strikeType: textOrKept(raw, 'strike_type', warn, what, PAYOUT_TEXT_CAP),
    // Strikes are JSON doubles (verified, docs.kalshi.com, 2026-11-11), stored as plain decimal text; an unusable one is kept as text.
    floorStrike: strikeOf(raw, 'floor_strike', warn, what),
    capStrike: strikeOf(raw, 'cap_strike', warn, what),
    customStrike: customStrikeOf(raw, warn, what),
    functionalStrike: functionalStrikeOf(raw, warn, what),
    settlementBoundsType: textOrKept(raw, 'settlement_bounds_type', warn, what, PAYOUT_TEXT_CAP),
    expirationValue: settledTextOf(raw, 'expiration_value', warn, what, PAYOUT_TEXT_CAP),
    feeWaiverExpirationTs: timeOf(raw, 'fee_waiver_expiration_time', warn, what),
    priceLevelStructure: optStr(raw, 'price_level_structure'),
    priceRanges: priceRanges(raw.price_ranges, warn, what),
    result: settledTextOf(raw, 'result', warn, what, RESULT_TEXT_CAP),
    settlementValue: priceOf(raw, 'settlement_value_dollars', warn, what),
    notionalValue: priceOf(raw, 'notional_value_dollars', warn, what),
    yesBid: priceOf(raw, 'yes_bid_dollars', warn, what),
    yesAsk: priceOf(raw, 'yes_ask_dollars', warn, what),
    noBid: priceOf(raw, 'no_bid_dollars', warn, what),
    noAsk: priceOf(raw, 'no_ask_dollars', warn, what),
    lastPrice: priceOf(raw, 'last_price_dollars', warn, what),
    volume: qtyOf(raw, 'volume_fp', warn, what),
    volume24h: qtyOf(raw, 'volume_24h_fp', warn, what),
    openInterest: qtyOf(raw, 'open_interest_fp', warn, what),
    yesBidSize: qtyOf(raw, 'yes_bid_size_fp', warn, what),
    yesAskSize: qtyOf(raw, 'yes_ask_size_fp', warn, what),
    mveCollectionTicker: mve,
    isCombo,
  };
}

export function parseEvent(raw: unknown, warn: Warn = ignore): KalshiEvent {
  if (!isObject(raw)) throw new TypeError('event: not an object');
  const eventTicker = reqStr(raw, 'event_ticker', 'event');
  const what = `event ${safeText(eventTicker, 60)}`;
  return {
    eventTicker,
    seriesTicker: reqStr(raw, 'series_ticker', what),
    title: str(raw, 'title'),
    subTitle: str(raw, 'sub_title'),
    category: str(raw, 'category'),
    exchangeIndex: int(raw, 'exchange_index'),
    mutuallyExclusive: raw.mutually_exclusive === true,
    collateralReturnType: str(raw, 'collateral_return_type'),
    strikePeriod: str(raw, 'strike_period'),
    settlementSources: jsonText(raw.settlement_sources),
    lastUpdatedTs: isoToSeconds(raw.last_updated_ts),
    // Both nullable and left out when unset (verified, docs.kalshi.com, 2026-11-11). A value that is present is kept,
    // even when unreadable (as JSON text, reported): only absent or null means no override. types.ts says how it is used.
    feeTypeOverride: textOrKept(raw, 'fee_type_override', warn, what, FEE_TEXT_CAP),
    feeMultiplierOverride: feeMultiplierOf(raw, 'fee_multiplier_override', warn, what),
  };
}

export function parseSeries(raw: unknown, warn: Warn = ignore): Series {
  if (!isObject(raw)) throw new TypeError('series: not an object');
  const ticker = reqStr(raw, 'ticker', 'series');
  const what = `series ${safeText(ticker, 60)}`;
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [];
  return {
    ticker,
    title: str(raw, 'title'),
    category: str(raw, 'category'),
    tags,
    frequency: str(raw, 'frequency'),
    feeType: str(raw, 'fee_type'),
    // A JSON double (verified, docs.kalshi.com, 2026-11-11); '' when absent, and as JSON text when present but unreadable.
    feeMultiplier: feeMultiplierOf(raw, 'fee_multiplier', warn, what) ?? '',
    exchangeIndex: int(raw, 'exchange_index'),
    settlementSources: jsonText(raw.settlement_sources),
    lastUpdatedTs: isoToSeconds(raw.last_updated_ts),
  };
}

/**
 * `is_provisional`, which Kalshi omits when false (verified, docs.kalshi.com, OpenAPI, 2026-11-11): absent or null is
 * `false`, a boolean is itself, and any other value is `'unreadable'` (reported), never read as absent.
 */
function provisionalOf(raw: Raw, warn: Warn, what: string): IsProvisional {
  const v = raw.is_provisional;
  if (v === undefined || v === null) return false;
  if (typeof v === 'boolean') return v;
  warn(`${what}: "is_provisional" has an unexpected type`);
  return 'unreadable';
}

/** A market of the fresh event read: the market, plus its `is_provisional`, which only the event read carries (types.ts). */
function parseEventMarket(raw: unknown, warn: Warn): EventMarket {
  const market = parseMarket(raw, warn);
  return { ...market, isProvisional: provisionalOf(raw as Raw, warn, `market ${safeText(market.ticker, 60)}`) };
}

/**
 * An event read with `with_nested_markets=true`. The markets come from `event.markets`, falling back to the deprecated
 * top-level `markets` (verified, docs.kalshi.com, 2026-11-11); neither lists markets settled before the historical
 * cutoff. A reply with neither list fails the read (a missing list must not look like an event with no markets). A
 * market that can't be read is skipped and reported, and counted in `skipped`. Each market carries its `isProvisional`.
 * Combos are kept here, for the caller to drop.
 */
export function parseEventWithMarkets(raw: unknown, warn: Warn = ignore): EventWithMarkets {
  if (!isObject(raw)) throw new TypeError('event: not an object');
  const event = parseEvent(raw.event, warn);
  const nested = isObject(raw.event) ? raw.event.markets : undefined;
  const list =
    Array.isArray(nested) && nested.length > 0 ? nested : Array.isArray(raw.markets) ? raw.markets : Array.isArray(nested) ? nested : null;
  if (list === null) throw new TypeError('event: missing "markets" list');
  let skipped = 0;
  const markets = parseItems(list, 'markets', parseEventMarket, warn, () => (skipped += 1));
  return { event, markets, skipped };
}

/**
 * A list of events read with `with_nested_markets=true` (`GET /events`), in Kalshi's order, each parsed as
 * `parseEventWithMarkets` parses a single event. The list's own cursor and the top-level `markets` are not read. An
 * event that can't be read (or that carries no markets list, which must not look like an event with no markets) is
 * skipped and reported, and adds 1 to `skipped`, because how many markets it held isn't known; so does each of its
 * markets that can't be read. Combos are kept here, for the caller to drop.
 */
export function parseEventsWithMarkets(raw: unknown, warn: Warn = ignore): { events: EventWithMarkets[]; skipped: number } {
  if (!isObject(raw)) throw new TypeError('events: not an object');
  if (!Array.isArray(raw.events)) throw new TypeError('events: missing "events" list');
  let skipped = 0;
  const events = parseItems(raw.events, 'events', (e, w) => parseEventWithMarkets({ event: e }, w), warn, () => (skipped += 1));
  for (const e of events) skipped += e.skipped;
  return { events, skipped };
}

/**
 * Live candles say `close_dollars` and `volume_fp`; historical ones say `close`
 * and `volume`. Both are accepted, so the two tiers share one parser.
 */
function field(raw: Raw, key: string): unknown {
  return raw[`${key}_dollars`] ?? raw[key];
}

function ohlc(v: unknown, what: string): Ohlc {
  const o = isObject(v) ? v : {};
  const p = (k: string): number | null => strictDecimal(field(o, k), parsePrice, `${what} ${k}`);
  return { open: p('open'), high: p('high'), low: p('low'), close: p('close') };
}

export function parseCandle(raw: unknown, periodMinutes: number, _warn: Warn = ignore): Candle {
  if (!isObject(raw)) throw new TypeError('candle: not an object');
  const endTs = raw.end_period_ts;
  if (typeof endTs !== 'number' || !Number.isInteger(endTs)) {
    throw new TypeError('candle: missing "end_period_ts"');
  }
  const what = `candle ${endTs}`;
  const price = isObject(raw.price) ? raw.price : {};
  const quantity = (live: string, hist: string): number =>
    strictDecimal(raw[live] ?? raw[hist], parseQuantity, `${what} ${live}`) ?? 0;
  return {
    openTs: endTs - periodMinutes * 60,
    endTs,
    periodMinutes,
    price: {
      ...ohlc(price, `${what} price`),
      mean: strictDecimal(field(price, 'mean'), parsePrice, `${what} price mean`),
      previous: strictDecimal(field(price, 'previous'), parsePrice, `${what} price previous`),
    },
    yesBid: ohlc(raw.yes_bid, `${what} yes_bid`),
    yesAsk: ohlc(raw.yes_ask, `${what} yes_ask`),
    volume: quantity('volume_fp', 'volume'),
    openInterest: quantity('open_interest_fp', 'open_interest'),
  };
}

/**
 * One bar of an event's candlesticks. The same `end_period_ts` and `yes_bid`/`yes_ask` blocks as a market's bar; only the
 * closes are read. Verified 2026-11-12: a quiet bar carries a bid close of `0.0000`, Kalshi's placeholder for an empty
 * book, and not a missing value. It is returned as 0 here on purpose: what 0 means (no bid) is for the ladder's reads to
 * decide, not the parser.
 */
export function parseEventCandleBar(raw: unknown, _warn: Warn = ignore): EventCandleBar {
  if (!isObject(raw)) throw new TypeError('event candle: not an object');
  const endTs = raw.end_period_ts;
  if (typeof endTs !== 'number' || !Number.isInteger(endTs)) {
    throw new TypeError('event candle: missing "end_period_ts"');
  }
  const what = `event candle ${endTs}`;
  const close = (block: unknown, name: string): number | null =>
    strictDecimal(field(isObject(block) ? block : {}, 'close'), parsePrice, `${what} ${name} close`);
  return { endTs, yesBidClose: close(raw.yes_bid, 'yes_bid'), yesAskClose: close(raw.yes_ask, 'yes_ask') };
}

/**
 * An event candlesticks reply: `market_tickers` and one bar list per market in the same order. A reply whose two lists
 * don't line up is refused whole, because pairing bars with the wrong market would draw another market's prices. A bar
 * that can't be read is skipped and reported, and marks the result `incomplete`; so does an `adjusted_end_ts` that is present
 * but unusable. `window` is the request's start and end: when given, an `adjusted_end_ts` outside it is unusable.
 */
export function parseEventCandles(raw: unknown, warn: Warn = ignore, window?: { startTs: number; endTs: number }): EventCandles {
  if (!isObject(raw)) throw new TypeError('event candles: not an object');
  const tickers = raw.market_tickers;
  const lists = raw.market_candlesticks;
  if (!Array.isArray(tickers) || !tickers.every((t) => typeof t === 'string')) {
    throw new TypeError('event candles: missing "market_tickers"');
  }
  // A null bar list is read as empty, as `positionList` reads a null list; that Kalshi sends null for a market with no bars
  // (rather than []) is unverified.
  if (!Array.isArray(lists) || !lists.every((l) => l === null || Array.isArray(l))) {
    throw new TypeError('event candles: missing "market_candlesticks"');
  }
  if (tickers.length !== lists.length) throw new TypeError('event candles: tickers and bar lists differ in length');
  let skipped = 0;
  const markets = tickers.map((ticker: string, i) => ({
    ticker,
    bars: parseItems((lists[i] ?? []) as unknown[], 'market_candlesticks', parseEventCandleBar, warn, () => (skipped += 1)),
  }));
  // A missing `adjusted_end_ts` means Kalshi did not cut the window (null). One that is present but unusable (not a whole
  // number, negative, or outside the window asked for) says nothing we can trust about where the data stops, so it must
  // not be taken as "whole": it is reported and the result is marked incomplete.
  const end = raw.adjusted_end_ts;
  let adjustedEndTs: number | null = null;
  let unusableEnd = false;
  if (end !== undefined && end !== null) {
    if (typeof end === 'number' && Number.isInteger(end) && end >= 0 && (window === undefined || (end >= window.startTs && end <= window.endTs))) {
      adjustedEndTs = end;
    } else {
      warn('event candles: "adjusted_end_ts" is not a whole number inside the window asked for');
      unusableEnd = true;
    }
  }
  const out: EventCandles = { markets, adjustedEndTs };
  if (skipped > 0 || unusableEnd) out.incomplete = true;
  return out;
}

export function parseCutoff(raw: unknown): HistoricalCutoff {
  if (!isObject(raw)) throw new TypeError('cutoff: not an object');
  const need = (key: string): number => {
    const t = isoToSeconds(raw[key]);
    if (t === null) throw new TypeError(`cutoff: missing "${key}"`);
    return t;
  };
  return {
    marketSettledTs: need('market_settled_ts'),
    tradesCreatedTs: need('trades_created_ts'),
    ordersUpdatedTs: need('orders_updated_ts'),
  };
}

/** A required time: Unix seconds, or a TypeError that names the field and not the value. */
function reqTime(raw: Raw, key: string, what: string): number {
  const t = isoToSeconds(raw[key]);
  if (t === null) throw new TypeError(`${what}: missing or unusable "${key}"`);
  return t;
}

/**
 * The next cursor under `key`; null on the last page (an absent, null or empty cursor). A cursor that is present but not
 * text fails the read: ending the paging there would make a partial list look whole.
 */
function cursorOf(raw: Raw, key: string): string | null {
  const v = raw[key];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw new TypeError(`page: "${key}" is not text`);
  return v;
}

// ---- The account (read key) ------------------------------------------------------

/**
 * `GET /portfolio/balance` (verified, docs.kalshi.com, 2026-11-11): `balance_dollars` is fixed-point, `portfolio_value`
 * whole cents, and both are required. A balance can't be guessed, so either one missing or unusable fails the read, and
 * the owner's typed bankroll is used instead. Kalshi moves a balance on the member's grid, $0.01 or $0.0001 (fee
 * rounding, verified); money is held in $0.000001 units (data model rule 2), which hold either exactly.
 */
export function parseBalance(raw: unknown, warn: Warn = ignore): Balance {
  if (!isObject(raw)) throw new TypeError('balance: not an object');
  // Money, so $0.000001 units (data model rule 2): Kalshi's dollar strings can carry 6 decimals.
  const balance = strictDecimal(raw.balance_dollars, parseMoney, 'balance balance_dollars');
  if (balance === null) throw new TypeError('balance: missing "balance_dollars"');
  const cents = raw.portfolio_value;
  if (typeof cents !== 'number' || !Number.isInteger(cents) || !Number.isSafeInteger(cents * 10_000)) {
    throw new TypeError('balance: missing or unusable "portfolio_value"');
  }
  // `updated_ts` is documented as an integer "Unix timestamp"; that it counts seconds is assumed (unverified).
  const parsed: Balance = { balance, portfolioValue: cents * 10_000, updatedTs: optInt(raw, 'updated_ts', warn, 'balance') };
  const breakdown = parseBalanceBreakdown(raw.balance_breakdown, warn);
  if (breakdown !== undefined) parsed.breakdown = breakdown;
  return parsed;
}

/**
 * `balance_breakdown` (docs.kalshi.com, get-balance, read 2026-11-23): an array of `{ exchange_index, balance }` where `balance` is a fixed-point
 * DOLLAR string (not `balance_dollars`; the first production read settles it, funding check F1). It is all or nothing: absent, not a list, or any
 * item unreadable (no integer index, a repeated index, a balance that isn't an exact non-negative dollar string) gives undefined (reported when present),
 * never a partial list and never a zero.
 */
function parseBalanceBreakdown(v: unknown, warn: Warn): { exchangeIndex: number; balance: number }[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    warn('balance: "balance_breakdown" is not a list');
    return undefined;
  }
  const out: { exchangeIndex: number; balance: number }[] = [];
  for (const item of v as unknown[]) {
    const index = isObject(item) ? item.exchange_index : undefined;
    let money: number | null = null;
    try {
      money = isObject(item) && typeof item.balance === 'string' ? parseMoney(item.balance) : null;
    } catch {
      money = null;
    }
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || money === null || money < 0 || out.some((o) => o.exchangeIndex === index)) {
      warn('balance: a "balance_breakdown" item is unusable; the breakdown is left out');
      return undefined;
    }
    out.push({ exchangeIndex: index, balance: money });
  }
  return out;
}

/**
 * A positions list. Null is read as empty, which is how a Go server can send an empty list (both lists are required,
 * verified); anything else that isn't a list fails the read. That Kalshi really sends null for an empty list is
 * unverified: the docs declare both lists required arrays, and nothing has shown a null one.
 */
function positionList(raw: Raw, key: string): unknown[] {
  const v = raw[key];
  if (v === null) return [];
  if (!Array.isArray(v)) throw new TypeError(`positions: missing "${key}" list`);
  return v;
}

/** One `market_positions` entry (verified, docs.kalshi.com, 2026-11-11). `what` names its place in the list, never its ticker. */
function parseMarketPosition(raw: unknown, warn: Warn, what: string): MarketPosition {
  if (!isObject(raw)) throw new TypeError(`${what}: not an object`);
  const ticker = reqStr(raw, 'ticker', what);
  // The signed net count: a position that can't be read must not look like no position.
  const position = strictDecimal(raw.position_fp, parseQuantity, `${what} position_fp`);
  if (position === null) throw new TypeError(`${what}: missing "position_fp"`);
  return {
    ticker,
    // Optional: Kalshi's docs, as read, don't record it as required, the endpoint has never been
    // called live (not verified), and nothing reads it, so an absent or unusable one must not fail the whole positions read.
    exchangeIndex: optInt(raw, 'exchange_index', warn, what),
    position,
    totalTraded: moneyOf(raw, 'total_traded_dollars', warn, what),
    marketExposure: moneyOf(raw, 'market_exposure_dollars', warn, what),
    realizedPnl: moneyOf(raw, 'realized_pnl_dollars', warn, what),
    feesPaid: moneyOf(raw, 'fees_paid_dollars', warn, what),
    lastUpdatedTs: timeOf(raw, 'last_updated_ts', warn, what),
  };
}

/** One `event_positions` entry (verified, docs.kalshi.com, 2026-11-11). */
function parseEventPosition(raw: unknown, warn: Warn, what: string): EventPosition {
  if (!isObject(raw)) throw new TypeError(`${what}: not an object`);
  return {
    eventTicker: reqStr(raw, 'event_ticker', what),
    totalCost: moneyOf(raw, 'total_cost_dollars', warn, what),
    totalCostShares: qtyOf(raw, 'total_cost_shares_fp', warn, what),
    eventExposure: moneyOf(raw, 'event_exposure_dollars', warn, what),
    realizedPnl: moneyOf(raw, 'realized_pnl_dollars', warn, what),
    feesPaid: moneyOf(raw, 'fees_paid_dollars', warn, what),
  };
}

/**
 * One page of `GET /portfolio/positions`. Unlike the public lists, a record that can't be read fails the whole read
 * instead of being skipped: a skipped position would look like holding nothing in the event, which is what lets the
 * Kelly size show. Messages name a record by its place in the list, so which markets the owner holds stays out
 * of the logs.
 */
export function parsePositionsPage(raw: unknown, warn: Warn = ignore): Positions & { cursor: string | null } {
  if (!isObject(raw)) throw new TypeError('positions: not an object');
  return {
    markets: positionList(raw, 'market_positions').map((m, i) => parseMarketPosition(m, warn, `market_positions[${i}]`)),
    events: positionList(raw, 'event_positions').map((e, i) => parseEventPosition(e, warn, `event_positions[${i}]`)),
    cursor: cursorOf(raw, 'cursor'),
  };
}

/**
 * Whether the owner holds anything in these positions: true when any market position isn't 0. A fully exited position is
 * listed with a position of 0 (Kalshi's defaults) and doesn't count. This is Kelly's "holds nothing else".
 */
export function holdsAny(positions: Positions): boolean {
  return positions.markets.some((m) => m.position !== 0);
}

// ---- Fees and incentives ---------------------------------------------------------

/** A series' fee change (verified, docs.kalshi.com, 2026-11-11). One improvedbroccoli can't read in full is skipped and reported, never half-stored. */
export function parseSeriesFeeChange(raw: unknown): SeriesFeeChange {
  if (!isObject(raw)) throw new TypeError('series fee change: not an object');
  const id = reqStr(raw, 'id', 'series fee change');
  const what = `series fee change ${safeText(id, 60)}`;
  const feeMultiplier = toPlainDecimal(raw.fee_multiplier);
  if (feeMultiplier === null) throw new TypeError(`${what}: missing or unusable "fee_multiplier"`);
  return {
    id,
    seriesTicker: reqStr(raw, 'series_ticker', what),
    feeType: reqStr(raw, 'fee_type', what),
    feeMultiplier,
    scheduledTs: reqTime(raw, 'scheduled_ts', what),
  };
}

/**
 * An event's fee-override change (verified, docs.kalshi.com, 2026-11-11). Both overrides are required and nullable, and
 * null clears the override. So only an explicit null reads as null: an override that is absent or unusable skips the
 * change, rather than clearing the event's fee by mistake. The two are paired: a change with only one of them set is
 * skipped too.
 */
export function parseEventFeeChange(raw: unknown): EventFeeChange {
  if (!isObject(raw)) throw new TypeError('event fee change: not an object');
  const id = reqStr(raw, 'id', 'event fee change');
  const what = `event fee change ${safeText(id, 60)}`;
  const type = raw.fee_type_override;
  const feeTypeOverride = type === null ? null : typeof type === 'string' && type !== '' ? type : undefined;
  if (feeTypeOverride === undefined) throw new TypeError(`${what}: missing or unusable "fee_type_override"`);
  const multiplier = raw.fee_multiplier_override;
  const feeMultiplierOverride = multiplier === null ? null : (toPlainDecimal(multiplier) ?? undefined);
  if (feeMultiplierOverride === undefined) throw new TypeError(`${what}: missing or unusable "fee_multiplier_override"`);
  // The docs pair the two (verified, docs.kalshi.com, 2026-11-11: both null clears the override) and never say one half
  // can come alone, so a half-set change is skipped, not stored as a half override.
  if ((feeTypeOverride === null) !== (feeMultiplierOverride === null)) {
    throw new TypeError(`${what}: only one of the two overrides is set`);
  }
  return {
    id,
    eventTicker: reqStr(raw, 'event_ticker', what),
    seriesTicker: reqStr(raw, 'series_ticker', what),
    feeTypeOverride,
    feeMultiplierOverride,
    scheduledTs: reqTime(raw, 'scheduled_ts', what),
  };
}

/**
 * One incentive programme (verified, docs.kalshi.com, 2026-11-11). Rewards are integer centi-cents ($0.0001), which are
 * multiplied by 100 into money's $0.000001 units (data model rule 2). `series_ticker` and `event_ticker` are documented but weren't sent on 2026-11-11
 * (observed).
 */
export function parseIncentiveProgram(raw: unknown, warn: Warn = ignore): IncentiveProgram {
  if (!isObject(raw)) throw new TypeError('incentive program: not an object');
  const id = reqStr(raw, 'id', 'incentive program');
  const what = `incentive program ${safeText(id, 60)}`;
  return {
    id,
    marketId: str(raw, 'market_id'),
    marketTicker: reqStr(raw, 'market_ticker', what),
    seriesTicker: optStr(raw, 'series_ticker'),
    eventTicker: optStr(raw, 'event_ticker'),
    incentiveType: str(raw, 'incentive_type'),
    incentiveDescription: str(raw, 'incentive_description'),
    startTs: timeOf(raw, 'start_date', warn, what),
    endTs: timeOf(raw, 'end_date', warn, what),
    periodReward: rewardOf(raw, 'period_reward', warn, what),
    paidOut: raw.paid_out === true,
    discountFactorBps: optInt(raw, 'discount_factor_bps', warn, what),
    targetSize: qtyOf(raw, 'target_size_fp', warn, what),
    maxRewardPerAccount: rewardOf(raw, 'max_reward_per_account', warn, what),
  };
}

/**
 * Parses every item of a list, skipping (and reporting) any that fail, so one
 * bad record can't reject the other 999. Messages never carry the record's data.
 */
export function parseItems<T>(
  list: unknown[],
  key: string,
  parseItem: (item: unknown, warn: Warn) => T,
  warn: Warn = ignore,
  onSkip?: () => void,
): T[] {
  const out: T[] = [];
  list.forEach((item, i) => {
    try {
      out.push(parseItem(item, warn));
    } catch (err) {
      onSkip?.();
      // Only the parsers' own TypeErrors (which name a ticker or a missing field) are quoted. Any
      // other error, such as a RangeError from money.ts, can contain the value and is not.
      warn(`${key}[${i}] skipped: ${err instanceof TypeError ? safeText(err.message, 80) : 'invalid record'}`);
    }
  });
  return out;
}

/**
 * Reads a paginated list response: items under `key`, plus the next cursor ('' means the last page) and how many items were
 * skipped. The cursor is under `cursorKey`: `cursor` on most endpoints, `next_cursor` on `GET /incentive_programs`.
 */
export function parsePage<T>(
  raw: unknown,
  key: string,
  parseItem: (item: unknown, warn: Warn) => T,
  warn: Warn = ignore,
  cursorKey = 'cursor',
): Page<T> {
  if (!isObject(raw)) throw new TypeError('page: not an object');
  const list = raw[key];
  if (!Array.isArray(list)) throw new TypeError(`page: missing "${key}" list`);
  let skipped = 0;
  const items = parseItems(list, key, parseItem, warn, () => (skipped += 1));
  return { items, cursor: cursorOf(raw, cursorKey), skipped };
}
