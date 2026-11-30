/**
 * Orders from the chart (docs/plan.md, "Orders from the chart (events)", step 6; a guarded path: the order ticket). Pure: it turns one
 * chart action into one order intent, or a refusal with a short sentence for the chart's note, and `dispatchChartIntent` hands the intent to
 * the one dependency it names. The chart only reports what was done (a click at a view price, a line dragged, a line's cross, the
 * position's Close, a press where handles overlap); this module decides, and the component draws what it returns. Nothing here logs.
 *
 * The owner's rules are fluffyfiesta's decision 29 point 2, with fluffyfiesta's decision 26 point 5 and fluffyfiesta's decision 30:
 *
 * - **A click only buys** (fluffyfiesta's decision 26 point 5). Its view price is first read in YES terms (the NO view mirrors it: 100% less the price),
 *   then at or below the best YES bid it is buy YES there, and at or above the best YES ask it is buy NO at 100% less it (an offer on
 *   YES). Strictly inside the spread it is refused. The price is rounded to the grid AWAY from the market (a bid's YES price down, an
 *   offer's up), so the order is never more aggressive than the point clicked and never crosses the book it was read against; the gateway
 *   still checks the market's own grid. Unarmed, it fills the ticket and sends nothing; armed (One-click), it places with the ticket's
 *   count and post-only toggle.
 * - **A drag moves one of improvedbroccoli's own orders** (armed only), to its new YES price (fluffyfiesta's decision 30: a move carries no side) and the
 *   count that rests now; it is refused when the line merges several orders, when the order was placed elsewhere, when the account view is
 *   stale, and when the move would trade at once (a bid to the best ask or above, an ask to the best bid or below).
 * - **A line's cross cancels every order on it,** armed or not; **the position's Close** works only while armed.
 * - **A press inside two or more handles' boxes acts on none,** armed or not (which one the owner meant can't be told: an order's cross
 *   drawn over the position's Close must never send the Close); it is refused with a note.
 *
 * Units: a price in $0.0001 (1 to 9999) unless named a view percent (0 to 100 on the chart's scale); a count in 0.01 contracts.
 */
import { TICKET_MAX_COUNT, TICKET_MAX_PRICE, TICKET_MIN_COUNT, type AccountOrder, type TicketIntent } from '@improvedbroccoli/protocol';
import type { OwnerLine } from '../chart/owner-lines';
import type { TicketFill } from './ticket-fill';

/** A run of a market's price grid: the prices `start`, `start + step`, ... up to `end`, in $0.0001 units. */
export interface PriceBand {
  start: number;
  end: number;
  step: number;
}

/** Whole cents from 1¢ to 99¢: the grid step 6 rounds a chart price to (fluffyfiesta's decision 29 point 2). */
export const CENT_GRID: readonly PriceBand[] = [{ start: 100, end: 9900, step: 100 }];

/** What the chart reports. Prices are view percent (0 to 100 on the chart's scale, in the view's own terms). */
export type ChartAction =
  /** A click on the chart; `detail` is the click count (2 is a double click's second click). */
  | { kind: 'click'; price: number; detail: number }
  /** A line released after a drag: `lineKey` is the `OwnerLine.key`, `to` the view percent at release. */
  | { kind: 'drag'; lineKey: string; to: number }
  /** A line's cross. */
  | { kind: 'cancel'; lineKey: string }
  /** The position line's Close. */
  | { kind: 'close' }
  /** A press inside two or more handles' boxes: it acts on none. */
  | { kind: 'overlap' };

