/**
 * The small perps ticket's pure model (decision 46's 99a and 100a: decision 32's minimum-quantity check order, before step 8's chart tool;
 * takes only until step 6). It turns what the owner typed into a `PerpsTicketIntent`, or says what's wrong, and it words the results and the
 * market's positions. The core checks every intent again (decision 48): this only tells the owner early.
 *
 * Units: counts in 0.01 contracts, prices in $0.000001. Every number is read as exact text into an integer, never through floating point.
 * Every phrase is fixed text, apart from the counts and the reason or code words the core gives.
 */
import type { PerpsTicketCloseResult, PerpsTicketIntent, PerpsTicketPosition, PerpsTicketTakeResult } from '@improvedbroccoli/protocol';
import { contractsText } from '../ticket/ticket-model';

export interface PerpsForm {
  side: 'long' | 'short';
  /** Contracts as typed, to 0.01 ("1.5"). */
  quantityText: string;
  /** The take's limit price as typed, in dollars, to $0.000001. */
  priceText: string;
  /** The stop-loss's trigger price as typed, in dollars, to $0.000001. */
  stopText: string;
}

/** Every field empty: the ticket fills in no price or quantity by itself, so a run sheet can name each one the owner types. */
export const EMPTY_PERPS_FORM: PerpsForm = { side: 'long', quantityText: '', priceText: '', stopText: '' };

export type PerpsIntentCheck = { ok: true; intent: PerpsTicketIntent } | { ok: false; problems: string[] };

/** Decimals in a count (0.01 contracts) and in a price ($0.000001). */
export const COUNT_DECIMALS = 2;
export const PRICE_DECIMALS = 6;

type Exact = { ok: true; units: number } | { ok: false; why: 'empty' | 'not-a-number' | 'not-positive' | 'too-many-decimals' | 'too-large' };

/**
 * `text` as an exact count of 10^-decimals units: digits with at most one point, an optional sign, spaces around it trimmed. Trailing zeros
 * after the point add no precision ("1.50" is 150 at two decimals). Zero and a minus sign are `not-positive`; a value past the largest safe
 * integer is `too-large`. Whole-number arithmetic only (BigInt), so nothing drifts.
 */
export function exactUnits(text: string, decimals: number): Exact {
  const t = typeof text === 'string' ? text.trim() : '';
  if (t === '') return { ok: false, why: 'empty' };
  const m = /^([+\-−]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(t);
  if (m === null) return { ok: false, why: 'not-a-number' };
  const whole = m[2] ?? '0';
  const frac = (m[3] ?? m[4] ?? '').replace(/0+$/, '');
  const units = BigInt(whole) * 10n ** BigInt(decimals) + (frac.length > 0 && frac.length <= decimals ? BigInt(frac.padEnd(decimals, '0')) : 0n);
  const negative = m[1] === '-' || m[1] === '−';
  if (units === 0n && frac.length === 0) return { ok: false, why: 'not-positive' };
  if (negative) return { ok: false, why: 'not-positive' };
  if (frac.length > decimals) return { ok: false, why: 'too-many-decimals' };
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, why: 'too-large' };
  return { ok: true, units: Number(units) };
}

function problemOf(field: string, why: Exclude<Exact, { ok: true }>['why'], decimalsNote: string): string {
  switch (why) {
    case 'empty':
      return `${field}: type a number.`;
    case 'not-a-number':
      return `${field}: not a number.`;
    case 'not-positive':
      return `${field}: must be above zero.`;
    case 'too-many-decimals':
      return `${field}: ${decimalsNote}.`;
    case 'too-large':
      return `${field}: too large.`;
  }
}

export const QUANTITY_FIELD = 'Quantity';
export const PRICE_FIELD = 'Limit price';
export const STOP_FIELD = 'Stop-loss';

/**
 * The intent the form asks for, or every reason it can't go: each field empty, not a number, zero or negative, or with more decimals than its
 * units hold (quantity to 0.01 contracts, prices to $0.000001); and a long's stop not below its price, or a short's not above it. A long is
 * `bid`, a short `ask`.
 */
