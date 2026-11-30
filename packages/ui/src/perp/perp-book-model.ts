/**
 * The perp tab's book (docs/plan.md, "The chart, read-only, in detail", step 4): a two-sided book, unlike an event market's two lists of
 * bids (kalshi-facts.md, "Perpetuals", "Orderbook"). Pure, so it is tested in Node.
 *
 * - **Each side best first:** bids high to low, asks low to high, sorted here again (production served them best last), a level with a
 *   price or count that is not a positive whole number left out.
 * - **Each row:** the price as the underlying's and per contract, the size in contracts (from 0.01 units), the running total from the
 *   best level, and `depth`, the total as a share (0 to 1) of the deeper side's whole, for the row's depth bar.
 * - **The spread:** best ask less best bid, or a dash with a side empty or the book crossed.
 * - **The line under the ladder** (`message`): "loading" until the first read, "no orders on the book" for a book read empty, and
 *   "no such perp" once the market read said so (the book is then no longer read).
 */
import type { PerpBookView } from '@improvedbroccoli/protocol';
import { DASH, formatContract, formatContracts, formatUnderlying, type PerpPriceSpec } from './perp-price';

/** The book is read again this often while the tab is shown. */
export const BOOK_POLL_MS = 2_000;

const EMPTY_BOOK = 'no orders on the book';

export interface PerpBookRow {
  /** Micro-dollars: the row's key. */
  price: number;
  underlying: string;
  perContract: string;
  size: string;
  total: string;
  depth: number;
}

export interface PerpBookModel {
  bids: PerpBookRow[];
  asks: PerpBookRow[];
  spread: string;
  /** The line under the ladder, or null with orders on the book. A failed read's note, which the tab passes, is shown instead. */
  message: string | null;
}

const isLevel = (l: unknown): l is [number, number] =>
  Array.isArray(l) && Number.isSafeInteger(l[0]) && (l[0] as number) > 0 && Number.isSafeInteger(l[1]) && (l[1] as number) > 0;

function side(levels: readonly [number, number][], bestFirst: (a: number, b: number) => number): [number, number][] {
  return levels.filter(isLevel).sort((a, b) => bestFirst(a[0], b[0]));
}

function rows(levels: [number, number][], deepest: number, spec: PerpPriceSpec | null): PerpBookRow[] {
  let total = 0;
  return levels.map(([price, count]) => {
    total += count;
    return { price, underlying: formatUnderlying(price, spec), perContract: formatContract(price, spec), size: formatContracts(count), total: formatContracts(total), depth: deepest > 0 ? total / deepest : 0 };
  });
}

/**
 * The book's rows, the underlying's prices a dash until the market (its spec) is read. `book` is undefined until the first read, and null
 * when Kalshi has none; `missing` when the market read said there is no such perp.
 */
export function perpBook(book: PerpBookView | null | undefined, spec: PerpPriceSpec | null, missing = false): PerpBookModel {
  if (missing) return { bids: [], asks: [], spread: DASH, message: 'no such perp' };
  if (book === undefined) return { bids: [], asks: [], spread: DASH, message: 'loading' };
  if (!book) return { bids: [], asks: [], spread: DASH, message: EMPTY_BOOK };
  const bids = side(book.bids ?? [], (a, b) => b - a);
  const asks = side(book.asks ?? [], (a, b) => a - b);
  const sum = (ls: [number, number][]) => ls.reduce((n, l) => n + l[1], 0);
  const deepest = Math.max(sum(bids), sum(asks));
  const bestBid = bids[0]?.[0];
  const bestAsk = asks[0]?.[0];
  const gap = bestBid !== undefined && bestAsk !== undefined && bestAsk > bestBid ? bestAsk - bestBid : null;
  const spread = gap === null ? DASH : spec ? `${formatUnderlying(gap, spec)} (${formatContract(gap, spec)})` : formatContract(gap, spec);
  return { bids: rows(bids, deepest, spec), asks: rows(asks, deepest, spec), spread, message: bids.length === 0 && asks.length === 0 ? EMPTY_BOOK : null };
}
