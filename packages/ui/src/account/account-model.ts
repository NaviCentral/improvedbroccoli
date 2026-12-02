/**
 * The account-wide orders and positions panel's pure model (step 14), read-only: the window places and cancels nothing (decision 53).
 *
 * The window computes no money. It turns the core's `AccountView` into the panel's rows and plain words, with the page's money formatting.
 * Units: a side's price in $0.0001 (1 to 9999), counts and positions in 0.01 contracts, exposure in $0.000001. Every phrase here is
 * fixed text except a market's ticker, which is shown only when it has the form of a ticker (letters, digits, dots, hyphens, underscores),
 * so nothing else the core might send can ride along. An entry that is not a whole order or position is skipped, never thrown on.
 *
 * Given `eventMarkets` (the page's "This event"), the model keeps only the entries of those markets: the orders, the orders placed
 * elsewhere, the positions and today's ended orders. `accountStakes` says what that slice holds at stake (a resting order, an order whose
 * outcome is unknown), for the tab's rule against replacing a tab with something at stake.
 */
import type { AccountView } from '@improvedbroccoli/protocol';
import { centsText, clockText, contractsText, dollarsDown, dollarsUp } from '../money-text';

export const NOT_READABLE = 'can’t be read right now';

export const ORDERS_TITLE = 'improvedbroccoli’s orders';
export const ELSEWHERE_TITLE = 'Orders placed elsewhere (cancel them on Kalshi’s site)';
export const POSITIONS_TITLE = 'Positions';
export const ENDED_TITLE = 'Ended today';

const ORDERS_NONE = 'No open orders from improvedbroccoli.';
const ELSEWHERE_NONE = 'None placed elsewhere.';
const POSITIONS_NONE = 'No positions.';
const ENDED_NONE = 'None ended today.';

const TICKER_FORM = /^[A-Z0-9][A-Z0-9._-]{0,99}$/;
const ORDER_STATE = /^[a-z][a-z _-]{0,29}$/;
/** The highest price a side can have, in $0.0001 (99.99¢). */
const MAX_PRICE = 9999;

export interface OrderRow {
  /** The order's key, the row's identity. */
  key: string;
  /** The market's ticker, or "unknown market". */
  market: string;
  /** "Buy YES 45¢ × 2". */
  order: string;
  /** "resting", "open" when the core's word isn't a plain lower-case word. */
  state: string;
}

export interface ElsewhereRow {
  market: string;
  order: string;
  state: string;
}

export interface PositionRow {
  /** The ticker Open hands the ticker box; null when it is not a ticker (no Open then). */
  ticker: string | null;
  market: string;
  /** "YES 3", "NO 2", "YES 1.5". */
  position: string;
  /** "Cost $4.20" when the core knows the cost basis, else null. */
  cost: string | null;
  /** The signed position in 0.01 contracts (YES positive), for the table's marks. */
  signed: number;
  /** "$4.20" (the cost basis alone, for the table's Cost column), or null. */
  costText: string | null;
  /** The cost basis in $0.000001, or null when the core doesn't know it. */
  costMicro: number | null;
}

export interface EndedRow {
  /** The local "HH:MM" the order ended, or "time unknown". */
  time: string;
  market: string;
  order: string;
  /** "Filled", "Cancelled by improvedbroccoli" or "Cancelled". */
  how: string;
}

/** A list's rows, or why there are none: `note` is "can't be read right now" for an unreadable list and the short "none" line for an empty one. */
export interface Section<T> {
  title: string;
  rows: T[];
  note: string | null;
}

export interface AccountModel {
  /** False before the first view arrives: the panel says it is reading, never "none". */
  known: boolean;
  /** "As of HH:MM" for the view's read, or null. */
  asOf: string | null;
  orders: Section<OrderRow>;
  elsewhere: Section<ElsewhereRow> & {
    /** "3 more" when more rest than are listed; else null. */
    more: string | null;
  };
  positions: Section<PositionRow>;
  ended: Section<EndedRow>;
  /** Kalshi's cash and portfolio value as dollars ("—" when the core has no good read), and when the read was made (Unix ms, null when none). */
  balance: { cash: string; portfolio: string; readAtMs: number | null };
}

/** How old a read is, in words: "read just now", "read 12 s ago", "read 3 min ago", "read 2 h ago"; null when there was no read. */
export function ageText(readAtMs: number | null, nowMs: number): string | null {
  if (readAtMs === null || !Number.isFinite(nowMs)) return null;
  const s = Math.max(0, Math.floor((nowMs - readAtMs) / 1000));
  if (s < 5) return 'read just now';
  if (s < 60) return `read ${s} s ago`;
  const m = Math.floor(s / 60);
  return m < 60 ? `read ${m} min ago` : `read ${Math.floor(m / 60)} h ago`;
}

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

