import { describe, expect, it } from 'vitest';
import type { LiveBook } from '@improvedbroccoli/protocol';
import { bookDanger, bookGrey, bookModel, bookNote, BOOK_LEVELS, dollarText, hiddenNote, isLevel, levelsThatFit, noBook, realLevels, showBook } from './order-book-model';

const book = (over: Partial<LiveBook> = {}): LiveBook => ({
  bids: [
    { price: 4100, qty: 1000 },
    { price: 4000, qty: 2000 },
  ],
  asks: [
    { price: 4300, qty: 500 },
    { price: 4400, qty: 700 },
  ],
  synced: true,
  reliable: true,
  unavailable: false,
  ...over,
});

describe('bookModel', () => {
  it('waits for a book that has not come, and for one created but not filled', () => {
    expect(bookModel(null, false).kind).toBe('waiting');
    expect(bookModel(book({ bids: [], asks: [], synced: false }), false).kind).toBe('waiting');
  });

  it('says unavailable when Kalshi sent no book', () => {
    expect(bookModel(book({ unavailable: true }), false).kind).toBe('unavailable');
  });

  it('builds the ladder and the spread of a sound book in YES terms', () => {
    const m = bookModel(book(), false);
    if (m.kind !== 'ladder') throw new Error('expected a ladder');
    expect(m).toMatchObject({ view: 'ok', soft: false, sound: true, warning: '', spread: 'Spread $0.02', mid: 'Mid $0.42' });
    expect(m.ladder.bestBid).toBe(4100);
    expect(m.ladder.bestAsk).toBe(4300);
    expect(m.ladder.bids.map((r) => r.price)).toEqual([4100, 4000]);
    expect(m.ladder.asks.map((r) => r.price)).toEqual([4400, 4300]);
  });

  it('shows the NO view with 100 minus each price and the sides swapped, with the same spread', () => {
    const m = bookModel(book(), true);
    if (m.kind !== 'ladder') throw new Error('expected a ladder');
    expect(m.ladder.bids.map((r) => [r.price, r.qty])).toEqual([
      [5700, 500],
      [5600, 700],
    ]);
    expect(m.ladder.asks.map((r) => [r.price, r.qty])).toEqual([
      [6000, 2000],
      [5900, 1000],
    ]);
    expect(m.spread).toBe('Spread $0.02');
  });

  it('shows a book that is resyncing, unreliable or crossed softly, with its words', () => {
    const resync = bookModel(book({ synced: false }), false);
    const unreliable = bookModel(book({ reliable: false }), false);
    const crossed = bookModel(book({ asks: [{ price: 4000, qty: 10 }] }), false);
    for (const m of [resync, unreliable, crossed]) expect(m).toMatchObject({ kind: 'ladder', soft: true, sound: false });
    expect(resync).toMatchObject({ view: 'resyncing', warning: 'book resyncing' });
    expect(unreliable).toMatchObject({ view: 'unreliable', warning: 'book unreliable: do not trade on it' });
    expect(crossed).toMatchObject({ view: 'crossed', spread: 'crossed book', mid: '' });
  });

  it('has no mid on a crossed book, and none when a side is empty', () => {
    expect(bookModel(book({ asks: [{ price: 4000, qty: 10 }] }), false)).toMatchObject({ mid: '' });
    expect(bookModel(book({ asks: [] }), false)).toMatchObject({ mid: '' });
  });

  it('has no spread when a side is empty, and a sound book may say so', () => {
    expect(bookModel(book({ asks: [] }), false)).toMatchObject({ kind: 'ladder', spread: 'Spread –', sound: true });
  });

  it('drops the empty-side placeholders ($0 bid, $1 ask) instead of showing them as prices', () => {
    const withPlaceholders = book({ bids: [{ price: 0, qty: 100 }], asks: [{ price: 10000, qty: 100 }] });
    expect(realLevels(withPlaceholders)).toMatchObject({ bids: [], asks: [] });
    const m = bookModel(withPlaceholders, false);
    if (m.kind !== 'ladder') throw new Error('expected a ladder');
    expect(m.ladder.bids).toEqual([]);
    expect(m.ladder.asks).toEqual([]);
    expect(m.spread).toBe('Spread –');
  });

  it('keeps a level only when its price is a whole number from 1 to 9999 and its size is above 0', () => {
    expect(isLevel({ price: 1, qty: 100 })).toBe(true);
    expect(isLevel({ price: 9999, qty: 100 })).toBe(true);
    expect(isLevel({ price: 0, qty: 100 })).toBe(false);
    expect(isLevel({ price: 10000, qty: 100 })).toBe(false);
    expect(isLevel({ price: 4100.5, qty: 100 })).toBe(false);
    expect(isLevel({ price: 4100, qty: 0 })).toBe(false);
    expect(isLevel({ price: 4100, qty: -1 })).toBe(false);
    const edges = book({ bids: [{ price: 1, qty: 5 }, { price: 4100.5, qty: 5 }], asks: [{ price: 9999, qty: 5 }, { price: 4300, qty: 0 }] });
    expect(realLevels(edges)).toMatchObject({ bids: [{ price: 1, qty: 5 }], asks: [{ price: 9999, qty: 5 }] });
  });

  it('shows at most BOOK_LEVELS levels a side and counts the rest as hidden', () => {
    const many = book({ bids: Array.from({ length: 12 }, (_, i) => ({ price: 4100 - i * 10, qty: 100 })) });
    const m = bookModel(many, false);
    if (m.kind !== 'ladder') throw new Error('expected a ladder');
    expect(m.ladder.bids).toHaveLength(BOOK_LEVELS);
    expect(m.ladder.hiddenBids).toBe(12 - BOOK_LEVELS);
  });
});