/** What the chart knows at the action. */
export interface ChartContext {
  ticker: string | null;
  view: 'yes' | 'no';
  /** The book's best YES bid and ask ($0.0001), read at the action; null for an empty or unsound side. */
  yesBid: number | null;
  yesAsk: number | null;
  /** The grid a chart price is rounded to; step 6 passes `CENT_GRID`. */
  grid: readonly PriceBand[] | null;
  /** One-click armed. */
  armed: boolean;
  /** The ticket's count (0.01 contracts), null when it doesn't parse. */
  count: number | null;
  /** The ticket's post-only toggle, at the action. */
  postOnly: boolean;
  lines: readonly OwnerLine[];
  /** improvedbroccoli's open orders (always in YES terms: fluffyfiesta's decision 30), null when they can't be read. */
  orders: readonly AccountOrder[] | null;
  /** The account view is out of date. */
  ownerStale: boolean;
  /** The market's signed position (0.01 contracts, positive YES), null when unknown. */
  position: number | null;
}

export type ChartRefusal =
  | 'no-market'
  | 'no-book'
  | 'inside-spread'
  | 'off-grid'
  | 'at-edge'
  | 'bad-price'
  | 'bad-count'
  | 'not-armed'
  | 'not-own'
  | 'many-orders'
  | 'no-order'
  | 'account-stale'
  | 'crosses'
  | 'no-position'
  | 'overlap';

export type ChartIntent =
  /** An unarmed click: fills the ticket, sends nothing. */
  | { kind: 'fill'; fill: TicketFill }
  /** An armed click; `intent.action` is always 'buy'. */
  | { kind: 'place'; intent: TicketIntent; postOnly: boolean }
  /** A drag: the order's new YES price (fluffyfiesta's decision 30) and the count that rests now (the order's `AccountOrder` count). */
  | { kind: 'amend'; ticker: string; orderKey: string; price: number; count: number }
  | { kind: 'cancel'; ticker: string; orderKeys: string[] }
  | { kind: 'close'; ticker: string }
  /** A double click's second click, or a drag released at the order's own price. */
  | { kind: 'ignored' }
  /** `text`: a short plain sentence for the chart's note, with no ticker, key or price in it. */
  | { kind: 'refused'; reason: ChartRefusal; text: string };

/** The note for each refusal: plain words, no ticker, key or price. */
const REFUSAL_TEXT: Readonly<Record<ChartRefusal, string>> = {
  'no-market': 'No market on the chart.',
  'no-book': 'No sound book to price against: wait for both a bid and an ask.',
  'inside-spread': 'Inside the spread: click below the bid or above the ask.',
  'off-grid': "That price isn't on the market's price grid.",
  'at-edge': 'Too near the edge of the chart: no order can rest there.',
  'bad-price': "That point on the chart isn't a price.",
  'bad-count': 'Set a valid count in the ticket first.',
  'not-armed': "One-click isn't armed: arm it to do that from the chart.",
  'not-own': 'Only an order improvedbroccoli placed can be moved or cancelled from the chart.',
  'many-orders': "That line merges several orders, so it can't be moved.",
  'no-order': "That order isn't open any more.",
  'account-stale': 'The account view is out of date: wait for it to refresh.',
  crosses: "That move would trade at once, so it isn't sent.",
  'no-position': 'No position to close.',
  overlap: 'Two handles overlap here: zoom in or use the ticket.',
};

const IGNORED: ChartIntent = { kind: 'ignored' };
const refuse = (reason: ChartRefusal): ChartIntent => ({ kind: 'refused', reason, text: REFUSAL_TEXT[reason] });

const UNITS = TICKET_MAX_PRICE + 1;
/** The lowest and highest price a chart order rests at: 1¢ and 99¢ (fluffyfiesta's decision 29 point 2's whole cents). */
const MIN_PRICE = 100;
const MAX_PRICE = 9900;
/**
 * Slack for floating point in $0.0001 units (a millionth of the smallest price step), so a view price that is a grid price written in
 * binary (100% less 55% is 45.000000000000004% on some paths) rounds to that price and not one step away.
 */
const TOL = 1e-6;

const isPrice = (p: unknown): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && p <= TICKET_MAX_PRICE;
const isPercent = (p: unknown): p is number => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 100;

