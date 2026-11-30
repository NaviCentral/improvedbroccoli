/**
 * Integer money, price and quantity handling.
 *
 * Kalshi sends decimals as strings (`"0.6300"`, `"13779.11"`). They are parsed
 * straight into integers here and never pass through a JavaScript float:
 *
 *   - prices   in $0.0001 units   (scale 4)   "0.6300"   -> 6300
 *   - quantity in 0.01 contracts  (scale 2)   "13779.11" -> 1377911
 *   - money    in $0.000001 units (scale 6)   "0.012345" -> 12345
 *
 * These are Kalshi's current defaults; an instrument that records a different
 * scale would override them.
 */

export const PRICE_SCALE = 4;
export const QUANTITY_SCALE = 2;
export const MONEY_SCALE = 6;

const DECIMAL = /^(-)?(\d+)(?:\.(\d*))?$/;

/** A scale must be a whole number of decimal places from 0 to 15; anything else would mis-scale silently. */
function checkScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < 0 || scale > 15) throw new RangeError(`not a usable scale: ${String(scale)}`);
}

/**
 * Parse a plain decimal string into an integer scaled by 10^scale.
 * Throws if the text isn't a plain decimal, if it carries non-zero digits
 * beyond `scale` (that would silently lose precision), or if the result isn't
 * a safe integer.
 */
export function parseDecimal(text: string, scale: number): number {
  checkScale(scale);
  if (typeof text !== 'string') throw new TypeError(`expected a decimal string, got ${typeof text}`);
  const m = DECIMAL.exec(text.trim());
  if (!m) throw new RangeError(`not a plain decimal: ${JSON.stringify(text.slice(0, 40))}`);
  const negative = m[1] === '-';
  const whole = m[2] ?? '0';
  const frac = m[3] ?? '';
  const kept = frac.slice(0, scale).padEnd(scale, '0');
  if (/[^0]/.test(frac.slice(scale))) {
    throw new RangeError(`more than ${scale} decimal places: ${JSON.stringify(text.slice(0, 40))}`);
  }
  const value = Number(whole + kept);
  if (!Number.isSafeInteger(value)) throw new RangeError(`too large: ${JSON.stringify(text.slice(0, 40))}`);
  return negative && value !== 0 ? -value : value; // never -0
}

/** A price in $0.0001 units. */
export const parsePrice = (text: string): number => parseDecimal(text, PRICE_SCALE);
/** A quantity in 0.01-contract units. */
export const parseQuantity = (text: string): number => parseDecimal(text, QUANTITY_SCALE);
/** An amount of money in $0.000001 units. */
export const parseMoney = (text: string): number => parseDecimal(text, MONEY_SCALE);

/** Like the parsers above, but `null`, `undefined` and empty strings become `null`. */
export function parseOptional(
  text: string | null | undefined,
  parse: (text: string) => number,
): number | null {
  if (text === null || text === undefined || text === '') return null;
  return parse(text);
}

/** Format a scaled integer back to a decimal string, e.g. `formatDecimal(6300, 4)` is `"0.6300"`. */
export function formatDecimal(value: number, scale: number): string {
  checkScale(scale);
  if (!Number.isSafeInteger(value)) throw new RangeError('not a safe integer');
  const negative = value < 0;
  const digits = String(Math.abs(value)).padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale);
  const out = scale > 0 ? `${whole}.${frac}` : whole;
  return negative ? `-${out}` : out;
}

/**
 * Checked arithmetic for the order gateway's cost sums (docs/order-entry.md, KaDesk's decision 21).
 *
 * The helpers below work on the same scaled integers as the parsers above (never a float) and refuse bad input instead of computing with it:
 * a value that is not a number, is not finite, is not a whole number, is negative, or is past `Number.MAX_SAFE_INTEGER`, whether it
 * goes in or comes out. An unknown amount (`null`, `undefined`, text) is a refusal too, never a zero. Callers must treat `{ ok: false }` as "do not send".
 */
export type Checked = { readonly ok: true; readonly value: number } | { readonly ok: false };

const REFUSED: Checked = Object.freeze({ ok: false });

/** A usable amount: a safe integer (so not NaN, not infinite, not fractional, not past the limit) that is not negative. */
function usable(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/** The result of a sum or product, which must itself be usable; a `-0` is written as `0`. */
function checkedResult(n: number): Checked {
  return usable(n) ? { ok: true, value: n === 0 ? 0 : n } : REFUSED;
}

/** `a + b` for two usable amounts in the same unit; refused if either is unusable or the sum passes the safe-integer limit. */
export function checkedAdd(a: unknown, b: unknown): Checked {
  if (!usable(a) || !usable(b)) return REFUSED;
  return checkedResult(a + b);
}

/**
 * A count times a price, e.g. quantity (0.01-contract units) times price ($0.0001 units), which is money in $0.000001 units
 * (the scales add up: 2 + 4 = 6, MONEY_SCALE). Refused if either is unusable or the product passes the safe-integer limit.
 */
export function checkedMultiply(count: unknown, price: unknown): Checked {
  if (!usable(count) || !usable(price)) return REFUSED;
  return checkedResult(count * price);
}

/**
 * The cost of an order's quantity at a price: quantity in 0.01-contract units (QUANTITY_SCALE 2) times price in $0.0001 units
 * (PRICE_SCALE 4) gives money in $0.000001 units (MONEY_SCALE 6), the unit the caps use. 1 contract at $0.9999 is
 * `checkedCost(100, 9999)`, 999,900 ($0.9999). Refuses what `checkedMultiply` refuses.
 *
 * A zero cost passes every cap, so the gateway must check the quantity (more than zero) and the price (above $0 and below $1) before
 * it asks for the cost; this function does not check ranges.
 */
export function checkedCost(quantity: unknown, price: unknown): Checked {
  return checkedMultiply(quantity, price);
}
