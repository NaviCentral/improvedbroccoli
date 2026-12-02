/**
 * The market now, for the chart's market lines (`market-lines.ts`): the best YES bid and ask as they stand, worked out whole from a tab's
 * live market state, the feed's liveness and the clock. Nothing while the feed is not live; else the core's book when it is sound (synced,
 * reliable, not crossed), its real levels only (the $0 and $1 placeholders dropped), however long since the market last changed; else the
 * live quote, only while it is fresh (real data has come and its update time is under a minute old). A sound book with an empty side gives
 * none for that side. Pure, so it is tested in Node. Units are Kalshi's YES price in $0.0001 (1 to 9999); null for a side not known.
 */
import type { LiveBook } from '@improvedbroccoli/protocol';
import { bookView } from '../book-state';
import { quoteIsOld, type LiveMarketState } from '../live-market-state';
import { realLevels } from '../order-book-model';

export interface MarketBest {
  yesBid: number | null;
  yesAsk: number | null;
}

/** A whole YES price from 1 to 9999, else null. */
export function bestPrice(units: number | null | undefined): number | null {
  return typeof units === 'number' && Number.isInteger(units) && units >= 1 && units <= 9999 ? units : null;
}

/** The best the chart follows: the book's real first levels when the book is sound, else the quote's. */
export function followedBest(book: LiveBook | null, quoteBid: number | null, quoteAsk: number | null): MarketBest {
  if (book !== null) {
    const real = realLevels(book);
    if (bookView(real) === 'ok') return { yesBid: bestPrice(real.bids[0]?.price), yesAsk: bestPrice(real.asks[0]?.price) };
  }
  return { yesBid: quoteBid, yesAsk: quoteAsk };
}

export function marketBest(state: Pick<LiveMarketState, 'book' | 'quote' | 'received'>, feedLive: boolean, nowMs: number): MarketBest {
  if (!feedLive) return { yesBid: null, yesAsk: null };
  const quoteFresh = state.received && !quoteIsOld(state.quote?.ts, nowMs);
  return followedBest(state.book, quoteFresh ? bestPrice(state.quote?.yesBid) : null, quoteFresh ? bestPrice(state.quote?.yesAsk) : null);
}
