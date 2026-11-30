/**
 * Kalshi's WebSocket messages, read into improvedbroccoli's own shapes. The message shapes are unverified by improvedbroccoli (inherited from the
 * code it was copied with); see docs/market-data.md.
 *
 * Everything from the socket is untrusted: a message that is not valid JSON, has a field of the wrong type, or has a price or
 * count that is not a plain decimal is reported as `bad` with a short fixed reason (never the text), so it is counted and
 * dropped and cannot crash the core. A strike or tick band of a lifecycle message that can't be read does not cost the message
 * (a status change must not be lost over a strike): the field is null and named in `unreadable`. Prices become $0.0001 units,
 * counts 0.01-contract units, times Unix seconds (money.ts); strikes and fee multipliers stay exact decimal text
 * (kalshi/decimal.ts).
 *
 * Kalshi's error text is never kept: an error carries its numeric code only.
 */
import { toPlainDecimal } from '../kalshi/decimal';
import type { PriceRange } from '../kalshi/types';
import { parsePrice, parseQuantity } from '../money';
import type { Level } from './order-book';

/** A market's strike fields as a lifecycle message gives them. Each is null when the message leaves it out. */
export interface Strikes {
  strikeType: string | null;
  /** Exact decimal text (kalshi/decimal.ts). */
  floorStrike: string | null;
  capStrike: string | null;
  /** `custom_strike` (an object whose shape depends on the series) as JSON text. */
  customStrike: string | null;
}

export type ServerMessage =
  | { kind: 'subscribed'; id: number | null; channel: string; sid: number }
  | { kind: 'ok'; id: number | null; sid: number | null; seq: number | null; tickers: string[] | null }
  | { kind: 'unsubscribed'; id: number | null; sid: number }
  | { kind: 'error'; id: number | null; sid: number | null; seq: number | null; code: number | null }
  | { kind: 'snapshot'; sid: number; seq: number; ticker: string; yes: Level[]; no: Level[]; clock: number | null }
  | { kind: 'delta'; sid: number; seq: number; ticker: string; side: 'yes' | 'no'; price: number; delta: number; clock: number | null }
  | {
      kind: 'ticker';
      sid: number;
      ticker: string;
      last: number | null;
      yesBid: number | null;
      yesAsk: number | null;
      volume: number | null;
      openInterest: number | null;
      /** Unix seconds. */
      ts: number | null;
    }
  | {
      kind: 'trade';
      sid: number;
      seq: number | null;
      ticker: string;
      tradeId: string;
      yesPrice: number;
      count: number;
      /** `taker_outcome_side`, or the deprecated `taker_side` when it is absent. */
      takerSide: 'yes' | 'no' | null;
      /** Unix seconds. */
      ts: number | null;
      /** Kalshi's own millisecond time (`ts_ms`), or null when absent or unusable. */
      tsMs: number | null;
    }
  | {
      kind: 'lifecycle';
      sid: number;
      seq: number | null;
      ticker: string;
      /**
       * `created`, `activated`, `deactivated`, `close_date_updated`, `determined`, `settled`, `price_level_structure_updated`, and
       * `metadata_updated` (a market's strikes changed).
       */
      event: string;
      isDeactivated: boolean | null;
      result: string | null;
      /** Unix seconds: `open_ts` on `created`, `close_ts` on `created` and `close_date_updated`. Null when absent or not a positive integer. */
      openTs: number | null;
      closeTs: number | null;
      /** The market's event, from `additional_metadata`, read on `created` only (null on every other lifecycle message). */
      eventTicker: string | null;
      /** Null when the message does not say (Kalshi's empty string means unknown). */
      priceLevelStructure: string | null;
      /** The tick bands in $0.0001 units (on `created` and `price_level_structure_updated`), or null when the message has none. */
      priceRanges: PriceRange[] | null;
      /** On `created` (from `additional_metadata`) and `metadata_updated`; null on the others. */
      strikes: Strikes | null;
      /**
       * The fields this message sent that could not be read (each is null above, and the message is kept): `additional_metadata`,
       * `strike_type`, `floor_strike`, `cap_strike` and `custom_strike` (too long: its first 2,000 characters are kept). A field
       * named here is "unreadable", not "absent".
       */
      unreadable: string[];
    }
  /**
   * An event's fee overrides changed (`event_fee_update`); null is an override that was cleared. A decimal multiplier is plain
   * decimal text; anything else Kalshi sent is kept as its JSON text (at most 200 characters), for the pricing to refuse.
   */
  | { kind: 'fee-update'; sid: number; seq: number | null; eventTicker: string; feeTypeOverride: string | null; feeMultiplierOverride: string | null }
  /**
   * A message type improvedbroccoli does not use (event_lifecycle, channels it never subscribed), with its subscription and number when it
   * carries them: a dropped message still takes its place in its subscription's sequence.
   */
  | { kind: 'ignored'; type: string; sid: number | null; seq: number | null }
  | { kind: 'bad'; reason: string };

