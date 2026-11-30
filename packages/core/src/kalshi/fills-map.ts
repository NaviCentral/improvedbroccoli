/**
 * A fill as Kalshi's REST lists give it (`GET /portfolio/fills`, `GET /historical/fills`; docs.kalshi.com, Get Fills, read 2026-11-20), read
 * into the private feed's `PrivateFill`, so a REST copy of a fill gives the same facts as the feed's copy of it (step 10a, KaDesk's decision 48).
 *
 * Every field is read as the private feed's parser reads the same field (live/private-messages.ts): a price, a count and a fee must be
 * decimal strings, parsed exactly by money.ts (never a float, never a JSON number), a price from $0 to $1, a count above 0, a fee 0 or more.
 * Anything wrong with a field that is there makes the whole item null: the caller counts it as skipped and never records half a fill.
 *
 * - IDs: `tradeId` from `fill_id`, else `trade_id`; `ticker` from `ticker`, else `market_ticker`. Both of a pair given and different is null.
 *   Absent or null is "not given"; anything else must be a string of 1 to 200 characters.
 * - `bookSide` is left out when absent or unreadable (as the feed leaves it out); Kalshi says a bid is outcome yes and an ask is outcome no,
 *   and a readable one that says otherwise makes the item null.
 * - `tsMs` is `created_time` (a strict ISO date-time with a zone) when it is given, else `ts` (whole Unix seconds) times 1000. A
 *   `created_time` that is given and unreadable is null: it does not fall back to `ts`, as the feed's `ts_ms` does not.
 * - `subaccount` from `subaccount_number` and `exchangeIndex` from `exchange_index`, when given (null is not given).
 * - Never set: `clientOrderId` and `postPosition` (REST lacks them), `purchasedSide` and `action` (the deprecated `side` and `action` are not
 *   read). Whatever else an item carries is ignored.
 * - A non-null result passes the ledger store's own fill check (the required text fields of 1 to 200 characters, a count above 0, a price of
 *   0 to 10,000, a fee of 0 or more, safe integers).
 */
import { parseMoney, parsePrice, parseQuantity } from '../money';
import type { PrivateFill } from '../live/private-messages';
import { isoToMs } from './parse';

/** The longest string kept, as the feed's and the ledger's. */
const MAX_STRING = 200;
/** The dearest a price can be: $1.00, in $0.0001 units. */
const MAX_PRICE = 10_000;
/** The highest subaccount number Kalshi allows. */
const MAX_SUBACCOUNT = 63;
/** `ts` is in seconds, so a positive safe integer below 1e11 (year 5138); a millisecond time is not one. */
const MAX_SECONDS = 1e11;

/** Anything that makes an item unreadable. */
class Unreadable extends Error {}

type Obj = Record<string, unknown>;

const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const absent = (v: unknown): boolean => v === undefined || v === null;
const fail = (): never => {
  throw new Unreadable();
};

/** An ID or ticker: a string of 1 to 200 characters. */
function text(v: unknown): string {
  if (typeof v !== 'string' || v === '' || v.length > MAX_STRING) return fail();
  return v;
}

/** One value from a pair of names: the one given, or the same one under both; undefined when neither is given; both given and different is unreadable. */
function pair(o: Obj, first: string, second: string): string | undefined {
  const a = absent(o[first]) ? undefined : text(o[first]);
  const b = absent(o[second]) ? undefined : text(o[second]);
  if (a !== undefined && b !== undefined && a !== b) return fail();
  return a ?? b;
}

function required<T>(o: Obj, key: string, read: (v: unknown) => T): T {
  const v = o[key];
  return absent(v) ? fail() : read(v);
}

/** A decimal string read exactly at `parse`'s scale, as the feed's `decimal`: a JSON number is refused, and so is a negative. */
function decimal(v: unknown, parse: (text: string) => number): number {
  if (typeof v !== 'string') return fail();
  const n = parse(v);
  return n < 0 ? fail() : n;
}

function price(v: unknown): number {
  const p = decimal(v, parsePrice);
  return p > MAX_PRICE ? fail() : p;
}

function count(v: unknown): number {
  const n = decimal(v, parseQuantity);
  return n > 0 ? n : fail();
}

const fee = (v: unknown): number => decimal(v, parseMoney);

function wholeNumber(v: unknown, max: number): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max ? v : fail();
}

function sideOf(v: unknown): 'yes' | 'no' {
  return v === 'yes' || v === 'no' ? v : fail();
}

/** The time in Unix milliseconds: `created_time`, else `ts` (seconds) times 1000. */
function timeOf(o: Obj): number {
  if (!absent(o.created_time)) {
    const ms = isoToMs(o.created_time);
    return ms !== null && ms > 0 ? ms : fail();
  }
  const s = o.ts;
  if (typeof s !== 'number' || !Number.isSafeInteger(s) || s <= 0 || s >= MAX_SECONDS) return fail();
  return s * 1000;
}

/** A REST fill item as a `PrivateFill`, or null when it can't be read exactly. Never throws. */
export function parseRestFill(item: unknown): PrivateFill | null {
  try {
    if (!isObject(item)) return null;
    const tradeId = pair(item, 'fill_id', 'trade_id') ?? fail();
    const ticker = pair(item, 'ticker', 'market_ticker') ?? fail();
    const outcomeSide = required(item, 'outcome_side', sideOf);
    const fill: PrivateFill = {
      tradeId,
      orderId: required(item, 'order_id', text),
      ticker,
      isTaker: required(item, 'is_taker', (v) => (typeof v === 'boolean' ? v : fail())),
      outcomeSide,
      yesPrice: required(item, 'yes_price_dollars', price),
      count: required(item, 'count_fp', count),
      fee: required(item, 'fee_cost', fee),
      tsMs: timeOf(item),
    };
    // Kalshi: a bid is outcome yes, an ask is outcome no. One that is not a readable side is left out, as the feed leaves it out.
    const book = item.book_side;
    if (book === 'bid' || book === 'ask') {
      if ((book === 'bid') !== (outcomeSide === 'yes')) return null;
      fill.bookSide = book;
    }
    if (!absent(item.subaccount_number)) fill.subaccount = wholeNumber(item.subaccount_number, MAX_SUBACCOUNT);
    if (!absent(item.exchange_index)) fill.exchangeIndex = wholeNumber(item.exchange_index, Number.MAX_SAFE_INTEGER);
    return fill;
  } catch {
    return null;
  }
}
