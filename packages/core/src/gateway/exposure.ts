/**
 * Never-flip and the position and open-orders caps (GUARDED: the caps; step 9b-ii, KaDesk's decisions 5, 8, 12, 15, 36 and 37; docs/order-entry.md, "The
 * caps" and "How the position caps count"; docs/positions.md, "Never flip a position"). Pure: the gateway reads Kalshi and the store, and this
 * judges one new order against what was read.
 *
 * **Units.** Positions and counts are in 0.01 contracts. A position is Kalshi's one signed number per market: positive YES, negative NO.
 *
 * **Orders are on the YES book** (KaDesk's decision 21 point 8). A bid adds YES or takes away NO; an ask adds NO or takes away YES. Step 9b-i's check
 * showed a NO buy (an ask) against a YES position nets it, and an ask with no YES held opens NO (docs/positions.md, "What a position is").
 *
 * **The far side** of a position is the side that moves it toward zero: the asks for a YES position, the bids for a NO one. A flat market has
 * no far side: every order there opens a position.
 *
 * **Never-flip.** The orders on the far side of a position (resting and in flight, improvedbroccoli's and not) are kept no larger, together, than the
 * position. A new order on the far side that would take that total past the position is refused (`never-flip`).
 *
 * **Exposure** is a market's absolute contracts at risk: the position's size, plus the orders on its side (they add to it), plus whatever the far
 * side's orders hold beyond the position (that much would open the other side). A flat market's exposure is every order in it, both sides.
 * An event's is the sum of its markets'.
 *
 * **The position caps** refuse an order that adds exposure and leaves it over the cap: 3 contracts in a market, 3 in an event. An order that adds
 * none (a close within the position) is never refused by them, even while orders placed elsewhere hold the market or the event over the cap
 * (KaDesk's decision 37 point 3).
 *
 * **The open-orders cap** counts orders, not contracts: every order resting or in flight in the account, improvedbroccoli's or not, an immediate close
 * excepted (it never rests). The new order counts too, so at most 3 at a time (KaDesk's decision 15 point 4). A close faces it like any order.
 *
 * The checks run in this order, and the first that fails is the answer: never-flip, the market, the event, the open orders.
 *
 * **The lift** (KaDesk's decision 59 points 5 to 7): while the caps are lifted (`capsLifted: true`) the market, event and open-orders caps are skipped;
 * never-flip is not.
 */
import type { BookSide } from '../kalshi/orders-map';

/** KaDesk's decision 5: 3 contracts in a market (0.01-contract units). */
export const MARKET_CAP = 300;
/** KaDesk's decision 5: 3 contracts in an event (0.01-contract units). */
export const EVENT_CAP = 300;
/** KaDesk's decision 5 and KaDesk's decision 15 point 4: at most 3 orders resting or in flight at a time. */
export const OPEN_ORDERS_CAP = 3;

/** An order that counts: resting, or in flight. */
export interface CountedOrder {
  ticker: string;
  bookSide: BookSide;
  /** What it may still fill, 0.01-contract units (a resting order's remaining count; an order in flight at its full size). */
  count: number;
  /**
   * True for an immediate close (step 9e-i, KaDesk's decision 46 point 2): immediate-or-cancel and `reduce_only`, which Kalshi caps at the position
   * whenever it fills. `judgeClose` doesn't let it hold back another close; `judgeExposure` ignores the flag and counts it at its count.
   */
  immediateClose?: boolean;
}

export interface ExposureInput {
  /** The new order: its market, its side on the YES book, and its count (0.01-contract units). */
  ticker: string;
  bookSide: BookSide;
  count: number;
  /** The signed position of each of the event's markets that has one (0.01-contract units); a market not listed is flat. */
  positions: ReadonlyMap<string, number>;
  /** The orders that count in the event's markets, the new order's market included (not the new order itself). */
  eventOrders: readonly CountedOrder[];
  /** The orders resting or in flight in the account that count toward the open-orders cap, before the new order. */
  openOrders: number;
  /**
   * The caps' 24-hour lift (KaDesk's decision 59 points 5 to 7): only exactly `true` lifts the market, event and open-orders caps for this order. Never-flip
   * is never lifted. Absent or anything else: the caps hold.
   */
  capsLifted?: boolean;
}

export type ExposureVerdict = 'ok' | 'never-flip' | 'market-cap' | 'event-cap' | 'open-orders-cap';

/** One market's orders, by side (0.01-contract units). */
interface Sides {
  bids: number;
  asks: number;
}

/**
 * A market's exposure: the position's size, the orders on its side, and what the far side's orders hold beyond the position. A flat market's is
 * both sides' orders.
 */
export function marketExposure(position: number, bids: number, asks: number): number {
  if (position > 0) return position + bids + Math.max(0, asks - position);
  if (position < 0) return -position + asks + Math.max(0, bids + position);
  return bids + asks;
}

/** The far side of a position: the side whose orders move it toward zero. None for a flat market. */
export function farSide(position: number): BookSide | undefined {
  if (position > 0) return 'ask';
  if (position < 0) return 'bid';
  return undefined;
}