/** A view percent in YES terms (the NO view mirrors it), or null for a view that is neither. */
function yesPercent(p: number, view: unknown): number | null {
  if (view === 'yes') return p;
  if (view === 'no') return 100 - p;
  return null;
}

/** The best YES bid and ask, or null when either is missing, not an order's price, or the book is locked or crossed (unsound). */
function soundBook(ctx: ChartContext): { bid: number; ask: number } | null {
  const { yesBid: bid, yesAsk: ask } = ctx;
  if (!isPrice(bid) || !isPrice(ask) || bid >= ask) return null;
  return { bid, ask };
}

/** The market's ticker, or null for none. */
const marketOf = (ctx: ChartContext): string | null => (typeof ctx.ticker === 'string' && ctx.ticker !== '' ? ctx.ticker : null);

/** A band whose numbers make a grid: whole prices, a positive step, start not after end. */
const goodBand = (b: PriceBand | null | undefined): b is PriceBand =>
  !!b && Number.isSafeInteger(b.start) && Number.isSafeInteger(b.end) && Number.isSafeInteger(b.step) && b.step > 0 && b.start <= b.end;

/**
 * `viewPercent` (a price in percent, 0 to 100: the click passes it already mirrored into YES terms) as a grid price in $0.0001 units,
 * rounded `toward` 'down' or 'up' to the step of the first band whose range [start, end] holds it. Null with no grid, for a price that is
 * not a finite number, or for one off every band (or whose rounding would leave its band).
 */
export function snapPrice(viewPercent: number, toward: 'down' | 'up', grid: readonly PriceBand[] | null): number | null {
  if (!Array.isArray(grid) || typeof viewPercent !== 'number' || !Number.isFinite(viewPercent)) return null;
  if (toward !== 'down' && toward !== 'up') return null;
  const units = viewPercent * 100;
  for (const band of grid) {
    if (!goodBand(band) || units < band.start - TOL || units > band.end + TOL) continue;
    const steps = toward === 'down' ? Math.floor((units - band.start + TOL) / band.step) : Math.ceil((units - band.start - TOL) / band.step);
    const price = band.start + steps * band.step;
    if (price >= band.start && price <= band.end) return price;
  }
  return null;
}

/**
 * Whether a price `units` rounded away from the market to whole cents (`toward`) falls outside 1¢ to 99¢: a bid below 1¢ or an offer
 * above 99¢ (the price of a click at the chart's very bottom or top). Judged before the grid, so the edge is named even with no grid.
 */
function pastEdge(units: number, toward: 'down' | 'up'): boolean {
  const cents = toward === 'down' ? Math.floor((units + TOL) / 100) : Math.ceil((units - TOL) / 100);
  return cents < MIN_PRICE / 100 || cents > MAX_PRICE / 100;
}

/** The ticket's count as an order's (whole contracts, the validator's limits), or null. */
const orderCount = (c: unknown): number | null =>
  typeof c === 'number' && Number.isSafeInteger(c) && c >= TICKET_MIN_COUNT && c <= TICKET_MAX_COUNT && c % 100 === 0 ? c : null;

function click(a: { price: number; detail: number }, ctx: ChartContext): ChartIntent {
  if (a.detail > 1) return IGNORED;
  const ticker = marketOf(ctx);
  if (ticker === null) return refuse('no-market');
  if (!isPercent(a.price)) return refuse('bad-price');
  const yes = yesPercent(a.price, ctx.view);
  if (yes === null) return refuse('bad-price');
  const book = soundBook(ctx);
  if (book === null) return refuse('no-book');

  const units = yes * 100;
  // At or below the best bid it is a bid; at or above the best ask an offer on YES (a NO bid). Strictly between, refused.
  const toward: 'down' | 'up' | null = units <= book.bid + TOL ? 'down' : units >= book.ask - TOL ? 'up' : null;
  if (toward === null) return refuse('inside-spread');
  if (pastEdge(units, toward)) return refuse('at-edge');
  const snapped = snapPrice(yes, toward, ctx.grid);
  if (snapped === null) return refuse('off-grid');
  if (snapped < MIN_PRICE || snapped > MAX_PRICE) return refuse('at-edge');

  const side: 'yes' | 'no' = toward === 'down' ? 'yes' : 'no';
  const price = side === 'yes' ? snapped : UNITS - snapped;
  if (ctx.armed !== true) return { kind: 'fill', fill: { ticker, side, price } };
  const count = orderCount(ctx.count);
  if (count === null) return refuse('bad-count');
  return { kind: 'place', intent: { ticker, side, action: 'buy', price, count }, postOnly: ctx.postOnly === true };
}

