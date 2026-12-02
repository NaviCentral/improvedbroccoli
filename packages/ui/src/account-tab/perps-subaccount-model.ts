/**
 * The Account tab's perps subaccount section, as pure functions (decision 50, 118a): the amount typed, parsed exactly into cents (no floating
 * point), what refuses it, the balances' lines and the result line of a move. The component draws what `perpsSubaccountScreen` returns.
 *
 * Money from the core is in $0.000001 units (the margin reads'); an amount typed is in cents. One cent is 10,000 units.
 */
import { PERPS_TRANSFER_MAX_CENTS, type PerpsSubaccountView, type PerpsTransferResult } from '@improvedbroccoli/protocol';

export type PerpsMoveDirection = 'in' | 'out';

/** A read of the section's view: the view, or a fixed error word. */
export interface PerpsSubaccountRead {
  view: PerpsSubaccountView | null;
  error: string | null;
}

/** One cent in the core's $0.000001 units. */
export const UNITS_PER_CENT = 10_000;

export const MAKE_SUBACCOUNT_FIRST_TEXT = 'Make the perps subaccount first (Keys, above: Make perps subaccount)';

/** The key status has the subaccount's number but the core's read says none: the core hasn't taken it yet (main tells the page first). */
export const CORE_NOT_TAKEN_TEXT = "The core hasn't taken the subaccount's number yet: press Refresh";

/** The amount typed, in cents, or what is wrong with it. */
export type ParsedAmount = { ok: true; cents: number } | { ok: false; problem: string };

