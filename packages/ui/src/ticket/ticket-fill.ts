/**
 * Trading from the ladder and the event grid (a guarded path: the order ticket). A plain click on a price asks for ONE TAB's ticket to be
 * filled with an order that RESTS at that level: a bid buys that side at the bid; an ask buys the other side at the matching price (a 53¢
 * YES ask gives buy NO at 47¢, the NO bid). The click sends nothing: the owner sets the size and presses Send, and the ticket's preview, its
 * guard and every cap and check apply as for a typed order (docs/order-entry.md, "Filled from the ladder or the grid").
 *
 * Every fill is addressed to a tab (docs/screen.md rule 5: each tab has its own ticket, and a ticket never carries a price or size to
 * another market): the store holds one pending fill PER TAB, a later click in that tab replaces it, and a tab never sees, takes or ages
 * another tab's. That market's ticket in that tab reads the fill when it first renders (`peekTicketFill`, which changes nothing, so a render
 * that is retried or thrown away loses nothing) and takes it once when it mounts (`takeTicketFill`), within `TICKET_FILL_MAX_AGE_MS`; an
 * older one is dropped. The fill's age is timed on a monotonic clock (`ticketFillNow`), so a wall clock stepped back or forward between
 * the click and the mount neither drops a fill nor keeps one alive.
 * Units: a side's price in $0.0001 (1 to 9999). Nothing here logs.
 */
import { TICKET_MAX_PRICE } from '@improvedbroccoli/protocol';
import { checkTicker } from '../ticker';
import { centsText } from './ticket-model';

/** What a click asks the ticket for: buy `side` of `ticker` at `price` ($0.0001 units, 1 to 9999: what the buy pays per contract). */
export interface TicketFill {
  ticker: string;
  side: 'yes' | 'no';
  price: number;
}

/** The price cell clicked: a side's best bid or ask. */
export type TicketFillCell = 'yesBid' | 'yesAsk' | 'noBid' | 'noAsk';

/** A fill is taken only this long after the click: a market that has not come up by then is not filled later. */
export const TICKET_FILL_MAX_AGE_MS = 15_000;

const orderPrice = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= TICKET_MAX_PRICE;

/** A fill the ticket can take: a market, YES or NO, and an order's price. */
function wellFormed(fill: unknown): fill is TicketFill {
  if (typeof fill !== 'object' || fill === null) return false;
  const f = fill as Record<string, unknown>;
  return typeof f.ticker === 'string' && f.ticker !== '' && (f.side === 'yes' || f.side === 'no') && orderPrice(f.price);
}

/** Which side a tab's chart, ladder and grid are quoting (the tab's YES or NO view, docs/screen.md). The NO-view mapping below waits for a table that quotes NO prices. */
export type TicketFillView = 'yes' | 'no';

/** The cell as the table in `view` labels it: in the NO view the table quotes the NO side, so its own side's cells are the "yes" names and the other side's the "no" names, swapped. */
const SWAPPED: Record<TicketFillCell, TicketFillCell> = { yesBid: 'noBid', yesAsk: 'noAsk', noBid: 'yesBid', noAsk: 'yesAsk' };

/**
 * The fill a click on `cell` asks for, from the row's best YES bid and ask ($0.0001 units, null for an empty side).
 *
 * `cell` names the price clicked in the words of the side the table QUOTES: `yesBid` and `yesAsk` are the quoted side's own bid and ask,
 * `noBid` and `noAsk` the other side's. In the YES view the quoted side is YES (as always): a YES bid and a NO ask both give buy YES at the
 * YES bid (the NO ask is 100¢ less the YES bid); a NO bid and a YES ask both give buy NO at 100¢ less the YES ask (the NO bid). In the NO
 * view the table quotes NO (its prices are NO prices), so the same cells read the other way round: the quoted side's bid, shown as a NO
 * bid, gives buy NO at that NO price (100¢ less the YES ask); its ask, shown as a NO ask, gives the order that rests there, buy YES at the
 * YES bid (100¢ less that NO ask); the other side's cells likewise. So the order always rests at the price clicked or its equal on the
 * other side, and a price clicked in the NO view is never read as a YES price (the open item of KVoo's D149 point 9).
 * Null when that price is missing or is not an order's price (Kalshi's $0 and $1 placeholders included), or the row has no ticker.
 */
export function ticketFillFor(cell: TicketFillCell, row: { ticker: string; yesBid: number | null; yesAsk: number | null }, view: TicketFillView): TicketFill | null {
  if (typeof row !== 'object' || row === null || typeof row.ticker !== 'string' || row.ticker === '') return null;
  if (view !== 'yes' && view !== 'no') return null;
  const named = view === 'no' ? SWAPPED[cell] : cell;
  switch (named) {
    case 'yesBid':
    case 'noAsk':
      return orderPrice(row.yesBid) ? { ticker: row.ticker, side: 'yes', price: row.yesBid } : null;
    case 'noBid':
    case 'yesAsk':
      return orderPrice(row.yesAsk) ? { ticker: row.ticker, side: 'no', price: TICKET_MAX_PRICE + 1 - row.yesAsk } : null;
    default:
      return null;
  }
}

