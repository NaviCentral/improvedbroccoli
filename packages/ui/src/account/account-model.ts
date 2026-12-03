/**
 * The account-wide orders and positions panel's pure model (step 14), read-only: the window places and cancels nothing (decision 53).
 *
 * The window computes no money. It turns the core's `AccountView` into the panel's rows and plain words, with the page's money formatting.
 * Units: a side's price in $0.0001 (1 to 9999), counts and positions in 0.01 contracts, exposure in $0.000001. Every phrase here is
 * fixed text except a market's ticker, which is shown only when it has the form of a ticker (letters, digits, dots, hyphens, underscores),
 * so nothing else the core might send can ride along. An entry that is not a whole order or position is skipped, never thrown on.
 *
 * Every order is the account's (decision 53): the core lists the newest resting orders and counts them all. Given `eventMarkets` (the
 * page's "This event"), the model keeps only the entries of those markets: the orders and the positions. `accountStakes` says what that
 * slice holds at stake (a resting order), for the tab's rule against replacing a tab with something at stake.
 */
import type { AccountView } from '@improvedbroccoli/protocol';
import { centsText, clockText, contractsText, dollarsDown, dollarsUp } from '../money-text';

export const NOT_READABLE = 'can’t be read right now';

export const ORDERS_TITLE = 'Resting orders';
export const POSITIONS_TITLE = 'Positions';

const ORDERS_NONE = 'No resting orders.';
const POSITIONS_NONE = 'No positions.';

const TICKER_FORM = /^[A-Z0-9][A-Z0-9._-]{0,99}$/;
const ORDER_STATE = /^[a-z][a-z _-]{0,29}$/;
/** The highest price a side can have, in $0.0001 (99.99¢). */
const MAX_PRICE = 9999;

export interface OrderRow {
  /** Kalshi's order id, the row's identity. */
  key: string;
  /** The market's ticker, or "unknown market". */
  market: string;
  /** "Buy YES 45¢ × 2". */
  order: string;
  /** "resting", "open" when the core's word isn't a plain lower-case word. */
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
  orders: Section<OrderRow> & {
    /** "3 more" when more rest than are listed ("3 more not listed" cut to an event: they might be the event's); else null. */
    more: string | null;
  };
  positions: Section<PositionRow>;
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

function ordersSection(list: unknown, total: unknown, keep: Keep, sliced: boolean): AccountModel['orders'] {
  if (!Array.isArray(list)) return { title: ORDERS_TITLE, rows: [], note: NOT_READABLE, more: null };
  const rows: OrderRow[] = [];
  let listed = 0;
  for (const entry of list) {
    const e = rec(entry);
    if (e === null) continue;
    const order = orderText(e.side, e.action, e.price, e.count);
    // An entry with no id is not a whole order, so it is skipped.
    if (order === null || typeof e.orderId !== 'string' || e.orderId === '') continue;
    listed += 1;
    if (keep(e.ticker)) rows.push({ key: e.orderId, market: marketText(e.ticker), order, state: stateText(e.state) });
  }
  const n = isInt(total) && total > 0 ? total : 0;
  // Cut to an event, the orders the core did not list might be the event's: they are said, not hidden.
  const left = n - (sliced ? listed : rows.length);
  const more = left > 0 ? (sliced ? `${left} more not listed` : `${left} more`) : null;
  return { title: ORDERS_TITLE, rows, note: rows.length === 0 && more === null ? ORDERS_NONE : null, more };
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
      orders: { title: ORDERS_TITLE, rows: [], note: null, more: null },
      positions: { title: POSITIONS_TITLE, rows: [], note: null },
      balance: { cash: '—', portfolio: '—', readAtMs: null },
    };
  }
  const clock = clockText(v.readAtMs);
  const keep = keepOf(eventMarkets);
  const sliced = eventMarkets !== undefined;
  return {
    known: true,
    asOf: clock === null ? null : `As of ${clock}`,
    orders: ordersSection(v.orders, v.ordersCount, keep, sliced),
    positions: positionsSection(v.positions, keep),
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
/** The core's count of resting orders is more than it listed: some of the unlisted may rest in the event. */
export const UNLISTED_ORDERS_STAKE = 'resting orders not listed';

/**
 * What the event's markets hold at stake in this view: "a resting order" when one rests there ("resting orders not listed" when more rest
 * than the core listed, so some might). `null` when there is none, and `undefined` when it can't be told (no view yet, or the list can't
 * be read), so a stake already reported is kept, never dropped on a failed read.
 */
export function accountStakes(view: AccountView | undefined, eventMarkets: readonly string[]): string | null | undefined {
  const v = rec(view);
  if (v === null || !Array.isArray(v.orders)) return undefined;
  const keep = keepOf(eventMarkets);
  if (v.orders.map(rec).some((e) => e !== null && keep(e.ticker))) return RESTING_ORDER_STAKE;
  return isInt(v.ordersCount) && v.ordersCount > v.orders.length ? UNLISTED_ORDERS_STAKE : null;
}
