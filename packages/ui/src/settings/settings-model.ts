/** What the settings dialog does with the owner's typing: the bankroll and the Kelly fraction, and the grid's columns. No React. */
import { SETTINGS_LIMITS } from '@improvedbroccoli/protocol';

const MONEY_UNITS_PER_DOLLAR = 1_000_000;

/** The bankroll box's text for the saved value: dollars, or empty for Kalshi's portfolio value. */
export function bankrollText(bankroll: number | null): string {
  return bankroll === null ? '' : String(bankroll / MONEY_UNITS_PER_DOLLAR);
}

/** The typed bankroll in dollars: null for empty (Kalshi's portfolio value), a number of money units, or the problem in words. */
export function parseBankroll(text: string): { ok: true; value: number | null } | { ok: false; problem: string } {
  const t = text.trim().replace(/^\$/, '').replace(/,/g, '');
  if (t === '') return { ok: true, value: null };
  if (!/^\d+(\.\d{1,6})?$/.test(t)) return { ok: false, problem: 'Type dollars, like 2500, or leave it empty.' };
  const value = Math.round(Number(t) * MONEY_UNITS_PER_DOLLAR);
  const { min, max } = SETTINGS_LIMITS.bankroll;
  if (value < min || value > max) return { ok: false, problem: `From $${min / MONEY_UNITS_PER_DOLLAR} to $${(max / MONEY_UNITS_PER_DOLLAR).toLocaleString('en-US')}.` };
  return { ok: true, value };
}

/** The Kelly box's text: the fraction as a percent ("25" for 0.25). */
export const kellyText = (fraction: number): string => String(Math.round(fraction * 10_000) / 100);

/** The typed Kelly share, in percent, as the fraction the core keeps, or the problem in words. */
export function parseKelly(text: string): { ok: true; value: number } | { ok: false; problem: string } {
  const t = text.trim().replace(/%$/, '');
  const { min, max } = SETTINGS_LIMITS.kellyFraction;
  const bad = { ok: false, problem: `From ${min * 100} to ${max * 100} percent.` } as const;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return bad;
  const value = Math.round(Number(t) * 100) / 10_000;
  return value >= min && value <= max ? { ok: true, value } : bad;
}

/** The grid's columns when nothing is saved (the owner, 2026-12-02): the grid lives in the side panel, so it starts narrow. The rest are a tick away. */
export const DEFAULT_GRID_COLUMNS: readonly string[] = ['outcome', 'bid', 'ask', 'last'];

/** The columns shown for a saved list, in the order of `all`: null is the default set. The outcome column is always on. */
export function shownColumns(saved: readonly string[] | null, all: readonly string[]): ReadonlySet<string> {
  const chosen = saved ?? DEFAULT_GRID_COLUMNS;
  return new Set(all.filter((id) => id === 'outcome' || chosen.includes(id)));
}

/** The list to save after one column is ticked or cleared: null when the default set is on again. */
export function toggledColumns(saved: readonly string[] | null, all: readonly string[], id: string, on: boolean): string[] | null {
  const next = new Set(shownColumns(saved, all));
  if (on) next.add(id);
  else next.delete(id);
  next.add('outcome');
  const list = all.filter((c) => next.has(c));
  const byDefault = [...shownColumns(null, all)];
  return list.length === byDefault.length && list.every((c, i) => c === byDefault[i]) ? null : list;
}
