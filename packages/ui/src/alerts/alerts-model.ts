/**
 * The page's alerts, pure (docs/screen.md, rules 7 and 8): what raises one, what interrupts, the marks on a tab, and the history's cap.
 * The store (alerts-store.ts) holds the state and reads the sources; this decides.
 */
import type { AccountEndedOrder, AccountView, KillSwitchState, PerpsAlertKind } from '@improvedbroccoli/protocol';
import type { FeedInfo } from '../feed-marker';
import { centsText, contractsText } from '../ticket/ticket-model';

/** `perps`: the core's perps alert (decision 50's 120a and decision 45), a position of the app's outside its subaccount or a close that isn't filling; it interrupts. */
export type AlertKind = 'fill' | 'position' | 'refusal' | 'trip' | 'stale' | 'closing' | 'favorite' | 'perps';

/** Rule 8: fills, refusals, trips and stale feeds interrupt (a sound and a taskbar flash); an event closing, a position that moved with no
 *  fill (a settlement) and a favorite's new status (Kenning's decision 58) are quiet marks. */
export function interrupts(kind: AlertKind): boolean {
  return kind !== 'closing' && kind !== 'position' && kind !== 'favorite';
}

export interface Alert {
  /** 1, 2, 3 ... in the order raised. */
  id: number;
  kind: AlertKind;
  text: string;
  /** The tab it belongs to; null for a page-wide one (a trip, a stale feed) or a fill on a market no tab holds. */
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

/** The cause of the kill switch's press under way, or of its last one, read as this page knows it (anything else: none). */
function causeOf(state: KillSwitchState | null): unknown {
  return typeof state === 'object' && state !== null ? (state.cause as unknown) : undefined;
}

/**
 * A tripped order group (decision 43, 63a's alarm): the kill switch's press under way, or its last one, began at a trip, a `cause` of
 * exactly 'trip' or 'while-closed', whether the press still runs or has ended. An owner's press, a state with no cause and one this page
 * can't read are no trip.
 */
export function tripped(state: KillSwitchState | null): boolean {
  const cause = causeOf(state);
  return cause === 'trip' || cause === 'while-closed';
}

/** The trip alert's words: a trip found at start-up (`cause === 'while-closed'`, Kenning's decision 62) says fills may have caused it while improvedbroccoli was closed. */
export function tripText(state: KillSwitchState | null): string {
  return causeOf(state) === 'while-closed'
    ? 'Fills while improvedbroccoli was closed may have tripped an order group: improvedbroccoli cancelled its resting orders and reset the groups'
    : 'An order group tripped: improvedbroccoli cancelled its resting orders and reset the groups';
}

/** The core's no-id `perps-alert` push (decision 50's 120a and decision 45), if it has the right shape: its word. Anything else is null. */
export function perpsAlertOf(data: unknown): PerpsAlertKind | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as { type?: unknown; id?: unknown; what?: unknown };
  if (d.type !== 'perps-alert' || d.id !== undefined) return null;
  return d.what === 'outside-subaccount' || d.what === 'close-not-filling' ? d.what : null;
}

/** A perps alert's words (decision 50's 120a and decision 45). */
export function perpsAlertText(what: PerpsAlertKind): string {
  return what === 'outside-subaccount'
    ? "A perps position of improvedbroccoli's is outside its subaccount: improvedbroccoli is closing it"
    : "A close isn't filling: improvedbroccoli keeps trying";
}

// ---- the account's changes -----------------------------------------------------------------------------------------------

/**
 * What the last account view held: the keys of the ended orders seen, each position, and the markets with a resting order (improvedbroccoli's or
 * placed elsewhere). Null parts: not yet read.
 */
export interface AccountBaseline {
  seenEnded: ReadonlySet<string> | null;
  positions: ReadonlyMap<string, number> | null;
  resting: ReadonlySet<string> | null;
}

export const NO_BASELINE: AccountBaseline = { seenEnded: null, positions: null, resting: null };

export interface FillEvent {
  ticker: string;
  /**
   * `fill` (interrupts): a new filled ended order, or a position that changed in a market where an order rested (a part fill: an open order
   * carries no filled count). `position` (a quiet mark): a position that changed with neither, a settlement say (Kalshi cancels a market's
   * resting orders when it closes, before it settles).
   */
  kind: 'fill' | 'position';
  text: string;
}

const endedKey = (o: AccountEndedOrder): string => `${o.ticker}|${o.side}|${o.action}|${o.price}|${o.count}|${o.endedAtMs}`;

function filledText(o: AccountEndedOrder): string {
  return `${o.action === 'buy' ? 'Bought' : 'Sold'} ${o.side === 'yes' ? 'YES' : 'NO'} ${contractsText(o.count)} at ${centsText(o.price)}`;
}

function positionText(before: number, after: number): string {
  const word = (p: number): string => (p === 0 ? 'none' : `${p > 0 ? 'YES' : 'NO'} ${contractsText(Math.abs(p))}`);
  return `position ${word(before)} to ${word(after)}`;
}

/**
 * What a new account view adds to the last one: a fill for each ended order with `how: 'filled'` not seen before; for each position that
 * changed with no such order, a fill when an order rested in that market in the last view or this one (a part fill), else a quiet `position`
 * mark (a settlement, say). Ended orders and positions are each compared only when the view can read them (a null list keeps what was known),
 * and the first read of each is the baseline, which raises nothing. At most one event per ticker.
 */
export function diffAccount(prev: AccountBaseline, view: AccountView): { baseline: AccountBaseline; events: FillEvent[] } {
  const events = new Map<string, { texts: string[]; kind: 'fill' | 'position' }>();
  const add = (ticker: string, text: string, kind: 'fill' | 'position'): void => {
    const e = events.get(ticker);
    if (e) {
      e.texts.push(text);
      if (kind === 'fill') e.kind = 'fill';
    } else events.set(ticker, { texts: [text], kind });
  };

  let seenEnded = prev.seenEnded;
  if (Array.isArray(view.ended)) {
    const next = new Set<string>(prev.seenEnded ?? []);
    for (const o of view.ended) {
      const key = endedKey(o);
      if (!next.has(key)) {
        next.add(key);
        if (prev.seenEnded !== null && o.how === 'filled') add(o.ticker, filledText(o), 'fill');
      }
    }
    seenEnded = next;
  }

  // The markets with a resting order: improvedbroccoli's open orders and those placed elsewhere, when both lists can be read.
  let resting = prev.resting;
  if (Array.isArray(view.orders) && Array.isArray(view.elsewhere)) resting = new Set([...view.orders, ...view.elsewhere].map((o) => o.ticker));
  const rested = (ticker: string): boolean => prev.resting?.has(ticker) === true || resting?.has(ticker) === true;

  let positions = prev.positions;
  if (Array.isArray(view.positions)) {
    const next = new Map<string, number>();
    for (const p of view.positions) if (p.position !== 0) next.set(p.ticker, p.position);
    if (prev.positions !== null) {
      for (const ticker of new Set([...prev.positions.keys(), ...next.keys()])) {
        const before = prev.positions.get(ticker) ?? 0;
        const after = next.get(ticker) ?? 0;
        if (before !== after && !events.has(ticker)) add(ticker, positionText(before, after), rested(ticker) ? 'fill' : 'position');
      }
    }
    positions = next;
  }

  return {
    baseline: { seenEnded, positions, resting },
    events: [...events].map(([ticker, e]) => ({ ticker, kind: e.kind, text: `${ticker}: ${e.texts.join('; ')}` })),
  };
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
