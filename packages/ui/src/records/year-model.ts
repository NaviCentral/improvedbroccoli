/** The year's figures' words and formats (the records phase's step 3): the Records section's block, from the core's `RecordsYear`. Money is exact dollar text. */
import type { RecordsYear } from '@improvedbroccoli/protocol';

const count = (n: number): string => n.toLocaleString('en-US');
const lots = (n: number): string => `${count(n)} ${n === 1 ? 'lot' : 'lots'}`;

/**
 * The interest as typed: trim, drop one leading "$"; commas only as thousands separators ("1,234.5", not "12,34"), then dropped; empty
 * clears it (null); one to nine digits and up to two decimals is the amount as typed; anything else is no amount.
 */
export function interestAmount(text: string): { ok: true; amount: string | null } | { ok: false } {
  const typed = text.trim().replace(/^\$/, '');
  if (typed.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(typed)) return { ok: false };
  const t = typed.replace(/,/g, '');
  if (t === '') return { ok: true, amount: null };
  return /^\d{1,9}(\.\d{1,2})?$/.test(t) ? { ok: true, amount: t } : { ok: false };
}

/**
 * Exact dollar text to the cent, half away from zero, by its digits (never a float): "116001.234567" is "116001.23", "0.005" is "0.01",
 * "-0.005" is "-0.01" and "-0.004" is "0.00". The page shows cents; the exact figure is on hover (the owner, 2026-11-25). Text that
 * isn't a plain decimal is left as it is.
 */
export function centsOf(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return text;
  const [, sign = '', whole = '0', frac = ''] = m;
  let units = BigInt(whole + frac.padEnd(2, '0').slice(0, 2));
  if ((frac[2] ?? '0') >= '5') units += 1n;
  const digits = units.toString().padStart(3, '0');
  return `${units === 0n ? '' : sign}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** Commas in the whole part of dollar text, its sign kept: "-1234.5" is "-1,234.5". */
const commas = (text: string): string => text.replace(/^(-?)(\d+)/, (_, sign: string, whole: string) => sign + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ','));

/** Dollar text as the page shows it: to the cent, with commas, its sign kept, no "$": "-1234.567" is "-1,234.57". */
export const moneyText = (text: string): string => commas(centsOf(text));

/** The exact figure for the hover when it has more than cents ("116,001.234567"); undefined when the cents are all of it. */
export const exactTitle = (text: string): string | undefined => (/\.\d{3,}$/.test(text) ? commas(text) : undefined);

/** The same with a "$" after the sign: "-$3.00". */
export const dollarsText = (text: string): string => moneyText(text).replace(/^(-?)/, '$1$$');

/** The sign of dollar text as shown (to the cent) for its colour: a gain, a loss, or neither (zero). */
export const signOf = (text: string): 'gain' | 'loss' | null => {
  const shown = centsOf(text);
  return !/[1-9]/.test(shown) ? null : shown.startsWith('-') ? 'loss' : 'gain';
};

export const NO_INTEREST_LINE = 'Not typed in yet.';
export const BAD_INTEREST_LINE = 'Type dollars and cents as on the form, like 12.34.';
export const ASKING_LINE = "Working out the year's figures…";
export const LEFT_OUT_LINE = "Deposits, withdrawals and transfers aren't gains or losses and aren't counted.";
export const NO_PROBLEMS_LINE = 'Every fill and settlement squared with the lots.';
export const cantReadLine = (message: string): string => `The year's figures can't be read now: ${message}`;
export const cantSaveLine = (message: string): string => `The interest may not have been saved: ${message}. Refresh to see.`;

/** "Typed in on yyyy-mm-dd." with the PC's local date. */
export function interestTypedLine(enteredMs: number): string {
  const d = new Date(enteredMs);
  return `Typed in on ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.`;
}

/** The credits and what wasn't counted. */
export function creditsLine(c: RecordsYear['credits']): string {
  const rest = [c.notApplied > 0 ? `${count(c.notApplied)} not applied, so not counted` : null, c.unreadable > 0 ? `${count(c.unreadable)} couldn't be read` : null];
  return [`Credits and rewards: ${dollarsText(c.total)} (${count(c.applied)} applied)`, ...rest.filter((x): x is string => x !== null)].join(' · ');
}

/** The lots still open: in the current year they aren't in the report yet; at an earlier year's end they are in the year-end values. */
export const openLine = (openLots: number, current: boolean): string =>
  current ? `Still open: ${lots(openLots)} (not in the report until they close).` : `Still open at the year's end: ${lots(openLots)} (in the year-end values, not the report).`;

export const problemsSummary = (n: number): string => `${count(n)} ${n === 1 ? 'thing' : 'things'} the lots couldn't square`;