/** What the feed hands on: the data messages, after its filter. */
export type FeedData = Extract<ServerMessage, { kind: 'ticker' | 'trade' | 'lifecycle' | 'fee-update' }>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
/** A time in Unix seconds: a positive safe integer, or null. */
const timeOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);
/** A trade's deprecated `ts`: seconds, so a positive safe integer below 1e11 (year 5138). A millisecond time is not one. */
const MAX_SECONDS = 1e11;
const secondsOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v < MAX_SECONDS ? v : null);

/** The dearest a price can be: $1.00, in $0.0001 units. A price outside 0 to 1 dollar is a bad message, not a price. */
const MAX_PRICE = 10_000;
const checkedPrice = (text: string): number => {
  const p = parsePrice(text);
  if (p < 0 || p > MAX_PRICE) throw new RangeError('price out of range');
  return p;
};

/** A price string such as "0.4500", or null if absent. Throws if present but not a plain decimal between 0 and 1. */
const priceOf = (v: unknown): number | null => (v === undefined || v === null ? null : checkedPrice(String(v)));
const qtyOf = (v: unknown): number | null => (v === undefined || v === null ? null : parseQuantity(String(v)));

/** `[["0.0800", "300.00"], ...]` -> levels. Throws on anything else. */
function levelsOf(v: unknown): Level[] {
  if (v === undefined || v === null) return []; // the key is absent when a side has no offers
  if (!Array.isArray(v)) throw new TypeError('levels');
  return v.map((pair) => {
    if (!Array.isArray(pair) || pair.length < 2) throw new TypeError('level');
    const qty = parseQuantity(String(pair[1]));
    if (qty < 0) throw new RangeError('negative count');
    return { price: checkedPrice(String(pair[0])), qty };
  });
}

/** A millisecond time as Kalshi sends it (`ts_ms`), or null when absent or unusable (not a safe integer, or negative). */
const msOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const msToSeconds = (v: unknown): number | null => {
  const ms = msOf(v);
  return ms === null ? null : Math.floor(ms / 1000);
};
const sideOf = (v: unknown): 'yes' | 'no' | null => (v === 'yes' || v === 'no' ? v : null);

/** A strike or multiplier: exact decimal text, or null if absent (an empty string is absent). Throws if present but not a decimal. */
const exactOf = (v: unknown): string | null => {
  if (v === undefined || v === null || v === '') return null;
  const text = toPlainDecimal(v);
  if (text === null) throw new TypeError('decimal');
  return text;
};

/** The most tick bands a market is taken to have: real ones have a handful. */
const MAX_BANDS = 100;

/** `[{start, end, step}, ...]` in dollars -> bands in $0.0001 units, or null if absent. Throws on anything else. */
function bandsOf(v: unknown): PriceRange[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > MAX_BANDS) throw new TypeError('bands');
  return v.map((r) => {
    if (!isObject(r)) throw new TypeError('band');
    const [start, end, step] = [r.start, r.end, r.step].map((x) => {
      if (typeof x !== 'string' && typeof x !== 'number') throw new TypeError('band value');
      return checkedPrice(String(x));
    }) as [number, number, number];
    if (step <= 0 || end < start) throw new RangeError('band');
    return { start, end, step };
  });
}

/** The longest `custom_strike` text kept; a longer one is cut here and reported unreadable. */
const MAX_CUSTOM_STRIKE = 2000;
/** The longest fee override text kept. */
const MAX_OVERRIDE = 200;

/**
 * The strike fields of `o` (a `created`'s `additional_metadata`, or a `metadata_updated` message). A field that can't be read is
 * null and its name is added to `unreadable`; the others are kept. An empty string, and a `custom_strike` of `{}`, are absent.
 */
