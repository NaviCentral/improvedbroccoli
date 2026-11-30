/**
 * The take's slippage limit (GUARDED: the order ticket and its summary; fluffyfiesta's decisions 15 cut 3, 26 point 3 and 28; docs/order-entry.md). Pure.
 *
 * A take is sent as a limit `SLIPPAGE_TICKS` steps of the market's own price grid through the better for the owner of the price the window showed
 * and the core's best opposite price now (the gateway's own rule: `slippageBase`, then `slippageLimit`, price-band.ts), so it is never more than
 * 3 ticks through either. `takeLimit` works it out once for the press (the price the gateway is handed) and for the preview (the price its cost and
 * fee are counted at, shown through `takeSlippageView`), so the two can't disagree. A resting order has no band and no limit.
 *
 * It fails closed and never throws; the first rule that fails names the outcome, in the gateway's own refusal words so the press refuses with them
 * as they are: an order side or book side that is neither (`off-grid`: no limit can be worked out); a side of the book that is neither a price nor
 * empty, or a crossed or locked book (`book-not-live`); an empty opposite side (`nothing-to-fill`); a price shown that isn't a price or isn't on
 * the market's grid (the preview's own `off-grid`, so the press and the preview refuse the same takes), a grid that isn't a list or can't be read,
 * or a base off the grid (`off-grid`).
 */
import type { TicketSlippage } from '@improvedbroccoli/protocol';
import { slippageBase, slippageLimit } from '../gateway/price-band';
import type { PriceRange } from '../kalshi/types';
import { priceValidity } from '../pricing/ticks';

const MIN_PRICE = 1;
const MAX_PRICE = 9_999;
/** $1 in $0.0001 units: a NO price is this less the YES price. */
const ONE_DOLLAR = 10_000;

const isPrice = (p: unknown): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p >= MIN_PRICE && p <= MAX_PRICE;

/** The take's limit: `yesPrice` as a YES price, `price` in the order side's own terms (a NO order's is $1 less the YES price); or why there is none. */
export type TakeLimit = { kind: 'limit'; yesPrice: number; price: number } | { kind: 'book-not-live' | 'nothing-to-fill' | 'off-grid' };

/**
 * The take's limit for an order on `side` at `shown` (the price the window showed, as a YES price), on `bookSide` of the YES book (a bid for a YES
 * buy or a NO sell, an ask for a YES sell or a NO buy), on the book's best YES bid and ask now (null for an empty side) and the market's grid.
 */
export function takeLimit(i: { side: 'yes' | 'no'; bookSide: 'bid' | 'ask'; shown: unknown; bestBid: unknown; bestAsk: unknown; priceRanges: unknown }): TakeLimit {
  try {
    if ((i.side !== 'yes' && i.side !== 'no') || (i.bookSide !== 'bid' && i.bookSide !== 'ask')) return { kind: 'off-grid' };
    const { bestBid: bid, bestAsk: ask } = i;
    if ((bid !== null && !isPrice(bid)) || (ask !== null && !isPrice(ask))) return { kind: 'book-not-live' };
    if (bid !== null && ask !== null && bid >= ask) return { kind: 'book-not-live' };
    // A bid fills against the asks, an ask against the bids.
    if ((i.bookSide === 'bid' ? ask : bid) === null) return { kind: 'nothing-to-fill' };
    // The price shown on the market's grid (the gateway's check 9, as the preview judges it first), so the press refuses what the preview refuses.
    if (!isPrice(i.shown) || !Array.isArray(i.priceRanges) || priceValidity(i.shown, i.priceRanges as readonly PriceRange[]) !== 'valid') return { kind: 'off-grid' };
    const base = slippageBase({ bookSide: i.bookSide, shown: i.shown, bestBid: bid, bestAsk: ask });
    const limit = base === undefined ? undefined : slippageLimit({ bookSide: i.bookSide, best: base, priceRanges: i.priceRanges });
    if (!isPrice(limit)) return { kind: 'off-grid' };
    return { kind: 'limit', yesPrice: limit, price: i.side === 'yes' ? limit : ONE_DOLLAR - limit };
  } catch {
    // Only the grid can throw (a band that isn't an object): it can't be read.
    return { kind: 'off-grid' };
  }
}

/** The take's limit as the preview gives it to the window: the limit in the order side's terms, nothing to fill, or unreadable (the book or the grid). */
export function takeSlippageView(limit: TakeLimit): TicketSlippage {
  if (limit.kind === 'limit') return { kind: 'limit', price: limit.price };
  if (limit.kind === 'nothing-to-fill') return { kind: 'nothing-to-fill' };
  return { kind: 'unreadable' };
}
