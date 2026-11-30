/** The check against Kalshi's file's words (the records phase's step 4): the Records section's result block, from the core's `RecordsCheck`. */
import type { RecordsCheck, RecordsCheckLot } from '@improvedbroccoli/protocol';
import { dollarsText } from './year-model';

const count = (n: number): string => n.toLocaleString('en-US');
const rows = (n: number): string => `${count(n)} ${n === 1 ? 'row' : 'rows'}`;

export const CHECK_BUTTON_LABEL = "Check against Kalshi's file…";
export const CHECK_NEEDS_APP = 'Checking needs the desktop app.';
export const EVERY_LOT_MATCHED = 'Every lot matched.';
export const checkingLine = (name: string): string => `Checking ${name}…`;
export const cantCheckLine = (message: string): string => `The check couldn't run: ${message}`;

/** The file's line: its rows for the year and how far it goes, then what isn't compared. */
export function fileLine(name: string, c: RecordsCheck): string {
  if (c.through === null) return `${name}: no rows for ${c.year}.`;
  const other = c.otherYears > 0 ? ` ${rows(c.otherYears)} of other years ${c.otherYears === 1 ? "isn't" : "aren't"} compared.` : '';
  const after = c.afterFile > 0 ? ` ${count(c.afterFile)} of improvedbroccoli's lots closed after ${c.through} ${c.afterFile === 1 ? "isn't" : "aren't"} compared.` : '';
  return `${name}: ${rows(c.rows)} for ${c.year}, through ${c.through}.${other}${after}`;
}

export const countsLine = (c: RecordsCheck): string =>
  `Matched ${count(c.matched)} · different ${count(c.different)} · only Kalshi's ${count(c.onlyKalshi)} · only improvedbroccoli's ${count(c.onlyImprovedbroccoli)}`;

export const verdictLine = (agree: boolean): string => (agree ? 'The totals agree within $0.01.' : 'The totals differ by more than $0.01.');

export const checkCreditsLine = (c: RecordsCheck): string => {
  const short = c.creditsUnreadable > 0 ? ` ${count(c.creditsUnreadable)} credit ${c.creditsUnreadable === 1 ? "record couldn't" : "records couldn't"} be read, so this may be short.` : '';
  return `With ${c.year}'s credits to ${c.through ?? ''} (${dollarsText(c.credits)}), Kalshi's Tax Info page should show ${dollarsText(c.kalshiWithCredits)} with fees.${short}`;
};

/**
 * A subtrader ID as shown: the first 8 and the last 4 characters ("d8c20a79…3f1c"), since one account's subaccounts can share the first 8
 * (the owner's first check, 2026-11-25); the whole ID is on hover.
 */
export const shortSubtrader = (id: string): string => (id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

/** One of Kalshi's subtraders: its short ID, its rows and the subaccounts its rows matched. */
export function subtraderLine(s: RecordsCheck['subtraders'][number]): string {
  const ids = s.subaccounts.map(String);
  const matched = ids.length === 0 ? 'no lot' : ids.length === 1 ? `subaccount ${ids[0]}` : `subaccounts ${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
  return `Kalshi's subtrader ${shortSubtrader(s.id)}: ${rows(s.rows)}, matched to ${matched}.`;
}

export const unreadableSummary = (n: number): string => `${count(n)} ${n === 1 ? 'row' : 'rows'} couldn't be compared`;
export const lotsSummary = (n: number): string => `${count(n)} ${n === 1 ? 'lot needs' : 'lots need'} a look`;

const LOT_LABEL = { different: 'Different', 'only-kalshi': "Only Kalshi's", 'only-improvedbroccoli': "Only improvedbroccoli's" } as const;

/** A lot that needs a look: its label, market, side, count and times, then what differs. */
export const lotLine = (l: RecordsCheckLot): string =>
  `${LOT_LABEL[l.status]} · ${l.market} ${l.side.toUpperCase()} ${l.count} · opened ${l.opened} · closed ${l.closed}${l.what ? `: ${l.what}` : ''}`;
