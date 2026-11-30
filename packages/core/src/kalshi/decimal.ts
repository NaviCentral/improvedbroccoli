/**
 * Exact decimals for values that aren't prices: strikes, fee multipliers.
 *
 * Kalshi sends strikes and `fee_multiplier` as JSON numbers. JavaScript's shortest round-trip text for a double is exact for
 * what Kalshi sent, but can come out in exponent form (`1e-7`, `1.5e+21`). improvedbroccoli stores these values as plain decimal text,
 * and reads them back only through `parseExactDecimal`, which takes plain decimals and nothing else, so no float ever
 * stands in for a strike. The pricing core compares strikes on each series' own grid with these exact values.
 */

/** A plain decimal: an optional minus, digits, and an optional fraction. No plus sign, exponent, spaces or bare dot. */
const PLAIN = /^(-)?(\d+)(?:\.(\d+))?$/;
/** A decimal that may carry an exponent, as JavaScript writes a double: `1e-7`, `1.5e+21`, `-2.25E3`. */
const WITH_EXPONENT = /^(-)?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
/** Longest exponent shift written out, so a hostile `1e999999999` can't build a giant string. */
const MAX_SHIFT = 400;

/** An exact decimal: `units / 10^scale`. */
export interface ExactDecimal {
  units: bigint;
  scale: number;
}

/**
 * A value to plain decimal text, exact, or null when it can't be one: a finite JSON number (through its shortest
 * round-trip text) or a string that is a decimal, with or without an exponent. Leading zeros of the whole part and
 * trailing zeros of the fraction are dropped; `-0` becomes `0`.
 */
export function toPlainDecimal(v: unknown): string | null {
  let text: string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    text = String(v);
  } else if (typeof v === 'string') {
    text = v;
  } else {
    return null;
  }
  const m = WITH_EXPONENT.exec(text);
  if (!m) return null;
  const negative = m[1] === '-';
  const whole = m[2] ?? '';
  const frac = m[3] ?? '';
  const exp = m[4] === undefined ? 0 : Number(m[4]);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_SHIFT) return null;
  // Move the point: digits `whole + frac`, with the point after `whole.length + exp` of them.
  const digits = whole + frac;
  const point = whole.length + exp;
  let intPart: string;
  let fracPart: string;
  if (point <= 0) {
    intPart = '0';
    fracPart = '0'.repeat(-point) + digits;
  } else if (point >= digits.length) {
    intPart = digits + '0'.repeat(point - digits.length);
    fracPart = '';
  } else {
    intPart = digits.slice(0, point);
    fracPart = digits.slice(point);
  }
  intPart = intPart.replace(/^0+(?=\d)/, '');
  fracPart = fracPart.replace(/0+$/, '');
  const body = fracPart === '' ? intPart : `${intPart}.${fracPart}`;
  return negative && /[1-9]/.test(body) ? `-${body}` : body;
}

/** Plain decimal text to an exact decimal, or null for anything else (an exponent, a plus sign, spaces, an empty string). */
export function parseExactDecimal(text: string): ExactDecimal | null {
  if (typeof text !== 'string') return null;
  const m = PLAIN.exec(text);
  if (!m) return null;
  const frac = m[3] ?? '';
  const units = BigInt((m[2] ?? '0') + frac);
  return { units: m[1] === '-' ? -units : units, scale: frac.length };
}

/** Compares two exact decimals: negative, zero or positive, like a sort comparator. */
export function compareExact(a: ExactDecimal, b: ExactDecimal): number {
  const scale = Math.max(a.scale, b.scale);
  const x = a.units * 10n ** BigInt(scale - a.scale);
  const y = b.units * 10n ** BigInt(scale - b.scale);
  return x < y ? -1 : x > y ? 1 : 0;
}