export function toPerpsIntent(ticker: string, form: PerpsForm): PerpsIntentCheck {
  const problems: string[] = [];
  if (typeof ticker !== 'string' || ticker === '') problems.push('Pick a market first.');
  const count = exactUnits(form.quantityText, COUNT_DECIMALS);
  const price = exactUnits(form.priceText, PRICE_DECIMALS);
  const stop = exactUnits(form.stopText, PRICE_DECIMALS);
  if (!count.ok) problems.push(problemOf(QUANTITY_FIELD, count.why, 'at most 2 decimals (0.01 contracts)'));
  if (!price.ok) problems.push(problemOf(PRICE_FIELD, price.why, 'at most 6 decimals ($0.000001)'));
  if (!stop.ok) problems.push(problemOf(STOP_FIELD, stop.why, 'at most 6 decimals ($0.000001)'));
  if (price.ok && stop.ok) {
    if (form.side === 'long' && stop.units >= price.units) problems.push(`${STOP_FIELD}: a long's stop must be below its limit price.`);
    if (form.side === 'short' && stop.units <= price.units) problems.push(`${STOP_FIELD}: a short's stop must be above its limit price.`);
  }
  if (problems.length > 0 || !count.ok || !price.ok || !stop.ok) return { ok: false, problems };
  return { ok: true, intent: { ticker, side: form.side === 'long' ? 'bid' : 'ask', count: count.units, price: price.units, stopLossPrice: stop.units } };
}

// ---- the results --------------------------------------------------------------------------------------------------------

/** A take's result in a line. A take placed with nothing filled and nothing resting took nothing, and says so. */
export function perpsTakeText(r: PerpsTicketTakeResult): string {
  switch (r.kind) {
    case 'refused':
      return `Not sent: ${r.reason}`;
    case 'placed':
      if (r.filled === 0 && r.resting === 0) return 'Not filled: nothing was taken';
      return `Placed: ${contractsText(r.filled)} filled, ${contractsText(r.resting)} resting`;
    case 'not-placed':
      return `Not placed: ${r.code}`;
    case 'unknown':
      return 'Unknown whether it was placed: the position says';
    default:
      return 'Unknown whether it was placed: the position says';
  }
}

/** A Close's result in a line. */
export function perpsCloseText(r: PerpsTicketCloseResult): string {
  switch (r.kind) {
    case 'closed':
      return "Closed: improvedbroccoli's position is flat";
    case 'refused':
      return `Close not sent: ${r.reason}`;
    case 'stopped':
      return 'The close stopped before the position was flat';
    case 'unknown':
      return 'Unknown whether the close went: the position says';
    default:
      return 'Unknown whether the close went: the position says';
  }
}

/** By the positions list: it shows every subaccount's position in the market, hand-placed ones included, and a Close acts only on
 * improvedbroccoli's own (decisions 39 and 45). */
export const PERPS_POSITIONS_SCOPE_NOTE = "Every position in this market; Close acts only on improvedbroccoli's own.";

/** A position in a line: signed contracts and its subaccount type ("+1.5 contracts, isolated", "−2 contracts, cross"). */
export function perpsPositionText(p: PerpsTicketPosition): string {
  if (!Number.isSafeInteger(p.position)) return `unknown, ${p.subaccountType}`;
  const sign = p.position > 0 ? '+' : p.position < 0 ? '−' : '';
  return `${sign}${contractsText(Math.abs(p.position))} contracts, ${p.subaccountType}`;
}

/** The positions read: null before the first answer. */
export interface PerpsPositionsRead {
  positions: PerpsTicketPosition[] | null;
  error: string | null;
}

/** What the positions part shows: a line per position that isn't flat, and a note when there are none or the read failed. */
export function perpsPositionsView(read: PerpsPositionsRead | null): { lines: string[]; note: string } {
  if (read === null) return { lines: [], note: 'Reading the position…' };
  if (read.positions === null) return { lines: [], note: `Couldn't read the position${read.error ? `: ${read.error}` : ''}` };
  const lines = read.positions.filter((p) => p.position !== 0).map(perpsPositionText);
  return { lines, note: lines.length === 0 ? 'No position' : '' };
}

/** Take is offered while the form makes an intent and nothing is in flight. */
export function perpsTakeEnabled(check: PerpsIntentCheck, busy: boolean): boolean {
  return check.ok && !busy;
}

/**
 * Close is offered while nothing is in flight and a position shows, or the read failed (the owner's 111a): after a take of unknown outcome a
 * failed read must not hide the Close. The core's Close reads the position fresh, and answers flat when there is nothing to close.
 */
export function perpsCloseEnabled(read: PerpsPositionsRead | null, busy: boolean): boolean {
  if (busy || read === null) return false;
  if (read.positions === null) return true;
  return read.positions.some((p) => p.position !== 0);
}
