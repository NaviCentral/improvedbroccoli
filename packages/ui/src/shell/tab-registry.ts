/**
 * What each event tab reports to the page: what it holds at stake (docs/screen.md, rule 4) and its summary for the tab strip (rule 7).
 * A pure store, keyed by tab id, with one hook to re-render on a change. The sections of a tab write; the shell, the alerts and the
 * workspace model's `atStake` read.
 */
import { useSyncExternalStore } from 'react';

/** The account panel's parts (an order whose outcome is unknown, the resting orders) and the event tab's position. */
export type StakePart = 'unknown-order' | 'orders' | 'position';
/** The order stakes are named in: the first one held is what the page says. */
const STAKE_ORDER: StakePart[] = ['unknown-order', 'orders', 'position'];

export interface TabSummary {
  /** Whole contracts held of YES, and of NO, across the event's markets (never netted: both can be held); null when not known. */
  yes: number | null;
  no: number | null;
  pnlMicro: number | null;
  stale: boolean;
}

/** The words a tab's label is made of: its event's title and the label (Kalshi's yes sub-title) of each of its markets. */
export interface TabName {
  title: string | null;
  labels: Record<string, string>;
}

const names = new Map<string, TabName>();
const stakes = new Map<string, Map<StakePart, string>>();
const summaries = new Map<string, TabSummary>();
const listeners = new Set<() => void>();
let version = 0;

function changed(): void {
  version += 1;
  for (const l of [...listeners]) l();
}

/** A section of a tab says what it holds at stake (null when nothing). */
export function reportStake(tabId: string, part: StakePart, what: string | null): void {
  const parts = stakes.get(tabId);
  if (what === null) {
    if (!parts?.has(part)) return;
    parts.delete(part);
    if (parts.size === 0) stakes.delete(tabId);
    changed();
    return;
  }
  if (parts?.get(part) === what) return;
  if (parts) parts.set(part, what);
  else stakes.set(tabId, new Map([[part, what]]));
  changed();
}

/** The first non-null part's text (unknown-order, orders, position), or null when nothing is at stake. */
export function stakeOf(tabId: string): string | null {
  const parts = stakes.get(tabId);
  if (!parts) return null;
  for (const p of STAKE_ORDER) {
    const what = parts.get(p);
    if (what !== undefined) return what;
  }
  return null;
}

export function reportSummary(tabId: string, s: TabSummary): void {
  const old = summaries.get(tabId);
  if (old && old.yes === s.yes && old.no === s.no && old.pnlMicro === s.pnlMicro && old.stale === s.stale) return;
  summaries.set(tabId, { yes: s.yes, no: s.no, pnlMicro: s.pnlMicro, stale: s.stale });
  changed();
}

/** The event tab says its event's title and its markets' labels, for its label in the strip (display only); a repeat changes nothing. */
export function reportTabName(tabId: string, title: string | null, markets: readonly { ticker: string; label: string }[]): void {
  const old = names.get(tabId);
  const same = old && old.title === title && Object.keys(old.labels).length === markets.length && markets.every((m) => old.labels[m.ticker] === m.label);
  if (same) return;
  names.set(tabId, { title, labels: Object.fromEntries(markets.map((m) => [m.ticker, m.label])) });
  changed();
}

export function tabNameOf(tabId: string): TabName | undefined {
  return names.get(tabId);
}

export function summaryOf(tabId: string): TabSummary | undefined {
  return summaries.get(tabId);
}

/** On close: the tab's stakes and summary go. */
export function forgetTab(tabId: string): void {
  const hadStake = stakes.delete(tabId);
  const hadSummary = summaries.delete(tabId);
  const hadName = names.delete(tabId);
  if (hadStake || hadSummary || hadName) changed();
}

export function subscribeTabs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A version number that changes on any report, so a component re-renders. */
export function useTabRegistry(): number {
  return useSyncExternalStore(subscribeTabs, () => version, () => version);
}
