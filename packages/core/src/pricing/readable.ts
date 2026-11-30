/**
 * Which of a fresh market's fields came back readable. The event view hands the answer to `LiveHub.noteFreshRead`, which then clears the hub's unreadable
 * marks on exactly those fields. Pure.
 *
 * "Unreadable is never absent" cuts both ways here. A field Kalshi left out, or sent null, is readable: it is
 * known to be absent. A field the parser kept as text (a strike that isn't a plain decimal, a `custom_strike` that isn't an
 * object, a `strike_type` that isn't a word) is not: clearing a mark on it would let a value improvedbroccoli can't read pass as read.
 */
import { parseExactDecimal } from '../kalshi/decimal';
import type { EventMarket } from '../kalshi/types';
import { isWord } from './payout';

/** The fields a fresh read can supply, by the names the hub and the lifecycle messages use. The hub itself adds `additional_metadata` when the four strike fields are all here. */
export type ReadableField = 'strike_type' | 'floor_strike' | 'cap_strike' | 'custom_strike';

/** The text of a JSON object (an array, a string, a number or text cut off isn't one). */
function isObjectText(text: string): boolean {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

/**
 * The fields of a market from a fresh event read that came back readable, in the hub's field names:
 * - `strike_type`: null (none), or a plain lowercase word;
 * - `floor_strike`, `cap_strike`: null, or plain decimal text that `parseExactDecimal` reads (kept text never parses);
 * - `custom_strike`: null (none; `{}` is stored as null), or the text of a JSON object (cut-off text is kept text).
 */
export function readableFields(market: EventMarket): ReadableField[] {
  const out: ReadableField[] = [];
  const { strikeType, floorStrike, capStrike, customStrike } = market;
  if (strikeType === null || isWord(strikeType)) out.push('strike_type');
  if (floorStrike === null || parseExactDecimal(floorStrike) !== null) out.push('floor_strike');
  if (capStrike === null || parseExactDecimal(capStrike) !== null) out.push('cap_strike');
  if (customStrike === null || isObjectText(customStrike)) out.push('custom_strike');
  return out;
}
