/**
 * The account-wide orders and positions panel's pure model (step 14), read-only: the window places and cancels nothing (decision 53).
 *
 * The window computes no money. It turns the core's `AccountView` into the panel's rows and plain words, with the page's money formatting.
 * Units: a side's price in $0.0001 (1 to 9999), counts and positions in 0.01 contracts, exposure in $0.000001. Every phrase here is
 * fixed text except a market's ticker, which is shown only when it has the form of a ticker (letters, digits, dots, hyphens, underscores),
 * so nothing else the core might send can ride along. An entry that is not a whole order or position is skipped, never thrown on.
 *
 * The perps account is shown too (the chart-first window's step 3b): Kalshi's margin account, every subaccount's positions (long or short,
 * the entry price per contract and the P&L Kalshi marks them at), its resting orders (in the one "Resting orders" list, after the event
 * account's: "Buy 0.05 at $9.40", what rests and the price per contract) and its equity, beside the event account's cash and portfolio value.
 *
 * Every order is the account's (decision 53): the core lists the newest resting orders and counts them all. `accountStakes` says what
 * an event's markets hold at stake (a resting order), for the tab's rule against replacing a tab with something at stake. `marketsFirst`
 * puts the active tab's markets' rows first, for the side panel's Account section.
 */
import type { AccountView } from '@improvedbroccoli/protocol';
import { pnlText } from '../event-tab/tab-pnl';
import { centsText, clockText, contractsText, dollarsDown, dollarsUp } from '../money-text';
import { decimalsOf } from '../perp/perp-price';

export const NOT_READABLE = 'can’t be read right now';

export const ORDERS_TITLE = 'Resting orders';
export const POSITIONS_TITLE = 'Positions';
export const PERPS_TITLE = 'Perps';

const ORDERS_NONE = 'No resting orders.';
/** The resting orders' note when the event account's are read and the perps account's aren't. */
export const PERP_ORDERS_NOT_READABLE = 'the perps orders can’t be read right now';
const POSITIONS_NONE = 'No positions.';
const PERPS_NONE = 'No perps positions.';

const TICKER_FORM = /^[A-Z0-9][A-Z0-9._-]{0,99}$/;
const ORDER_STATE = /^[a-z][a-z _-]{0,29}$/;
/** The highest price a side can have, in $0.0001 (99.99¢). */
const MAX_PRICE = 9999;
/** The highest subaccount number Kalshi gives (0 is the primary). */
const MAX_SUBACCOUNT = 4095;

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

export interface PerpRow {
  /** The ticker and the subaccount, the row's identity. */
  key: string;
  /** The ticker Open hands the perp tab; null when it is not a ticker (no Open then). */
  ticker: string | null;
  /** The ticker, or "unknown market". */
  market: string;
  /** "Long 0.05", "Short 2", "Long 1.5". */
  held: string;
  /** The average entry price per contract in dollars, exactly: "$9.5012", "$95,012.00". */
  entry: string;
  /** Kalshi's unrealised P&L before fees, signed to the cent: "+$1.20", "−$0.35". */
  pnl: string;
  /** The subaccount that holds it (0 is the primary). */
  subaccount: number;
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
    /** "3 more" when more rest than are listed; else null. */
    more: string | null;
  };
  positions: Section<PositionRow>;
  perps: Section<PerpRow>;
  /**
   * Kalshi's cash and portfolio value as dollars ("—" when the core has no good read), and when the read was made (Unix ms, null when
   * none); the perps account's equity as dollars, "—" on its own when it has no good read.
   */
  balance: { cash: string; portfolio: string; perpEquity: string; readAtMs: number | null };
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

/** "Buy 0.05 at $9.40": what rests and the price per contract, exactly; null for an entry that is not a whole perps order. */
function perpOrderText(action: unknown, price: unknown, count: unknown): string | null {
  if (action !== 'buy' && action !== 'sell') return null;
  if (!isInt(price) || price <= 0 || !isInt(count) || count <= 0) return null;
  return `${action === 'buy' ? 'Buy' : 'Sell'} ${contractsText(count)} at ${exactDollars(price)}`;
}

