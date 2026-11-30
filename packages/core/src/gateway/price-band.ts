/**
 * The slippage limit (GUARDED: check 11 of the order gateway, and the one-action Close's price; fluffyfiesta's decision 15 cut 3, fluffyfiesta's decision 26 point 3, fluffyfiesta's decision 28
 * points 1 and 3). Pure.
 *
 * A take or a Close is sent as a limit `SLIPPAGE_TICKS` (3) steps of the market's own price grid through the best opposite price: an order on the bid
 * side of the YES book (a YES buy or a NO sell) counts up from the best ask, one on the ask side (a YES sell or a NO buy) down from the best bid. A step
 * is the grid's, not a cent (fluffyfiesta's decision 28 point 1): 1 cent on most markets, 0.1 cent on a tapered market's deci-cent ranges, finer on finer grids. Near
 * 1 or 9999 the limit stops at the grid's end, so it may be fewer ticks, never more. A resting order has no band, whether or not the caps are lifted
 * (fluffyfiesta's decision 28 point 3), but check 11 still refuses it on a book that can't be read (`bookReadable`).
 *
 * - `slippageLimit` is the limit from a best opposite price; `slippageBase` is the price a take's limit counts from (the better for the owner of the
 *   price the window showed and the best opposite price now); `judgeSlippage` is check 11 for a take or a Close, on the book the gateway reads there;
 *   `bookReadable` is check 11's book rule, for every order.
 * - Prices are YES prices in $0.0001 units (money.ts), whole numbers from 1 to 9999; anything else is no price.
 * - Fail closed: an empty opposite side is `nothing-to-fill`; a grid that isn't a list, or a best opposite price off it, is `off-grid`; a side of the
 *   book that is neither a price nor null, a crossed or locked book, an order price that isn't a price, or a side that is neither 'bid' nor 'ask' is
 *   `unreadable`.
 *
 * History: this replaces the price bands of KaDesk's decisions 41 and 46 and Kenning's decision 69 (a 10-cent band for a resting order, a 5-cent one
 * for an order that fills at once, and the native confirmations that could let them through).
 */
import type { PriceRange } from '../kalshi/types';
import { priceValidity } from '../pricing/ticks';

const MIN_PRICE = 1;
const MAX_PRICE = 9_999;

const isPrice = (p: unknown): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p >= MIN_PRICE && p <= MAX_PRICE;

/** The slippage limit (fluffyfiesta's decision 26 point 3, fluffyfiesta's decision 28 point 1): a take or a Close goes as a limit this many steps of the market's own price grid through the best opposite price. */
export const SLIPPAGE_TICKS = 3;

/**
 * The furthest price an order may reach through the opposite best price `best`: `SLIPPAGE_TICKS` valid grid prices beyond it (down for an ask, up for
 * a bid), counting grid prices and not cents, so a finer or coarser range changes how far that is. With fewer than that many beyond it, the last
 * valid one; with none, `best` itself.
 */
function ticksLimit(side: 'bid' | 'ask', best: number, ranges: readonly PriceRange[]): number {
  const step = side === 'ask' ? -1 : 1;
  let limit = best;
  let found = 0;
  for (let p = best + step; p >= MIN_PRICE && p <= MAX_PRICE; p += step) {
    if (priceValidity(p, ranges) !== 'valid') continue;
    limit = p;
    found += 1;
    if (found === SLIPPAGE_TICKS) break;
  }
  return limit;
}

/**
 * Whether the book's best prices can be judged (check 11's book rule, for every order): each side a price or null (empty), and the bid below the ask
 * when both are there. False for a side that is neither (a $0 bid, a $1 ask, a fraction, a non-number) and for a crossed or locked book (the bid at or
 * above the ask); an empty side, or both, is readable. The gateway refuses any order on a book that isn't readable `book-not-live`, a resting order
 * included: fluffyfiesta's decision 28 point 3 cuts the band, not this guard.
 */
export function bookReadable(i: { bestBid: unknown; bestAsk: unknown }): boolean {
  const { bestBid: bid, bestAsk: ask } = i;
  if ((bid !== null && !isPrice(bid)) || (ask !== null && !isPrice(ask))) return false;
  return bid === null || ask === null || bid < ask;
}

/** Check 11's verdict for a take or a Close (`judgeSlippage`). */
export type SlippageVerdict = 'ok' | 'slippage' | 'nothing-to-fill' | 'off-grid' | 'unreadable';

