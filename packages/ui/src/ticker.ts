/**
 * What the ticker box accepts. The core's validator takes a ticker that starts with a letter or digit, goes on with letters, digits,
 * dots, hyphens or underscores, and is at most 100 characters long. The box checks the same form first, so a typing slip is told to the
 * owner at once instead of being dropped by the core. The form is a copy of the protocol's rule rather than an import of it: the page
 * has no runtime import from `@improvedbroccoli/protocol` yet (it is types only), and importing `isTicker` would put the protocol's whole message
 * validator into the page's bundle for one regular expression. A test compares this check with the protocol's own.
 */
const TICKER_FORM = /^[A-Z0-9][A-Z0-9._-]{0,99}$/;
const ASCII_ONLY = /^[\x20-\x7e]*$/;

export type TickerCheck = { ok: true; ticker: string } | { ok: false; message: string };

const BAD_FORM = 'A ticker holds only letters, digits, hyphens, dots and underscores.';

/**
 * Trims the input, checks it is plain ASCII, upper-cases it (Kalshi's tickers are upper case), then checks its form. The ASCII check
 * comes first because upper-casing changes some letters into others ("ß" gives "SS", "ı" gives "I"), which would let a mistyped
 * character through as a different ticker.
 */
export function checkTicker(input: string): TickerCheck {
  const trimmed = input.trim();
  if (trimmed === '') return { ok: false, message: 'Type a market ticker.' };
  if (!ASCII_ONLY.test(trimmed)) return { ok: false, message: BAD_FORM };
  const ticker = trimmed.toUpperCase();
  if (!TICKER_FORM.test(ticker)) return { ok: false, message: BAD_FORM };
  return { ok: true, ticker };
}