/** How many of a list's `total` aren't shown (0 when the total is no more than the rows shown): a skipped entry counts as not shown. */
const unlisted = (shown: number, total: unknown): number => (isInt(total) && total > shown ? total - shown : 0);

/**
 * The one "Resting orders" list: the event account's, then the perps account's (each newest first, as the core lists them), with how many
 * more rest than are listed. Its note: "can't be read right now" when the event account's can't be (the perps account's rows still
 * shown), "the perps orders can't be read right now" when only theirs can't be, else "No resting orders." when there are none.
 */
function ordersSection(v: Record<string, unknown>): AccountModel['orders'] {
  const rows: OrderRow[] = [];
  let left = 0;
  const events = Array.isArray(v.orders) ? v.orders : null;
  const perps = Array.isArray(v.perpOrders) ? v.perpOrders : null;
  if (events !== null) {
    const before = rows.length;
    for (const entry of events) {
      const e = rec(entry);
      if (e === null) continue;
      const order = orderText(e.side, e.action, e.price, e.count);
      // An entry with no id is not a whole order, so it is skipped.
      if (order === null || typeof e.orderId !== 'string' || e.orderId === '') continue;
      rows.push({ key: e.orderId, market: marketText(e.ticker), order, state: stateText(e.state) });
    }
    left += unlisted(rows.length - before, v.ordersCount);
  }
  if (perps !== null) {
    const before = rows.length;
    for (const entry of perps) {
      const e = rec(entry);
      if (e === null) continue;
      const order = perpOrderText(e.action, e.price, e.count);
      if (order === null || typeof e.orderId !== 'string' || e.orderId === '') continue;
      // Kalshi's margin order has no status of its own: every one read is resting. The key keeps it apart from an event order's.
      rows.push({ key: `perp ${e.orderId}`, market: marketText(e.ticker), order, state: 'resting' });
    }
    left += unlisted(rows.length - before, v.perpOrdersCount);
  }
  const more = left > 0 ? `${left} more` : null;
  const note = events === null ? NOT_READABLE : perps === null ? PERP_ORDERS_NOT_READABLE : rows.length === 0 && more === null ? ORDERS_NONE : null;
  return { title: ORDERS_TITLE, rows, note, more };
}

/** "YES 3" for a positive position, "NO 2" for a negative one, whole and fractional contracts as they are; null for a flat or unreadable entry. */
function positionText(position: unknown): string | null {
  if (!isInt(position) || position === 0) return null;
  return `${position > 0 ? 'YES' : 'NO'} ${contractsText(Math.abs(position))}`;
}

