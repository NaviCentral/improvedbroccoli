/**
 * Signed numbers as improvedbroccoli shows them. A negative takes the minus sign (U+2212), which in Trebuchet MS is as wide as a
 * digit, where the hyphen is narrower, so columns of numbers stay lined up.
 */
export const MINUS = '−';

/** `value` with `fractionDigits` decimals, a minus sign if it is negative, and with `plus` a plus sign if it is positive. A value that
 * rounds to zero has no sign. */
export function formatSigned(value: number, fractionDigits: number, options: { plus?: boolean } = {}): string {
  const text = Math.abs(value).toFixed(fractionDigits);
  if (Number(text) === 0) return text;
  if (value < 0) return MINUS + text;
  return options.plus ? `+${text}` : text;
}