function strikesOf(o: Record<string, unknown>, unreadable: string[]): Strikes {
  const field = <T>(name: string, read: () => T | null): T | null => {
    try {
      return read();
    } catch {
      unreadable.push(name);
      return null;
    }
  };
  const strikeType = field('strike_type', () => {
    const t = o.strike_type;
    if (t === undefined || t === null || t === '') return null;
    if (typeof t !== 'string' || t.length > 200) throw new TypeError('strike type');
    return t;
  });
  const customStrike = field('custom_strike', () => {
    const c = o.custom_strike;
    if (c === undefined || c === null || c === '') return null;
    if (isObject(c) && Object.keys(c).length === 0) return null;
    const text = JSON.stringify(c);
    if (text === undefined) throw new TypeError('custom strike');
    if (text.length > MAX_CUSTOM_STRIKE) {
      unreadable.push('custom_strike');
      return text.slice(0, MAX_CUSTOM_STRIKE);
    }
    return text;
  });
  return {
    strikeType,
    floorStrike: field('floor_strike', () => exactOf(o.floor_strike)),
    capStrike: field('cap_strike', () => exactOf(o.cap_strike)),
    customStrike,
  };
}

/** A fee override Kalshi sent, for the pricing to judge: null when cleared (or an empty string), else its text, at most 200 characters. */
function overrideText(v: unknown, decimal: boolean): string | null {
  if (v === null || v === '') return null;
  if (decimal) {
    const plain = toPlainDecimal(v);
    if (plain !== null) return plain;
  }
  if (typeof v === 'string') return v.slice(0, MAX_OVERRIDE);
  // A number JSON cannot write (Infinity) would come out as `null`, which would read as a cleared override.
  const text = typeof v === 'number' ? String(v) : JSON.stringify(v);
  return (text ?? String(v)).slice(0, MAX_OVERRIDE);
}

