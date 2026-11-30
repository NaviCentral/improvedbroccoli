/**
 * What the order-book view under the ticker box shows, as pure functions (docs/order-entry.md for the empty-side placeholders).
 * The core sends the book in YES terms; the NO view mirrors it (every price is $1 minus the YES price, with the bids and asks swapped).
 * A level at $0 or $1 is taken to be the empty-side placeholder, not an order, so it is dropped before anything is said about the book.
 * UNVERIFIED for the book channel: docs/market-data.md marks the ticker channel's placeholders as unverified, and nothing yet confirms
 * that Kalshi sends the same ones in the order book; the rule is a safe reading (a $0 or $1 level is no real price) until it is checked.
 * A book that has not loaded is "waiting", never "empty", and one that cannot be trusted is shown softly (greyed, with a note).
 */
import type { LiveBook } from '@improvedbroccoli/protocol';
import { bookView, bookWords, isSoft, type BookView } from './book-state';
import { buildLadder, type Ladder } from './ladder';

/** $1 in $0.0001 units: a NO price is this minus the YES price. */
export const DOLLAR = 10000;

/**
 * A price (or spread) in $0.0001 units as dollars, the quote's format ($0.41, $0.412, $0.4125): at least two decimals, at most four.
 * A mid can fall between two units, so it is rounded to four decimals. null is a dash.
 */
export function dollarText(units: number | null): string {
  if (units === null || !Number.isFinite(units)) return '–';
  return `$${(units / DOLLAR).toFixed(4).replace(/0{1,2}$/, '')}`;
}

/** How many levels of each side the view shows when nothing has been measured. */
export const BOOK_LEVELS = 8;

/** The hub sends at most this many levels a side (20), so no more are asked for; the view never shows fewer than the least. */
const MOST_LEVELS = 20;
const LEAST_LEVELS = 3;
/** The heights in OrderBook.module.css that `levelsThatFit` counts with: a level's row, and the spread line plus the two side labels. */
const ROW_PX = 16;
const BETWEEN_PX = 24 + 14 + 14;

/** How many levels a side fit in a region of this height (the asks, the spread line, the bids and the two labels): as many as fit, within 3 and 20. */
export function levelsThatFit(regionHeight: number): number {
  const fit = Math.floor((regionHeight - BETWEEN_PX) / 2 / ROW_PX);
  return Math.min(MOST_LEVELS, Math.max(LEAST_LEVELS, Number.isFinite(fit) ? fit : LEAST_LEVELS));
}

/** A real order's price is a whole number from 1 to 9999 and its size above 0; $0 and $1 are taken as the empty-side placeholders (unverified, see the top). */
export const isLevel = (l: { price: number; qty: number }): boolean => Number.isInteger(l.price) && l.price >= 1 && l.price < DOLLAR && l.qty > 0;

/** The book without placeholder levels (and without empty ones). */
export function realLevels(book: LiveBook): LiveBook {
  return { ...book, bids: book.bids.filter(isLevel), asks: book.asks.filter(isLevel) };
}

/**
 * The book in NO terms: the NO bids are the YES asks at $1 minus their price, with their sizes, and the NO asks the YES bids. Each side
 * stays best first (the lowest YES ask is the highest NO bid). Whether the book is synced, reliable or unavailable stays as it is.
 */
export function noBook(book: LiveBook): LiveBook {
  const mirror = (l: { price: number; qty: number }) => ({ ...l, price: DOLLAR - l.price });
  return { ...book, bids: book.asks.map(mirror), asks: book.bids.map(mirror) };
}

export type BookModel =
  /** No book yet. */
  | { kind: 'waiting' }
  /** Kalshi sent none for this market. */
  | { kind: 'unavailable' }
  | {
      kind: 'ladder';
      view: BookView;
      /** Resyncing, crossed or unreliable: shown, but plainly not to be trusted. */
      soft: boolean;
      /** Only a sound book may say a side has no orders. */
      sound: boolean;
      /** The words of the warning for a book that is not sound, or empty. */
      warning: string;
      ladder: Ladder;
      /** "Spread $0.02", "crossed book" or "Spread –". */
      spread: string;
      /** "Mid $0.42", or empty: with no mid, or on a crossed book, where a mid means nothing. */
      mid: string;
    };

/** The model of the book as shown: `no` is the NO view, `perSide` the levels each side. */
export function bookModel(book: LiveBook | null, no: boolean, perSide: number = BOOK_LEVELS): BookModel {
  if (!book) return { kind: 'waiting' };
  const real = realLevels(book);
  const shown = no ? noBook(real) : real;
  const view = bookView(shown);
  if (view === 'waiting') return { kind: 'waiting' };
  if (view === 'unavailable') return { kind: 'unavailable' };
  const ladder = buildLadder(shown, perSide);
  return {
    kind: 'ladder',
    view,
    soft: isSoft(view),
    sound: view === 'ok',
    warning: bookWords(view)?.text ?? '',
    ladder,
    spread: ladder.crossed ? 'crossed book' : ladder.spread !== null ? `Spread ${dollarText(ladder.spread)}` : 'Spread –',
    mid: ladder.crossed || ladder.mid === null ? '' : `Mid ${dollarText(ladder.mid)}`,
  };
}

/** The one line under the book for the owner, or empty: the book is waiting or unavailable, the feed is not live, or the book is not sound. */
export function bookNote(model: BookModel, feedLive: boolean): string {
  if (model.kind === 'waiting') return 'Waiting for the order book.';
  if (model.kind === 'unavailable') return 'Kalshi sent no order book for this market.';
  if (!feedLive) return 'The live feed is not live: this book may be old.';
  return model.warning;
}

/** The view is greyed while the feed is not live, and while the book is resyncing, crossed or unreliable. */
export function bookGrey(model: BookModel, feedLive: boolean): boolean {
  return !feedLive || (model.kind === 'ladder' && model.soft);
}

/** A book not to trade on (crossed or unreliable) is in the danger colour, while the feed is live; "resyncing", "waiting" and a feed that is not live are warnings. */
export function bookDanger(model: BookModel, feedLive: boolean): boolean {
  return feedLive && model.kind === 'ladder' && (model.view === 'crossed' || model.view === 'unreliable');
}

/**
 * The line about levels beyond the rows shown, or empty. The hub sends a limited number of levels a side (20), so the book may hold more
 * than "hidden" counts: "at least". The totals and side sizes count only the rows shown.
 */
export function hiddenNote(ladder: { hiddenAsks: number; hiddenBids: number }): string {
  const { hiddenAsks, hiddenBids } = ladder;
  if (hiddenAsks <= 0 && hiddenBids <= 0) return '';
  return `At least ${hiddenAsks} more asks and ${hiddenBids} more bids not shown (the book may hold more); totals count only the rows shown.`;
}

/** The ticker box shows the book once the market has data (a quote or a book), and never beside a refusal. */
export function showBook(state: { note: string; received: boolean; book: unknown }): boolean {
  return state.note === '' && (state.received || state.book !== null);
}