function positionsSection(list: unknown): Section<PositionRow> {
  if (!Array.isArray(list)) return { title: POSITIONS_TITLE, rows: [], note: NOT_READABLE };
  const rows: PositionRow[] = [];
  for (const entry of list) {
    const e = rec(entry);
    if (e === null) continue;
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

/** "Long 0.05" for a positive position, "Short 2" for a negative one; null for a flat or unreadable entry. */
function heldText(position: unknown): string | null {
  if (!isInt(position) || position === 0) return null;
  return `${position > 0 ? 'Long' : 'Short'} ${contractsText(Math.abs(position))}`;
}

/** $0.000001 units (not negative) as dollars exactly: the decimals the amount needs, at least 2, thousands grouped ("$9.5012", "$95,012.00"). */
function exactDollars(micros: number): string {
  const frac = micros % 1_000_000;
  const whole = String((micros - frac) / 1_000_000).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${whole}.${String(frac).padStart(6, '0').slice(0, Math.max(2, decimalsOf(frac)))}`;
}

function perpsSection(list: unknown): Section<PerpRow> {
  if (!Array.isArray(list)) return { title: PERPS_TITLE, rows: [], note: NOT_READABLE };
  const rows: PerpRow[] = [];
  list.forEach((entry, i) => {
    const e = rec(entry);
    if (e === null) return;
    const held = heldText(e.position);
    const { entryPrice, unrealizedPnl, subaccount } = e;
    if (held === null || !isInt(entryPrice) || entryPrice < 0 || !isInt(unrealizedPnl)) return;
    if (!isInt(subaccount) || subaccount < 0 || subaccount > MAX_SUBACCOUNT) return;
    const ticker = tickerOf(e.ticker);
    // A ticker never holds "?" or "/", so the key of a row whose market isn't a ticker (its place in the list) can't meet another's.
    rows.push({ key: `${ticker ?? `?${i}`}/${subaccount}`, ticker, market: marketText(e.ticker), held, entry: exactDollars(entryPrice), pnl: pnlText(unrealizedPnl), subaccount });
  });
  return { title: PERPS_TITLE, rows, note: rows.length === 0 ? PERPS_NONE : null };
}

/**
 * The whole panel's rows and texts from the core's view. No view yet (`undefined`) is "not known yet": every list reads as not read, none
 * as empty.
 */
export function accountModel(view: AccountView | undefined): AccountModel {
  const v = rec(view);
  if (v === null) {
    return {
      known: false,
      asOf: null,
      orders: { title: ORDERS_TITLE, rows: [], note: null, more: null },
      positions: { title: POSITIONS_TITLE, rows: [], note: null },
      perps: { title: PERPS_TITLE, rows: [], note: null },
      balance: { cash: '—', portfolio: '—', perpEquity: '—', readAtMs: null },
    };
  }
  const clock = clockText(v.readAtMs);
  return {
    known: true,
    asOf: clock === null ? null : `As of ${clock}`,
    orders: ordersSection(v),
    positions: positionsSection(v.positions),
    perps: perpsSection(v.perpPositions),
    balance: { ...balanceOf(v.balance), perpEquity: isInt(v.perpEquity) ? dollarsDown(v.perpEquity) : '—' },
  };
}

/** The rows whose market is a ticker in `first` (in the order they had), then the others (likewise); the same list when no row moves. */
function leadWith<T extends { market: string }>(rows: T[], first: ReadonlySet<string>): T[] {
  const lead: T[] = [];
  const rest: T[] = [];
  for (const r of rows) (TICKER_FORM.test(r.market) && first.has(r.market) ? lead : rest).push(r);
  return lead.length === 0 || rest.length === 0 || rows.every((r, i) => r === (i < lead.length ? lead[i] : rest[i - lead.length])) ? rows : [...lead, ...rest];
}

/**
 * The model with the rows of `first`'s markets (the side panel's Account section: the active tab's markets) before the others, in the
 * resting orders, the positions and the perps positions alike, each group in the order it had. Only the order changes: no row is added or dropped, and a row
 * whose market isn't a ticker ("unknown market") is never among the first. The same model when nothing moves.
 */
export function marketsFirst(model: AccountModel, first: readonly string[] | undefined): AccountModel {
  if (first === undefined || first.length === 0) return model;
  const set = new Set(first);
  const orders = leadWith(model.orders.rows, set);
  const positions = leadWith(model.positions.rows, set);
  const perps = leadWith(model.perps.rows, set);
  if (orders === model.orders.rows && positions === model.positions.rows && perps === model.perps.rows) return model;
  return { ...model, orders: { ...model.orders, rows: orders }, positions: { ...model.positions, rows: positions }, perps: { ...model.perps, rows: perps } };
}

/** Cash and portfolio value, each rounded down (never more than there is); both "—" without a whole good read. */
function balanceOf(b: unknown): Omit<AccountModel['balance'], 'perpEquity'> {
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
  const markets = new Set(eventMarkets);
  if (v.orders.map(rec).some((e) => e !== null && typeof e.ticker === 'string' && markets.has(e.ticker))) return RESTING_ORDER_STAKE;
  return isInt(v.ordersCount) && v.ordersCount > v.orders.length ? UNLISTED_ORDERS_STAKE : null;
}
