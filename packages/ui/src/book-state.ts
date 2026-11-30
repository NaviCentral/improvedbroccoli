/**
 * What a panel may say about an order book, in one place so the ladder, the depth chart and the heading agree. A book that
 * has not loaded is never called empty, and one that cannot be trusted is never shown as sound.
 */
import type { LiveBook } from '@improvedbroccoli/protocol';

export type BookView =
  /** No book yet, or one that has been created but not filled (not synced, no levels): say "waiting", not "empty". */
  | 'waiting'
  /** Kalshi sent none for this market. */
  | 'unavailable'
  /** Out of sync: the levels are old. */
  | 'resyncing'
  /** Best bid at or above best ask: wrong, whatever else is said about it. */
  | 'crossed'
  /** In sync, but the feed does not trust it (it keeps coming back crossed, or disagrees with the ticker). */
  | 'unreliable'
  | 'ok';

export function bookView(book: Pick<LiveBook, 'bids' | 'asks' | 'synced' | 'reliable' | 'unavailable'> | null): BookView {
  if (!book) return 'waiting';
  if (book.unavailable) return 'unavailable';
  if (!book.synced) return book.bids.length === 0 && book.asks.length === 0 ? 'waiting' : 'resyncing';
  const bid = book.bids[0]?.price;
  const ask = book.asks[0]?.price;
  if (bid !== undefined && ask !== undefined && bid >= ask) return 'crossed';
  return book.reliable ? 'ok' : 'unreliable';
}

/** The levels are shown, but plainly not to be trusted (greyed, with a note). */
export const isSoft = (view: BookView): boolean => view === 'resyncing' || view === 'crossed' || view === 'unreliable';

/**
 * The words for the heading, and how serious they are, which the heading shows in the state colour of the same name: `warning` for a
 * book that is missing or may be old, `danger` for one not to trade on. Null when there is nothing to warn about.
 */
export function bookWords(view: BookView): { text: string; tone: 'warning' | 'danger' } | null {
  switch (view) {
    case 'unavailable':
      return { text: 'book unavailable', tone: 'warning' };
    case 'resyncing':
      return { text: 'book resyncing', tone: 'warning' };
    case 'crossed':
      return { text: 'book crossed: do not trade on it', tone: 'danger' };
    case 'unreliable':
      return { text: 'book unreliable: do not trade on it', tone: 'danger' };
    default:
      return null;
  }
}