describe('levelsThatFit', () => {
  it('counts the levels a side that fit the region, from 3 to the hub\'s 20', () => {
    expect(levelsThatFit(52 + 2 * 16 * 6)).toBe(6);
    expect(levelsThatFit(52 + 2 * 16 * 6 + 31)).toBe(6);
    expect(levelsThatFit(100)).toBe(3);
    expect(levelsThatFit(0)).toBe(3);
    expect(levelsThatFit(2000)).toBe(20);
  });
});

describe('dollarText', () => {
  it('writes the quote format: two to four decimals, a dash for none', () => {
    expect(dollarText(4100)).toBe('$0.41');
    expect(dollarText(4120)).toBe('$0.412');
    expect(dollarText(4125)).toBe('$0.4125');
    expect(dollarText(1)).toBe('$0.0001');
    expect(dollarText(0)).toBe('$0.00');
    expect(dollarText(null)).toBe('–');
  });
});

describe('bookGrey and bookDanger', () => {
  const ladder = (over: Partial<LiveBook>) => bookModel(book(over), false);
  it('greys the view when the feed is not live or the book is soft, and only then', () => {
    expect(bookGrey(ladder({}), true)).toBe(false);
    expect(bookGrey(ladder({}), false)).toBe(true);
    expect(bookGrey(ladder({ synced: false }), true)).toBe(true);
    expect(bookGrey(ladder({ reliable: false }), true)).toBe(true);
    expect(bookGrey(bookModel(null, false), true)).toBe(false);
  });

  it('uses the danger tone for a crossed or unreliable book on a live feed only', () => {
    expect(bookDanger(ladder({ asks: [{ price: 4000, qty: 10 }] }), true)).toBe(true);
    expect(bookDanger(ladder({ reliable: false }), true)).toBe(true);
    expect(bookDanger(ladder({ reliable: false }), false)).toBe(false);
    expect(bookDanger(ladder({ synced: false }), true)).toBe(false);
    expect(bookDanger(ladder({}), true)).toBe(false);
    expect(bookDanger(bookModel(null, false), true)).toBe(false);
  });
});

describe('hiddenNote', () => {
  it('says "at least" and that totals count only the rows shown, or nothing when none is hidden', () => {
    expect(hiddenNote({ hiddenAsks: 0, hiddenBids: 0 })).toBe('');
    expect(hiddenNote({ hiddenAsks: 3, hiddenBids: 0 })).toMatch(/^At least 3 more asks and 0 more bids not shown/);
    expect(hiddenNote({ hiddenAsks: 0, hiddenBids: 12 })).toMatch(/totals count only the rows shown/);
  });
});

describe('showBook', () => {
  it('mounts the book once a quote or a book has come, and never beside a refusal', () => {
    expect(showBook({ note: '', received: false, book: null })).toBe(false);
    expect(showBook({ note: '', received: true, book: null })).toBe(true);
    expect(showBook({ note: '', received: false, book: book() })).toBe(true);
    expect(showBook({ note: 'refused', received: true, book: book() })).toBe(false);
  });
});

describe('noBook', () => {
  it('mirrors prices, swaps the sides and keeps the flags', () => {
    const n = noBook(book({ reliable: false }));
    expect(n.bids[0]).toEqual({ price: 5700, qty: 500 });
    expect(n.asks[0]).toEqual({ price: 5900, qty: 1000 });
    expect(n).toMatchObject({ synced: true, reliable: false, unavailable: false });
  });
});

describe('bookNote', () => {
  it('speaks only when there is something to say, the feed not being live first', () => {
    expect(bookNote(bookModel(null, false), true)).toBe('Waiting for the order book.');
    expect(bookNote(bookModel(book({ unavailable: true }), false), true)).toBe('Kalshi sent no order book for this market.');
    expect(bookNote(bookModel(book(), false), true)).toBe('');
    expect(bookNote(bookModel(book(), false), false)).toBe('The live feed is not live: this book may be old.');
    expect(bookNote(bookModel(book({ synced: false }), false), true)).toBe('book resyncing');
  });
});