/** A ticker for display, or null when it isn't one. */
function tickerOf(t: unknown): string | null {
  return typeof t === 'string' && TICKER_FORM.test(t) ? t : null;
}

const marketText = (t: unknown): string => tickerOf(t) ?? 'unknown market';

/** "Buy YES 45¢ × 2", or null for an entry that is not a whole order. Price in $0.0001, count in 0.01 contracts. */
function orderText(side: unknown, action: unknown, price: unknown, count: unknown): string | null {
  if (side !== 'yes' && side !== 'no') return null;
  if (action !== 'buy' && action !== 'sell') return null;
  if (!isInt(price) || price < 1 || price > MAX_PRICE) return null;
  if (!isInt(count) || count < 0) return null;
  return `${action === 'buy' ? 'Buy' : 'Sell'} ${side === 'yes' ? 'YES' : 'NO'} ${centsText(price)} × ${contractsText(count)}`;
}

const stateText = (s: unknown): string => (typeof s === 'string' && ORDER_STATE.test(s) ? s : 'open');

const rec = (o: unknown): Record<string, unknown> | null => (typeof o === 'object' && o !== null ? (o as Record<string, unknown>) : null);

/** Which tickers a model keeps: all of them, or only those of the event's markets. */
type Keep = (ticker: unknown) => boolean;
const KEEP_ALL: Keep = () => true;
const keepOf = (eventMarkets: readonly string[] | undefined): Keep => {
  if (eventMarkets === undefined) return KEEP_ALL;
  const set = new Set(eventMarkets);
  return (t) => typeof t === 'string' && set.has(t);
};

function ordersSection(list: unknown, keep: Keep): Section<OrderRow> {
  if (!Array.isArray(list)) return { title: ORDERS_TITLE, rows: [], note: NOT_READABLE };
  const rows: OrderRow[] = [];
  for (const entry of list) {
    const e = rec(entry);
    if (e === null || !keep(e.ticker)) continue;
    const order = orderText(e.side, e.action, e.price, e.count);
    // An entry with no key is not a whole order, so it is skipped.
    if (order === null || typeof e.orderKey !== 'string' || e.orderKey === '') continue;
    rows.push({ key: e.orderKey, market: marketText(e.ticker), order, state: stateText(e.state) });
  }
  return { title: ORDERS_TITLE, rows, note: rows.length === 0 ? ORDERS_NONE : null };
}

function elsewhereSection(list: unknown, total: unknown, keep: Keep, sliced: boolean): AccountModel['elsewhere'] {
  if (!Array.isArray(list)) return { title: ELSEWHERE_TITLE, rows: [], note: NOT_READABLE, more: null };
  const rows: ElsewhereRow[] = [];
  let listed = 0;
  for (const entry of list) {
    const e = rec(entry);
    if (e === null) continue;
    const order = orderText(e.side, e.action, e.price, e.count);
    if (order === null) continue;
    listed += 1;
    if (keep(e.ticker)) rows.push({ market: marketText(e.ticker), order, state: stateText(e.state) });
  }
  const n = isInt(total) && total > 0 ? total : 0;
  // Cut to an event, the orders the core did not list might be the event's: they are said, not hidden.
  const left = n - (sliced ? listed : rows.length);
  const more = left > 0 ? (sliced ? `${left} more not listed` : `${left} more`) : null;
  return { title: ELSEWHERE_TITLE, rows, note: rows.length === 0 && more === null ? ELSEWHERE_NONE : null, more };
}

/** "YES 3" for a positive position, "NO 2" for a negative one, whole and fractional contracts as they are; null for a flat or unreadable entry. */
function positionText(position: unknown): string | null {
  if (!isInt(position) || position === 0) return null;
  return `${position > 0 ? 'YES' : 'NO'} ${contractsText(Math.abs(position))}`;
}

function positionsSection(list: unknown, keep: Keep): Section<PositionRow> {
  if (!Array.isArray(list)) return { title: POSITIONS_TITLE, rows: [], note: NOT_READABLE };
  const rows: PositionRow[] = [];
  for (const entry of list) {
    const e = rec(entry);
    if (e === null || !keep(e.ticker)) continue;
    const position = positionText(e.position);
    if (position === null) continue;
    const known = isInt(e.marketExposure) && e.marketExposure >= 0;
    const costMicro = known ? (e.marketExposure as number) : null;
    rows.push({
      ticker: tickerOf(e.ticker),
      market: marketText(e.ticker),
      position,
      cost: costMicro === null ? null : `Cost ${dollarsUp(costMicro)}`,
      signed: e.position as number,
      costText: costMicro === null ? null : dollarsUp(costMicro),
      costMicro,
    });
  }
  return { title: POSITIONS_TITLE, rows, note: rows.length === 0 ? POSITIONS_NONE : null };
}

const HOW: Readonly<Record<string, string>> = { filled: 'Filled', 'canceled-by-improvedbroccoli': 'Cancelled by improvedbroccoli', canceled: 'Cancelled' };

