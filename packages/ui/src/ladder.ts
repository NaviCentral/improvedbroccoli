/**
 * The rows of the order-book ladder. Pure, so it is tested without a browser.
 *
 * Asks are shown above the spread, the highest at the top and the lowest (the best) next to the spread; bids below it, the highest
 * (the best) first. Each row carries its size, the running total from the best price outwards, and a width for its bar, relative
 * to the largest size shown.
 */
import type { BookLevel, LiveBook } from '@improvedbroccoli/protocol';

export interface LadderRow {
  /** $0.0001 units. */
  price: number;
  /** 0.01-contract units. */
  qty: number;
  /** The total of this row and every row nearer the spread. */
  cumulative: number;
  /** 0 to 1: this row's size relative to the largest shown. */
  width: number;
}

export interface Ladder {
  /** Top to bottom: the highest ask first, the best (lowest) ask last. */
  asks: LadderRow[];
  /** Top to bottom: the best (highest) bid first. */
  bids: LadderRow[];
  bestBid: number | null;
  bestAsk: number | null;
  /** Best ask minus best bid, in $0.0001 units; null if a side is empty or the book is crossed. */
  spread: number | null;
  /** Between the best bid and ask, in $0.0001 units; null if a side is empty. */
  mid: number | null;
  /** Best bid at or above best ask: the book is wrong, whatever else is said about it. */
  crossed: boolean;
  /** More levels exist than are shown (the book may carry more than the ladder's rows). */
  hiddenBids: number;
  hiddenAsks: number;
}

function rows(levels: readonly BookLevel[], perSide: number, maxQty: number): LadderRow[] {
  let cumulative = 0;
  return levels.slice(0, perSide).map((l) => {
    cumulative += l.qty;
    return { price: l.price, qty: l.qty, cumulative, width: maxQty > 0 ? l.qty / maxQty : 0 };
  });
}

/** `book.bids` are highest first, `book.asks` lowest first (as the core sends them). */
export function buildLadder(book: Pick<LiveBook, 'bids' | 'asks'>, perSide: number): Ladder {
  const shownBids = book.bids.slice(0, perSide);
  const shownAsks = book.asks.slice(0, perSide);
  const maxQty = Math.max(0, ...shownBids.map((l) => l.qty), ...shownAsks.map((l) => l.qty));
  const bestBid = book.bids[0]?.price ?? null;
  const bestAsk = book.asks[0]?.price ?? null;
  const crossed = bestBid !== null && bestAsk !== null && bestBid >= bestAsk;
  return {
    asks: rows(book.asks, perSide, maxQty).reverse(),
    bids: rows(book.bids, perSide, maxQty),
    bestBid,
    bestAsk,
    spread: bestBid !== null && bestAsk !== null && !crossed ? bestAsk - bestBid : null,
    mid: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null,
    crossed,
    hiddenBids: Math.max(0, book.bids.length - shownBids.length),
    hiddenAsks: Math.max(0, book.asks.length - shownAsks.length),
  };
}