/**
 * The keys of improvedbroccoli's own orders on the line `key`, or the refusal: no such line is `no-order` (nothing left to act on); a line
 * placed elsewhere, the position, a line with no key, or one whose keys are not all non-empty strings is `not-own`.
 */
function ownKeys(lines: readonly OwnerLine[], key: string): string[] | ChartIntent {
  const line = Array.isArray(lines) ? lines.find((l) => l?.key === key) : undefined;
  if (line === undefined) return refuse('no-order');
  const keys: unknown = line.orderKeys;
  if (line.elsewhere !== false || line.tone === 'position' || !Array.isArray(keys) || keys.length === 0) return refuse('not-own');
  if (!keys.every((k) => typeof k === 'string' && k !== '')) return refuse('not-own');
  return [...(keys as string[])];
}

/** An open order whose YES price, book side and resting count can be read (fluffyfiesta's decision 30: always in YES terms). */
const readableOrder = (o: AccountOrder): boolean =>
  o.side === 'yes' && (o.action === 'buy' || o.action === 'sell') && isPrice(o.price) && Number.isSafeInteger(o.count) && o.count > 0;

function drag(a: { lineKey: string; to: number }, ctx: ChartContext): ChartIntent {
  if (ctx.armed !== true) return refuse('not-armed');
  const ticker = marketOf(ctx);
  if (ticker === null) return refuse('no-market');
  const keys = ownKeys(ctx.lines, a.lineKey);
  if (!Array.isArray(keys)) return keys;
  if (keys.length > 1) return refuse('many-orders');
  // An unreadable list is the account view's to refresh; a key missing from a readable one is an order no longer open.
  if (!Array.isArray(ctx.orders)) return refuse('account-stale');
  const order = ctx.orders.find((o) => o?.orderKey === keys[0] && o.ticker === ticker);
  if (order === undefined || !readableOrder(order)) return refuse('no-order');
  if (ctx.ownerStale !== false) return refuse('account-stale');

  if (!isPercent(a.to)) return refuse('bad-price');
  const yes = yesPercent(a.to, ctx.view);
  if (yes === null) return refuse('bad-price');
  // Away from the market for the order's own side: a bid (a YES buy) down, an ask (a YES sell) up.
  const toward = order.action === 'buy' ? 'down' : 'up';
  const units = yes * 100;
  if (Math.abs(units - order.price) <= TOL) return IGNORED;
  const snapped = snapPrice(yes, toward, ctx.grid);
  if (snapped === order.price) return IGNORED;
  if (pastEdge(units, toward)) return refuse('at-edge');
  if (snapped === null) return refuse('off-grid');
  if (snapped < MIN_PRICE || snapped > MAX_PRICE) return refuse('at-edge');

  // A move never trades at once (fluffyfiesta's decision 29 point 1): a bid stays below the best ask, an ask above the best bid.
  const book = soundBook(ctx);
  if (book === null) return refuse('no-book');
  if (toward === 'down' ? snapped >= book.ask : snapped <= book.bid) return refuse('crosses');
  return { kind: 'amend', ticker, orderKey: order.orderKey, price: snapped, count: order.count };
}