function sidesOf(orders: readonly CountedOrder[]): Map<string, Sides> {
  const out = new Map<string, Sides>();
  for (const order of orders) {
    const s = out.get(order.ticker) ?? { bids: 0, asks: 0 };
    if (order.bookSide === 'bid') s.bids += order.count;
    else s.asks += order.count;
    out.set(order.ticker, s);
  }
  return out;
}

export type CloseVerdict = 'ok' | 'not-a-close' | 'never-flip';

/**
 * Whether an order is an immediate close (step 9e-i, KaDesk's decision 46): one that moves the market's signed position toward zero without passing it
 * (KaDesk's decision 12 point 2). `positions` and `eventOrders` mean what they mean in `ExposureInput`: the orders that count, resting or in flight, the
 * close itself not included.
 *
 * - `not-a-close`: the market is flat, or the order isn't on the position's far side, or its count isn't a whole positive number, or it is more
 *   than the position (the part beyond would open the other side).
 * - `never-flip`: the far-side orders already in this market, with this one, are more than the position (KaDesk's decision 15 point 6: a close still faces
 *   never-flip, as it does `reduce_only`), except that immediate closes alone don't hold a close back (KaDesk's decision 46 point 2): when the far-side
 *   orders that aren't immediate closes (`immediateClose` not `true`) count to 0, the close is `ok`, whatever other immediate closes are in
 *   flight. With any other far-side order in the market, every far-side order, immediate closes included, counts. A far-side order whose
 *   count isn't a non-negative whole number is `never-flip` too (it can't be added up).
 * - `ok`: a close. It is exempt from the market, event and open-orders caps (KaDesk's decision 12 point 2), so those aren't looked at here.
 */
export function judgeClose(i: {
  ticker: string;
  bookSide: BookSide;
  count: number;
  positions: ReadonlyMap<string, number>;
  eventOrders: readonly CountedOrder[];
}): CloseVerdict {
  const position = i.positions.get(i.ticker) ?? 0;
  const far = farSide(position);
  if (far === undefined || i.bookSide !== far) return 'not-a-close';
  const size = Math.abs(position);
  if (!Number.isSafeInteger(i.count) || i.count <= 0 || i.count > size) return 'not-a-close';
  let all = 0;
  let resting = 0;
  for (const order of i.eventOrders) {
    if (order.ticker !== i.ticker || order.bookSide !== far) continue;
    // A count that isn't a whole number, or is negative, can't be added up: fail closed.
    if (!Number.isSafeInteger(order.count) || order.count < 0) return 'never-flip';
    all += order.count;
    if (order.immediateClose !== true) resting += order.count;
  }
  // Immediate closes in flight can't flip the position (each is `reduce_only`), so with nothing else on the far side this one is ok.
  if (resting === 0) return 'ok';
  // Otherwise every far-side order counts: closes that fill first shrink the position under the resting ones.
  return all + i.count <= size ? 'ok' : 'never-flip';
}

/** The first check the new order fails, or `ok`. */
export function judgeExposure(i: ExposureInput): ExposureVerdict {
  const sides = sidesOf(i.eventOrders);
  const position = i.positions.get(i.ticker) ?? 0;
  const mine = sides.get(i.ticker) ?? { bids: 0, asks: 0 };
  const after: Sides = i.bookSide === 'bid' ? { bids: mine.bids + i.count, asks: mine.asks } : { bids: mine.bids, asks: mine.asks + i.count };

  // Never-flip: the far side's orders, with this one, no larger than the position.
  const far = farSide(position);
  if (far !== undefined && i.bookSide === far) {
    const closing = far === 'ask' ? after.asks : after.bids;
    if (closing > Math.abs(position)) return 'never-flip';
  }

  // The caps' lift (KaDesk's decision 59): the market, event and open-orders caps are skipped; never-flip above always applies.
  if (i.capsLifted === true) return 'ok';

  // The market: refused only when the order adds exposure and leaves it over the cap.
  const marketBefore = marketExposure(position, mine.bids, mine.asks);
  const marketAfter = marketExposure(position, after.bids, after.asks);
  if (marketAfter > marketBefore && marketAfter > MARKET_CAP) return 'market-cap';

  // The event: every market with a position or an order, and this one.
  const tickers = new Set<string>([...i.positions.keys(), ...sides.keys(), i.ticker]);
  let eventBefore = 0;
  for (const t of tickers) {
    const s = sides.get(t) ?? { bids: 0, asks: 0 };
    eventBefore += marketExposure(i.positions.get(t) ?? 0, s.bids, s.asks);
  }
  const eventAfter = eventBefore - marketBefore + marketAfter;
  if (eventAfter > eventBefore && eventAfter > EVENT_CAP) return 'event-cap';

  // The open orders: this one counts too.
  if (i.openOrders + 1 > OPEN_ORDERS_CAP) return 'open-orders-cap';
  return 'ok';
}