export function parseServerMessage(text: string): ServerMessage {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { kind: 'bad', reason: 'not JSON' };
  }
  if (!isObject(data) || typeof data.type !== 'string') return { kind: 'bad', reason: 'no type' };
  const type = data.type;
  const msg = isObject(data.msg) ? data.msg : undefined;
  const id = int(data.id);
  const sid = int(data.sid);
  const seq = int(data.seq);

  try {
    switch (type) {
      case 'subscribed': {
        const channel = str(msg?.channel);
        const s = int(msg?.sid);
        if (channel === null || s === null) return { kind: 'bad', reason: 'subscribed: fields' };
        return { kind: 'subscribed', id, channel, sid: s };
      }
      case 'ok': {
        const tickers = Array.isArray(msg?.market_tickers) ? (msg.market_tickers as unknown[]).filter((t): t is string => typeof t === 'string') : null;
        return { kind: 'ok', id, sid, seq, tickers };
      }
      case 'unsubscribed':
        if (sid === null) return { kind: 'bad', reason: 'unsubscribed: sid' };
        return { kind: 'unsubscribed', id, sid };
      case 'error':
        return { kind: 'error', id, sid, seq, code: int(msg?.code) };
      case 'orderbook_snapshot': {
        const ticker = str(msg?.market_ticker);
        if (sid === null || seq === null || ticker === null) return { kind: 'bad', reason: 'snapshot: fields' };
        return { kind: 'snapshot', sid, seq, ticker, yes: levelsOf(msg?.yes_dollars_fp), no: levelsOf(msg?.no_dollars_fp), clock: int(msg?.clock) };
      }
      case 'orderbook_delta': {
        const ticker = str(msg?.market_ticker);
        const side = msg?.side;
        if (sid === null || seq === null || ticker === null || (side !== 'yes' && side !== 'no')) return { kind: 'bad', reason: 'delta: fields' };
        const price = priceOf(msg?.price_dollars);
        const delta = qtyOf(msg?.delta_fp);
        if (price === null || delta === null) return { kind: 'bad', reason: 'delta: price or count' };
        return { kind: 'delta', sid, seq, ticker, side, price, delta, clock: int(msg?.clock) };
      }
      case 'ticker': {
        const ticker = str(msg?.market_ticker);
        if (sid === null || ticker === null) return { kind: 'bad', reason: 'ticker: fields' };
        return {
          kind: 'ticker',
          sid,
          ticker,
          last: priceOf(msg?.price_dollars),
          yesBid: priceOf(msg?.yes_bid_dollars),
          yesAsk: priceOf(msg?.yes_ask_dollars),
          volume: qtyOf(msg?.volume_fp),
          openInterest: qtyOf(msg?.open_interest_fp),
          ts: msToSeconds(msg?.ts_ms),
        };
      }
      case 'trade': {
        const ticker = str(msg?.market_ticker);
        const tradeId = str(msg?.trade_id);
        if (sid === null || ticker === null || tradeId === null) return { kind: 'bad', reason: 'trade: fields' };
        const yesPrice = priceOf(msg?.yes_price_dollars);
        const count = qtyOf(msg?.count_fp);
        if (yesPrice === null || count === null || count <= 0) return { kind: 'bad', reason: 'trade: price or count' };
        const tsMs = msOf(msg?.ts_ms);
        return {
          kind: 'trade',
          sid,
          seq,
          ticker,
          tradeId,
          yesPrice,
          count,
          takerSide: sideOf(msg?.taker_outcome_side) ?? sideOf(msg?.taker_side), // `taker_side` is deprecated
          ts: tsMs !== null ? Math.floor(tsMs / 1000) : secondsOf(msg?.ts), // `ts` (seconds) is deprecated too; the recorder falls back to the second of receipt
          tsMs,
        };
      }
      case 'market_lifecycle_v2': {
        const ticker = str(msg?.market_ticker);
        const event = str(msg?.event_type);
        if (sid === null || ticker === null || event === null) return { kind: 'bad', reason: 'lifecycle: fields' };
        // Only the fields Kalshi sends with an event are read, so an odd value in one it does not send there (a `determined` with an
        // odd `additional_metadata`) costs nothing. One that is sent and can't be read is null and named in `unreadable`, except
        // `price_ranges`, which is then null and not named.
        const unreadable: string[] = [];
        // `additional_metadata` is read on `created` only: Kalshi documents no such field on `metadata_updated`, whose strikes come at the
        // top, so marking it there would leave a mark nothing could clear (the hub ignores it there too).
        const meta = event === 'created' ? msg?.additional_metadata : undefined;
        if (meta !== undefined && meta !== null && !isObject(meta)) unreadable.push('additional_metadata');
        // Strikes come inside `additional_metadata` on `created`, and at the top of `metadata_updated`.
        const strikes = event === 'metadata_updated' ? strikesOf(msg!, unreadable) : event === 'created' && isObject(meta) ? strikesOf(meta, unreadable) : null;
        let priceRanges: PriceRange[] | null = null;
        if (event === 'created' || event === 'price_level_structure_updated') {
          try {
            priceRanges = bandsOf(msg?.price_ranges);
          } catch {
            // Steps that can't be read are none (null), as absent ones are.
          }
        }
        return {
          kind: 'lifecycle',
          sid,
          seq,
          ticker,
          event,
          isDeactivated: typeof msg?.is_deactivated === 'boolean' ? msg.is_deactivated : null,
          result: str(msg?.result),
          openTs: timeOf(msg?.open_ts),
          closeTs: timeOf(msg?.close_ts),
          eventTicker: isObject(meta) ? str(meta.event_ticker) : null,
          priceLevelStructure: str(msg?.price_level_structure),
          priceRanges,
          strikes,
          unreadable,
        };
      }
      case 'event_fee_update': {
        const eventTicker = str(msg?.event_ticker);
        const feeType = msg?.fee_type_override;
        const multiplier = msg?.fee_multiplier_override;
        // Both are always sent (null when cleared), so a missing one is malformed, not a clearing.
        if (sid === null || eventTicker === null || feeType === undefined || multiplier === undefined) return { kind: 'bad', reason: 'fee update: fields' };
        return { kind: 'fee-update', sid, seq, eventTicker, feeTypeOverride: overrideText(feeType, false), feeMultiplierOverride: overrideText(multiplier, true) };
      }
      default:
        return { kind: 'ignored', type: type.slice(0, 40), sid, seq };
    }
  } catch {
    return { kind: 'bad', reason: `${type.slice(0, 30)}: unreadable value` };
  }
}