/**
 * The hover words for a price cell's plain click (prices as the ticket shows cents: 5250 is 52.5¢). Unarmed, the click fills the ticket:
 * "Click: set this tab's ticket to buy YES at 52¢ (sends nothing)". With `armed` (One-click armed, and the click goes to the tab's order
 * rule, fluffyfiesta's decision 29 point 2), the click places that buy at once with the ticket's count: "Click: place buy YES at 52¢ at once, with the
 * ticket's count (One-click)". Only `armed` exactly true says so; anything else is the unarmed words.
 */
export function ticketFillTitle(fill: TicketFill, armed?: boolean): string {
  const buy = `buy ${fill.side === 'yes' ? 'YES' : 'NO'} at ${centsText(fill.price)}`;
  if (armed === true) return `Click: place ${buy} at once, with the ticket's count (One-click)`;
  return `Click: set this tab's ticket to ${buy} (sends nothing)`;
}

/** The clock a fill's age is timed on: milliseconds on a monotonic clock, so it never steps back. Replaceable for tests (`setTicketFillClock`). */
let clock: () => number = () => performance.now();

/** Now on the fill's monotonic clock: the `nowMs` for `peekTicketFill` and `takeTicketFill`. */
export function ticketFillNow(): number {
  return clock();
}

/** Tests only: replaces the clock fills are stamped and aged on; null puts the real one back. */
export function setTicketFillClock(next: (() => number) | null): void {
  clock = next ?? (() => performance.now());
}

interface Recorded {
  fill: TicketFill;
  /** On the fill's monotonic clock (`ticketFillNow`), not a date. */
  atMs: number;
}

/** Each tab's pending fill: the last request for that tab until it is taken or found too old. Nothing is shared between tabs. */
const pending = new Map<string, Recorded>();
/** Each tab's listeners, told after a request for that tab and no other. */
const listeners = new Map<string, Set<() => void>>();

const validTab = (tabId: unknown): tabId is string => typeof tabId === 'string' && tabId !== '';

/**
 * Records `fill` as `tabId`'s pending fill (a later one for that tab replaces it), with the time, and tells that tab's listeners (no other
 * tab's). A fill that is not well formed (no market, a side other than YES or NO, a price that is not an order's), a request with no tab,
 * or a ticker the ticker box would refuse is not recorded and tells no one. The ticker is kept as the box watches it (trimmed, upper
 * case), so the market's ticket finds it.
 */
export function requestTicketFill(fill: TicketFill, tabId: string): void {
  if (!validTab(tabId) || !wellFormed(fill)) return;
  const checked = checkTicker(fill.ticker);
  if (!checked.ok) return;
  // Frozen copy: the caller's object can't change it later.
  pending.set(tabId, Object.freeze({ fill: Object.freeze({ ticker: checked.ticker, side: fill.side, price: fill.price }), atMs: ticketFillNow() }));
  // Every listener of the tab is told, even when one throws; the first error is thrown after.
  let failed = false;
  let error: unknown;
  for (const l of [...(listeners.get(tabId) ?? [])]) {
    try {
      l();
    } catch (e) {
      if (!failed) error = e;
      failed = true;
    }
  }
  if (failed) throw error;
}

/** Called after every request for `tabId`, and for no other tab. Returns the unsubscribe. */
export function subscribeTicketFill(tabId: string, listener: () => void): () => void {
  let set = listeners.get(tabId);
  if (set === undefined) {
    set = new Set();
    listeners.set(tabId, set);
  }
  set.add(listener);
  return () => {
    const own = listeners.get(tabId);
    if (own === undefined) return;
    own.delete(listener);
    if (own.size === 0) listeners.delete(tabId);
  };
}

/** A fill younger than the limit at `nowMs` (a time on the fill's clock): one stamped after `nowMs`, or a `nowMs` that is not a number, is not. */
const fresh = (p: Recorded, nowMs: number): boolean => {
  const age = nowMs - p.atMs;
  return age >= 0 && age < TICKET_FILL_MAX_AGE_MS;
};

/**
 * `tabId`'s pending fill if it is for `ticker` and younger than `TICKET_FILL_MAX_AGE_MS` at `nowMs`, WITHOUT consuming it or changing
 * anything (so it can be read in a render that may be retried). Null otherwise, and always null for a fill that was asked of another tab.
 */
export function peekTicketFill(tabId: string, ticker: string, nowMs: number): TicketFill | null {
  const p = pending.get(tabId);
  if (p === undefined || p.fill.ticker !== ticker || !fresh(p, nowMs)) return null;
  return { ...p.fill };
}

/**
 * `tabId`'s pending fill if it is for `ticker` and younger than `TICKET_FILL_MAX_AGE_MS` at `nowMs`, consumed (a second take gets null).
 * One for another market of the tab is left for that market's ticket. One that is too old, or stamped after `nowMs`, is dropped. Another
 * tab's fill is never seen, taken or dropped here.
 */
export function takeTicketFill(tabId: string, ticker: string, nowMs: number): TicketFill | null {
  const p = pending.get(tabId);
  if (p === undefined) return null;
  if (!fresh(p, nowMs)) {
    pending.delete(tabId);
    return null;
  }
  if (p.fill.ticker !== ticker) return null;
  pending.delete(tabId);
  return { ...p.fill };
}