function cancel(a: { lineKey: string }, ctx: ChartContext): ChartIntent {
  const ticker = marketOf(ctx);
  if (ticker === null) return refuse('no-market');
  const keys = ownKeys(ctx.lines, a.lineKey);
  if (!Array.isArray(keys)) return keys;
  return { kind: 'cancel', ticker, orderKeys: keys };
}

function close(ctx: ChartContext): ChartIntent {
  if (ctx.armed !== true) return refuse('not-armed');
  const ticker = marketOf(ctx);
  if (ticker === null) return refuse('no-market');
  if (typeof ctx.position !== 'number' || !Number.isSafeInteger(ctx.position) || ctx.position === 0) return refuse('no-position');
  return { kind: 'close', ticker };
}

/** The intent of chart action `a` in context `ctx`: at most one order, or a refusal saying why in plain words. */
export function chartIntent(a: ChartAction, ctx: ChartContext): ChartIntent {
  switch (a?.kind) {
    case 'click':
      return click(a, ctx);
    case 'drag':
      return drag(a, ctx);
    case 'cancel':
      return cancel(a, ctx);
    case 'close':
      return close(ctx);
    case 'overlap':
      // Armed or not, whatever else the context holds: no handle under the press is acted on.
      return refuse('overlap');
    default:
      // An action this module doesn't know sends nothing.
      return IGNORED;
  }
}

/** What an intent is handed to: the ticket's fill, the order calls, and the chart's note. */
export interface ChartOrderDeps {
  fill(f: TicketFill): void;
  place(i: TicketIntent, postOnly: boolean): void;
  amend(ticker: string, orderKey: string, price: number, count: number): void;
  cancel(ticker: string, orderKey: string): void;
  close(ticker: string): void;
  note(text: string): void;
}

/** Hands `i` to its one dependency: a refusal only to `note`, a cancel to `cancel` once per key, an ignored action to none. */
/**
 * A price cell clicked in the ladder or the grid (fluffyfiesta's decision 29 point 2: while armed they place on a click too, by the same rule as the chart): `fill` is
 * what `ticketFillFor` gave for the cell, a buy that rests at that side's best bid (so it never crosses the book it was read against). The second click
 * of a double click is `ignored`; unarmed, it fills the ticket; armed, it places that buy at the ticket's count for that market, with its post-only toggle,
 * or is refused `bad-count` when that count doesn't parse (or the market's ticket hasn't reported one: a ticket never carries a size to another market).
 */
export function cellIntent(fill: TicketFill, detail: number, ctx: { armed: boolean; count: number | null; postOnly: boolean }): ChartIntent {
  if (typeof detail === 'number' && detail > 1) return IGNORED;
  if (typeof fill !== 'object' || fill === null || typeof fill.ticker !== 'string' || fill.ticker === '' || (fill.side !== 'yes' && fill.side !== 'no') || !isPrice(fill.price)) {
    return refuse('bad-price');
  }
  if (ctx.armed !== true) return { kind: 'fill', fill: { ticker: fill.ticker, side: fill.side, price: fill.price } };
  const count = orderCount(ctx.count);
  if (count === null) return refuse('bad-count');
  return { kind: 'place', intent: { ticker: fill.ticker, side: fill.side, action: 'buy', price: fill.price, count }, postOnly: ctx.postOnly === true };
}

export function dispatchChartIntent(i: ChartIntent, deps: ChartOrderDeps): void {
  switch (i?.kind) {
    case 'fill':
      deps.fill(i.fill);
      return;
    case 'place':
      deps.place(i.intent, i.postOnly);
      return;
    case 'amend':
      deps.amend(i.ticker, i.orderKey, i.price, i.count);
      return;
    case 'cancel':
      for (const key of i.orderKeys) deps.cancel(i.ticker, key);
      return;
    case 'close':
      deps.close(i.ticker);
      return;
    case 'refused':
      deps.note(i.text);
      return;
    default:
      // 'ignored', or a kind this module doesn't know: nothing is sent.
      return;
  }
}