/** Formats a whole number of cents as dollars, e.g. 1050 → "$10.50". */
export function centsText(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Formats $0.000001 units as dollars: two decimals, more only where the units have them, e.g. 1_500_000 → "$1.50", 1_234_567 → "$1.234567". */
export function unitsText(units: number): string {
  const sign = units < 0 ? '-' : '';
  const abs = Math.abs(units);
  let frac = String(abs % 1_000_000).padStart(6, '0');
  while (frac.length > 2 && frac.endsWith('0')) frac = frac.slice(0, -1);
  return `${sign}$${Math.floor(abs / 1_000_000)}.${frac}`;
}

/**
 * Parses an amount in dollars ("12", "12.5", "12.50", "$12.50") exactly into cents, by its digits. Refuses empty, not a number, negative,
 * zero, more than 2 decimals, and more than $100 (`PERPS_TRANSFER_MAX_CENTS`).
 */
export function parseAmount(text: string): ParsedAmount {
  const t = text.trim().replace(/^\$/, '').trim();
  if (t === '') return { ok: false, problem: 'Type an amount in dollars.' };
  if (/^-/.test(t)) return { ok: false, problem: 'The amount must be more than $0.' };
  const m = /^(\d*)(?:\.(\d*))?$/.exec(t);
  if (m === null || (m[1] === '' && (m[2] ?? '') === '')) return { ok: false, problem: 'Not an amount: type dollars, e.g. 25 or 25.50.' };
  const frac = m[2] ?? '';
  if (frac.length > 2) return { ok: false, problem: 'At most 2 decimals (whole cents).' };
  const whole = (m[1] ?? '').replace(/^0+/, '');
  // More than 3 whole digits is over $100 whatever they are; the rest stays well inside a safe integer.
  if (whole.length > 3) return { ok: false, problem: `At most ${centsText(PERPS_TRANSFER_MAX_CENTS)} in one move.` };
  const cents = Number(whole === '' ? '0' : whole) * 100 + Number(frac.padEnd(2, '0'));
  if (cents === 0) return { ok: false, problem: 'The amount must be more than $0.' };
  if (cents > PERPS_TRANSFER_MAX_CENTS) return { ok: false, problem: `At most ${centsText(PERPS_TRANSFER_MAX_CENTS)} in one move.` };
  return { ok: true, cents };
}

/**
 * The amount for a move in that direction, or what refuses it. A move in may not take the subaccount over its cap: with its balance unread
 * it is refused, since the room can't be told.
 */
export function moveAmount(text: string, direction: PerpsMoveDirection, view: PerpsSubaccountView | null): ParsedAmount {
  const parsed = parseAmount(text);
  if (!parsed.ok || direction === 'out') return parsed;
  if (view === null || view.balance === null) return { ok: false, problem: "The subaccount's balance isn't read: press Refresh first." };
  const room = view.cap - view.balance;
  if (parsed.cents * UNITS_PER_CENT > room) {
    const roomCents = Math.max(0, Math.floor(room / UNITS_PER_CENT));
    return { ok: false, problem: `Over the cap: the subaccount can take at most ${centsText(roomCents)} more (cap ${unitsText(view.cap)}).` };
  }
  return parsed;
}

/** The core's and the client's fixed reason words, in plain words. Any other word (Kalshi's code) is shown as it is. */
const REASON_TEXT: Record<string, string> = {
  'no-connection': 'no connection to the core',
  'core-error': 'the core refused the request',
  'not-available': 'moves are not available',
  'busy-orders': 'too many requests at once; try again shortly',
  invalid: 'the request was invalid',
  'over-cap': 'the subaccount would hold more than $100',
  'balance-unreadable': "the subaccount's balance couldn't be read; nothing moved",
  'permission-denied': "Kalshi refused it (around a settlement or funding run, or the key's scope); nothing moved",
  'position-open': 'a position is open in the subaccount; close it before moving cash in',
  'no-subaccount': "the core doesn't have the perps subaccount's number",
  'no-money-key': 'no key that may move cash is held',
  unavailable: 'moves are not available in this run',
  synthetic: 'this run is simulated; nothing goes to Kalshi',
};

/** The result line of a move: fixed texts per result kind. */
export function moveResultText(direction: PerpsMoveDirection, cents: number, result: PerpsTransferResult): { text: string; failed: boolean } {
  if (result.kind === 'moved') {
    const where = direction === 'in' ? 'from the perps primary into the subaccount' : 'from the subaccount out to the perps primary';
    return { text: `Moved ${centsText(cents)} ${where}.`, failed: false };
  }
  if (result.kind === 'refused') return { text: `Not moved: ${REASON_TEXT[result.reason] ?? result.reason}.`, failed: true };
  return { text: "Whether the move went isn't known. Check the balances (Refresh) before moving again.", failed: true };
}

/** What the section holds: the controller's state. */
export interface PerpsSubaccountState {
  /** The last read's answer; null before the first. */
  read: PerpsSubaccountRead | null;
  /** A read is out. */
  reading: boolean;
  /** A move is in flight, and which. */
  moving: PerpsMoveDirection | null;
  /** The amount as typed. */
  amountText: string;
  /** The last move's result line, or null for none yet. */
  result: { text: string; failed: boolean } | null;
  /** The key status's subaccount number (the key panel's), or null while it has none. */
  keySubaccount: number | null;
}

export const INITIAL_PERPS_SUBACCOUNT_STATE: PerpsSubaccountState = { read: null, reading: false, moving: null, amountText: '', result: null, keySubaccount: null };

/** The key status has a subaccount number, yet the read view says none: the core hasn't taken the number yet. */
export function coreBehindKeyStatus(state: Pick<PerpsSubaccountState, 'read' | 'keySubaccount'>): boolean {
  return state.keySubaccount !== null && state.read?.view != null && state.read.view.subaccount === null;
}

/** What the component draws. */
export interface PerpsSubaccountScreen {
  /**
   * A line in place of the balances: reading, the read's error, the subaccount still to make, or (the key status having its number) the core
   * not having taken it yet; null when the balances show.
   */
  notice: string | null;
  /** The balances' lines, when a view with a subaccount is read. */
  lines: { label: string; text: string }[] | null;
  /** The move's form is offered: a subaccount is read. */
  showMove: boolean;
  /** What's wrong with the amount, once something is typed (the move in's refusal, else the move out's). */
  amountProblem: string | null;
  moveInEnabled: boolean;
  moveOutEnabled: boolean;
  refreshEnabled: boolean;
  /** The amount field is enabled. */
  amountEnabled: boolean;
  /** "Moving…" while a move is in flight, else the last result. */
  result: { text: string; failed: boolean } | null;
}

/** Decides every text and state of the section from the controller's state. */
export function perpsSubaccountScreen(state: PerpsSubaccountState): PerpsSubaccountScreen {
  const view = state.read?.view ?? null;
  const made = view !== null && view.subaccount !== null;
  let notice: string | null = null;
  if (state.read === null) notice = 'Reading the perps subaccount…';
  else if (view === null) notice = `The perps subaccount couldn't be read (${state.read.error ?? 'no answer'}). Press Refresh.`;
  else if (!made) notice = coreBehindKeyStatus(state) ? CORE_NOT_TAKEN_TEXT : MAKE_SUBACCOUNT_FIRST_TEXT;

  const lines = made
    ? [
        { label: `Subaccount ${view.subaccount}`, text: view.balance === null ? 'not read' : unitsText(view.balance) },
        { label: 'Perps primary', text: view.primaryBalance === null ? 'not read' : unitsText(view.primaryBalance) },
        { label: 'Cap in the subaccount', text: unitsText(view.cap) },
      ]
    : null;

  const free = state.moving === null && !state.reading;
  const moveIn = moveAmount(state.amountText, 'in', view);
  const moveOut = moveAmount(state.amountText, 'out', view);
  const typed = state.amountText.trim() !== '';
  const amountProblem = !made || !typed ? null : !moveIn.ok ? moveIn.problem : !moveOut.ok ? moveOut.problem : null;

  return {
    notice,
    lines,
    showMove: made,
    amountProblem,
    moveInEnabled: made && free && moveIn.ok,
    moveOutEnabled: made && free && moveOut.ok,
    refreshEnabled: free,
    amountEnabled: made && state.moving === null,
    result: state.moving !== null ? { text: state.moving === 'in' ? 'Moving in…' : 'Moving out…', failed: false } : state.result,
  };
}