function endedSection(list: unknown, keep: Keep): Section<EndedRow> {
  if (!Array.isArray(list)) return { title: ENDED_TITLE, rows: [], note: NOT_READABLE };
  const rows: EndedRow[] = [];
  for (const entry of list) {
    const e = rec(entry);
    if (e === null || !keep(e.ticker)) continue;
    const order = orderText(e.side, e.action, e.price, e.count);
    if (order === null || typeof e.how !== 'string' || !Object.hasOwn(HOW, e.how)) continue;
    rows.push({ time: clockText(e.endedAtMs) ?? 'time unknown', market: marketText(e.ticker), order, how: HOW[e.how] as string });
  }
  return { title: ENDED_TITLE, rows, note: rows.length === 0 ? ENDED_NONE : null };
}

/**
 * The whole panel's rows and texts from the core's view; with `eventMarkets`, only those markets' entries. No view yet (`undefined`) is
 * "not known yet": every list reads as not read, none as empty.
 */
export function accountModel(view: AccountView | undefined, eventMarkets?: readonly string[]): AccountModel {
  const v = rec(view);
  if (v === null) {
    return {
      known: false,
      asOf: null,
      orders: { title: ORDERS_TITLE, rows: [], note: null },
      elsewhere: { title: ELSEWHERE_TITLE, rows: [], note: null, more: null },
      positions: { title: POSITIONS_TITLE, rows: [], note: null },
      ended: { title: ENDED_TITLE, rows: [], note: null },
      balance: { cash: '—', portfolio: '—', readAtMs: null },
    };
  }
  const clock = clockText(v.readAtMs);
  const keep = keepOf(eventMarkets);
  const sliced = eventMarkets !== undefined;
  return {
    known: true,
    asOf: clock === null ? null : `As of ${clock}`,
    orders: ordersSection(v.orders, keep),
    elsewhere: elsewhereSection(v.elsewhere, v.elsewhereCount, keep, sliced),
    positions: positionsSection(v.positions, keep),
    ended: endedSection(v.ended, keep),
    balance: balanceOf(v.balance),
  };
}

/** Cash and portfolio value, each rounded down (never more than there is); both "—" without a whole good read. */
function balanceOf(b: unknown): AccountModel['balance'] {
  const x = rec(b);
  if (x === null || !isInt(x.cashMicro) || !isInt(x.portfolioMicro)) return { cash: '—', portfolio: '—', readAtMs: null };
  return { cash: dollarsDown(x.cashMicro), portfolio: dollarsDown(x.portfolioMicro), readAtMs: isInt(x.readAtMs) ? x.readAtMs : null };
}

export const RESTING_ORDER_STAKE = 'a resting order';
export const UNKNOWN_ORDER_STAKE = 'an order whose outcome is unknown';
/** The core's count of orders placed elsewhere is more than it listed: some of the unlisted may rest in the event. */
export const ELSEWHERE_ORDERS_STAKE = 'orders placed elsewhere';

/**
 * What the event's markets hold at stake in this view: `orders` is "a resting order" when improvedbroccoli has an open order there (or one placed
 * elsewhere rests there; "orders placed elsewhere" when more were placed elsewhere than the core listed, so some might), `unknown` "an order whose outcome is unknown" when one of improvedbroccoli's orders is in the `unknown` state. A part is
 * `null` when there is none, and `undefined` when it can't be told (no view yet, or the list can't be read), so a stake already
 * reported is kept, never dropped on a failed read.
 */
export function accountStakes(
  view: AccountView | undefined,
  eventMarkets: readonly string[],
): { orders: string | null | undefined; unknown: string | null | undefined } {
  const v = rec(view);
  if (v === null) return { orders: undefined, unknown: undefined };
  const keep = keepOf(eventMarkets);
  const mine = Array.isArray(v.orders) ? v.orders.map(rec).filter((e) => e !== null && keep(e.ticker)) : undefined;
  const others = Array.isArray(v.elsewhere) ? v.elsewhere.map(rec).filter((e) => e !== null && keep(e.ticker)) : undefined;
  const unknown = mine === undefined ? undefined : mine.some((e) => e?.state === 'unknown') ? UNKNOWN_ORDER_STAKE : null;
  if (mine === undefined) return { orders: undefined, unknown };
  const resting = mine.some((e) => e?.state !== 'unknown') || (others?.length ?? 0) > 0;
  // An unreadable "elsewhere" list can't clear a stake, only a readable one can.
  const unlisted = Array.isArray(v.elsewhere) && isInt(v.elsewhereCount) && v.elsewhereCount > v.elsewhere.length;
  return { orders: resting ? RESTING_ORDER_STAKE : unlisted ? ELSEWHERE_ORDERS_STAKE : others === undefined ? undefined : null, unknown };
}
