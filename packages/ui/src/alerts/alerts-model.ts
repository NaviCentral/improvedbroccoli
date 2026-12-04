/**
 * The page's alerts, pure (docs/screen.md, rules 7 and 8): what raises one, what interrupts, the marks on a tab, and the history's cap.
 * The store (alerts-store.ts) holds the state and reads the sources; this decides.
 */
import type { AccountView } from '@improvedbroccoli/protocol';
import type { FeedInfo } from '../feed-marker';
import { contractsText } from '../money-text';

export type AlertKind = 'position' | 'stale' | 'closing' | 'favorite' | 'detection' | 'priceAlert';

/** Rule 8: a stale feed interrupts (a sound and a taskbar flash); an event closing, a position that moved and a favorite's new status
 *  (Kenning's decision 58) are quiet marks. A detector's hit (decision 55, 173a), and an alert on a drawing or a price (decision 57,
 *  179a), is quiet unless set to interrupt, which its alert says for itself. */
export function interrupts(kind: AlertKind): boolean {
  return kind === 'stale';
}

export interface Alert {
  /** 1, 2, 3 ... in the order raised. */
  id: number;
  kind: AlertKind;
  text: string;
  /** The tab it belongs to; null for a page-wide one (a stale feed) or a position on a market no tab holds. */
  tabId: string | null;
  /** Page-wide: every tab shows its mark. */
  everyTab: boolean;
  interrupt: boolean;
  atMs: number;
}

/** The history keeps this many, newest first. */
export const HISTORY_MAX = 100;

/** The list with `alert` first, cut to HISTORY_MAX (a new array). */
export function pushHistory(history: readonly Alert[], alert: Alert): Alert[] {
  return [alert, ...history].slice(0, HISTORY_MAX);
}

/** An event closing within this long, with something at stake, raises a quiet alert (rule 8). */
export const CLOSING_WITHIN_MS = 15 * 60_000;

/** True when the close time is still ahead and no more than 15 minutes away. */
export function closingSoon(closeTs: number | null, nowMs: number): boolean {
  if (closeTs === null || !Number.isFinite(closeTs)) return false;
  const left = closeTs - nowMs;
  return left > 0 && left <= CLOSING_WITHIN_MS;
}

export function closingText(label: string, closeTs: number, nowMs: number, stake: string): string {
  const minutes = Math.max(1, Math.ceil((closeTs - nowMs) / 60_000));
  return `${label} closes in ${minutes} min with ${stake} at stake`;
}

/**
 * A feed that was running and no longer is: reconnecting, stopped or refused. A feed still connecting, one with no key and one that
 * hasn't spoken are not "going stale" (nothing was lost), so they raise nothing.
 */
export function feedStale(feed: FeedInfo | null): boolean {
  return feed !== null && (feed.state === 'reconnecting' || feed.state === 'stopped' || feed.state === 'auth-failed');
}

// ---- the account's changes -----------------------------------------------------------------------------------------------

/** What the last account view held: each position. Null: not yet read. */
export interface AccountBaseline {
  positions: ReadonlyMap<string, number> | null;
}

export const NO_BASELINE: AccountBaseline = { positions: null };

/** A position that changed (a quiet mark): a fill, a settlement or a change made elsewhere; the view does not say which. */
export interface PositionEvent {
  ticker: string;
  kind: 'position';
  text: string;
}

function positionText(before: number, after: number): string {
  const word = (p: number): string => (p === 0 ? 'none' : `${p > 0 ? 'YES' : 'NO'} ${contractsText(Math.abs(p))}`);
  return `position ${word(before)} to ${word(after)}`;
}

/**
 * What a new account view adds to the last one: a `position` mark for each position that changed. The positions are compared only when
 * the view can read them (a null list keeps what was known), and the first read is the baseline, which raises nothing. One event per ticker.
 */
export function diffAccount(prev: AccountBaseline, view: AccountView): { baseline: AccountBaseline; events: PositionEvent[] } {
  const events: PositionEvent[] = [];
  let positions = prev.positions;
  if (Array.isArray(view.positions)) {
    const next = new Map<string, number>();
    for (const p of view.positions) if (p.position !== 0) next.set(p.ticker, p.position);
    if (prev.positions !== null) {
      for (const ticker of new Set([...prev.positions.keys(), ...next.keys()])) {
        const before = prev.positions.get(ticker) ?? 0;
        const after = next.get(ticker) ?? 0;
        if (before !== after) events.push({ ticker, kind: 'position', text: `${ticker}: ${positionText(before, after)}` });
      }
    }
    positions = next;
  }
  return { baseline: { positions }, events };
}

// ---- the marks -----------------------------------------------------------------------------------------------------------

export interface TabMarks {
  /** ● something happened on this tab since it was last viewed. */
  activity: boolean;
  /** ! an interrupting alert since it was last viewed. */
  interrupt: boolean;
  /** ⚠ the feed is stale (page-wide, for as long as it is). */
  stale: boolean;
}

/** The newest alert ids that touch a tab, and the id it was last viewed at. */
export interface MarkInputs {
  tabActivity: number;
  tabInterrupt: number;
  everyActivity: number;
  everyInterrupt: number;
  viewedAt: number;
  stale: boolean;
}

/** ● and ! stay until the tab is viewed; ⚠ lasts only while the feed is stale. */
export function marksFrom(i: MarkInputs): TabMarks {
  return {
    activity: Math.max(i.tabActivity, i.everyActivity) > i.viewedAt,
    interrupt: Math.max(i.tabInterrupt, i.everyInterrupt) > i.viewedAt,
    stale: i.stale,
  };
}

/** The toolbar button's words. */
export function alertsLabel(unread: number): string {
  return `alerts ${unread}`;
}