/**
 * The slippage limit's YES price for an order on `bookSide` of the YES book (a bid fills against the asks, an ask against the bids): `SLIPPAGE_TICKS`
 * valid grid prices through `best` (up for a bid, down for an ask), counting the prices `priceValidity` calls valid, not cents, so each price range's
 * own step counts. With fewer than that many before 1 or 9999, the last valid one; with none, `best` itself (fluffyfiesta's decision 28: near the grid's end the limit
 * is fewer ticks, never more). Undefined when the side is neither, `best` isn't a price on the grid, or the grid isn't a list.
 */
export function slippageLimit(i: { bookSide: 'bid' | 'ask'; best: unknown; priceRanges: unknown }): number | undefined {
  if (i.bookSide !== 'bid' && i.bookSide !== 'ask') return undefined;
  if (!isPrice(i.best) || !Array.isArray(i.priceRanges)) return undefined;
  const ranges = i.priceRanges as readonly PriceRange[];
  if (priceValidity(i.best, ranges) !== 'valid') return undefined;
  return ticksLimit(i.bookSide, i.best, ranges);
}

/**
 * The YES price a take's slippage limit counts from: the better for the owner of the price the window showed (`shown`, in YES terms) and the book's best
 * opposite price now (the lower for a bid, the higher for an ask), so the limit is never more than `SLIPPAGE_TICKS` through either. Undefined when the
 * side is neither, or either price isn't a price (an empty opposite side included).
 */
export function slippageBase(i: { bookSide: 'bid' | 'ask'; shown: unknown; bestBid: unknown; bestAsk: unknown }): number | undefined {
  if (i.bookSide !== 'bid' && i.bookSide !== 'ask') return undefined;
  const opposite = i.bookSide === 'bid' ? i.bestAsk : i.bestBid;
  if (!isPrice(i.shown) || !isPrice(opposite)) return undefined;
  return i.bookSide === 'bid' ? Math.min(i.shown, opposite) : Math.max(i.shown, opposite);
}

/**
 * Check 11 for a take or a Close: whether the order's YES price is within the slippage limit of the book as it stands now. `ok` at the limit or on its
 * passive side (a bid at or below it, an ask at or above it); a price that no longer reaches the opposite side is check 13's (`not-crossing`), not this.
 * The first rule that fails names the verdict: the side and the order's price (`unreadable`), the book (`unreadable`: not `bookReadable`, so a side that
 * is neither a price nor null, or a crossed or locked book), the opposite side (`nothing-to-fill` when it is empty), the grid (`off-grid`: not a list, or
 * the best opposite price not on it), the limit (`slippage`).
 */
export function judgeSlippage(i: { bookSide: 'bid' | 'ask'; yesPrice: unknown; bestBid: unknown; bestAsk: unknown; priceRanges: unknown }): SlippageVerdict {
  if (i.bookSide !== 'bid' && i.bookSide !== 'ask') return 'unreadable';
  if (!isPrice(i.yesPrice)) return 'unreadable';
  if (!bookReadable(i)) return 'unreadable';
  const opposite = i.bookSide === 'ask' ? i.bestBid : i.bestAsk;
  if (opposite === null) return 'nothing-to-fill';
  const limit = slippageLimit({ bookSide: i.bookSide, best: opposite, priceRanges: i.priceRanges });
  if (limit === undefined) return 'off-grid';
  return (i.bookSide === 'ask' ? i.yesPrice >= limit : i.yesPrice <= limit) ? 'ok' : 'slippage';
}

/**
 * Whether an order would fill at once against the book: a bid at or above the best ask, an ask at or below the best bid. An empty opposite side, an
 * opposite side or an order price that isn't a price: false. The gateway runs it at check 13, on the book it read at check 11: a take that doesn't
 * cross is `not-crossing`, and a resting order that would cross is refused.
 */
export function wouldCross(i: { bookSide: 'bid' | 'ask'; yesPrice: unknown; bestBid: unknown; bestAsk: unknown }): boolean {
  if (!isPrice(i.yesPrice)) return false;
  if (i.bookSide === 'bid') return isPrice(i.bestAsk) && i.yesPrice >= i.bestAsk;
  return isPrice(i.bestBid) && i.yesPrice <= i.bestBid;
}
