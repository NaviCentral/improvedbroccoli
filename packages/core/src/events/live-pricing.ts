/**
 * The one quote and book adapter: what the hub has pushed for a market, with its fresh read
 * underneath, in the forms the pricing takes (`MarketState` and `Book` in value.ts, `MarketQuote` in fair.ts). The event grid uses
 * it, and the value layer reuses it, so the two never build their own and can't disagree about which book is live.
 *
 * Pure. Prices are $0.0001 units and quantities 0.01-contract units, as in the protocol and the pricing; nothing is converted.
 *
 * **A book is live only when it is in sync, reliable and available**. A book that isn't live carries no prices into
 * the pricing at all: its levels are left out and its best bid and ask are null, so a gate further on that forgot the live flag
 * still couldn't price from levels that are old or wrong.
 */
import type { CoreToUi, LiveBook, LiveMarketStatus, LiveQuote } from '@improvedbroccoli/protocol';
import type { Market } from '../kalshi/types';
import type { Level } from '../live/order-book';
import type { MarketQuote } from '../pricing/fair';
import type { PayoutResult } from '../pricing/types';
import type { Book, MarketState } from '../pricing/value';

/** What the hub has pushed for one market (its `live` messages, latest of each); null where it hasn't said. */
export interface HeldLive {
  quote: LiveQuote | null;
  /** Null also when the hub pushed `marketStatus: null`: it has no live status, so the fresh read's stands (the grid's; the pricing needs both). */
  status: LiveMarketStatus | null;
  book: LiveBook | null;
}

export const NO_LIVE: HeldLive = { quote: null, status: null, book: null };

/** A `live` push on top of what was held: a field the push leaves out is unchanged (the hub sends only what changed). */
export function applyLive(held: HeldLive, m: Extract<CoreToUi, { type: 'live' }>): HeldLive {
  return {
    quote: m.quote !== undefined ? m.quote : held.quote,
    status: m.marketStatus !== undefined ? m.marketStatus : held.status,
    book: m.book !== undefined ? m.book : held.book,
  };
}

/** The book as the event grid names it (`EventGridMarket.book`). */
export type BookState = 'live' | 'unreliable' | 'waiting' | 'unavailable';

/** Whether a book can be priced from: in sync, reliable and available. Every flag is checked, whatever the feed implies of the others. */
export function isBookLive(book: LiveBook | null): boolean {
  return book !== null && book.synced && book.reliable && !book.unavailable;
}

/**
 * `waiting` before any book came, or while one that never had a snapshot is empty (as the book panel says, book-state.ts);
 * `unavailable` when the feed gave up on it; `live` when it can be priced from; otherwise `unreliable` (out of sync with old
 * levels, crossed, or disagreeing with the ticker).
 */
export function bookStateOf(book: LiveBook | null): BookState {
  if (book === null) return 'waiting';
  if (book.unavailable) return 'unavailable';
  if (isBookLive(book)) return 'live';
  if (!book.synced && book.bids.length === 0 && book.asks.length === 0) return 'waiting';
  return 'unreliable';
}

/** One market in the pricing's terms. */
export interface LivePricing {
  /** What the grid shows: the hub's live status when it has one, else the fresh read's. */
  status: string;
  result: string | null;
  /** What the grid shows as the last trade: the ticker channel's, else the fresh read's; null when neither has one. Not a pricing input. */
  last: number | null;
  /** The last trade as the pricing takes it: the ticker channel's only, never the read's; null until the feed says. */
  lastTrade: number | null;
  bookState: BookState;
  /** The best YES bid and ask of a live book; null for an empty side, and both null when the book isn't live. For display and weight of money. */
  bestBid: Level | null;
  bestAsk: Level | null;
  /** The levels of a live book, none otherwise: for display and weight of money. The pricing's own is `state.book`. */
  book: Book;
  /** What the fee-based numbers take (value.ts). The price is usable only when the live status and the read's are both `active`. */
  state: MarketState;
  /** What the reference price takes (fair.ts), under the same gate. */
  quote: MarketQuote;
}

/** What the pricing sees of a market whose price it mustn't use. */
const NO_PRICE: Book = { live: false, bids: [], asks: [] };

const best = (levels: readonly Level[], highest: boolean): Level | null => {
  let pick: Level | null = null;
  for (const l of levels) if (pick === null || (highest ? l.price > pick.price : l.price < pick.price)) pick = l;
  return pick === null ? null : { price: pick.price, qty: pick.qty };
};

/**
 * One market's live data in the pricing's forms. `market` is the fresh read's row (status, result and last price stand until the
 * hub says otherwise, for the grid); `held` what the hub pushed; `payout` the $1 test's result on the merged strikes.
 *
 * **The price gate:** the book and the status go to the pricing only when the live status (if the hub has one) and the
 * latest read's status are both `active`: a live status can outlive a lost lifecycle message, and a read can be behind the feed, so
 * a market either says may be closed isn't priced. Otherwise the pricing gets the status that isn't `active` (the live one first)
 * and no book. **The last trade** goes to the pricing from the live feed only.
 */
export function livePricing(market: Pick<Market, 'status' | 'result' | 'lastPrice'>, held: HeldLive, payout: PayoutResult): LivePricing {
  const liveStatus = held.status !== null ? held.status.status : null;
  const status = liveStatus ?? market.status;
  const result = held.status !== null ? (held.status.result ?? market.result) : market.result;
  const last = held.quote?.last ?? market.lastPrice;
  const lastTrade = held.quote?.last ?? null;
  const priceable = (liveStatus === null || liveStatus === 'active') && market.status === 'active';
  const pricingStatus = priceable ? 'active' : liveStatus !== null && liveStatus !== 'active' ? liveStatus : market.status;
  const live = isBookLive(held.book);
  const bids = live ? held.book!.bids.map((l) => ({ price: l.price, qty: l.qty })) : [];
  const asks = live ? held.book!.asks.map((l) => ({ price: l.price, qty: l.qty })) : [];
  const bestBid = best(bids, true);
  const bestAsk = best(asks, false);
  const book: Book = { live, bids, asks };
  return {
    status,
    result,
    last,
    lastTrade,
    bookState: bookStateOf(held.book),
    bestBid,
    bestAsk,
    book,
    state: { payout, status: pricingStatus, book: priceable ? book : NO_PRICE },
    quote: {
      status: pricingStatus,
      bookLive: live && priceable,
      bid: priceable ? (bestBid?.price ?? null) : null,
      ask: priceable ? (bestAsk?.price ?? null) : null,
      lastTrade,
    },
  };
}
