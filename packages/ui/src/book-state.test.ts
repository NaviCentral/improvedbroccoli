import { describe, expect, it } from 'vitest';
import type { LiveBook } from '@improvedbroccoli/protocol';
import { bookView, bookWords, isSoft, type BookView } from './book-state';

const book = (over: Partial<LiveBook> = {}): LiveBook => ({
  bids: [{ price: 4100, qty: 100 }],
  asks: [{ price: 4300, qty: 100 }],
  synced: true,
  reliable: true,
  unavailable: false,
  ...over,
});

describe('bookView', () => {
  it('waits for a book that has not arrived, and never calls it empty', () => {
    expect(bookView(null)).toBe('waiting');
  });

  it('is ok for a synced, reliable, uncrossed book', () => {
    expect(bookView(book())).toBe('ok');
  });

  it('is unavailable when Kalshi sent none, whatever else the flags say', () => {
    expect(bookView(book({ unavailable: true }))).toBe('unavailable');
    expect(bookView(book({ unavailable: true, synced: false }))).toBe('unavailable');
    expect(bookView(book({ unavailable: true, reliable: false, bids: [], asks: [] }))).toBe('unavailable');
  });

  it('is resyncing when not synced and old levels remain', () => {
    expect(bookView(book({ synced: false }))).toBe('resyncing');
    expect(bookView(book({ synced: false, asks: [] }))).toBe('resyncing');
    expect(bookView(book({ synced: false, bids: [] }))).toBe('resyncing');
  });

  it('waits, not resyncs, when not synced and there are no levels at all', () => {
    expect(bookView(book({ synced: false, bids: [], asks: [] }))).toBe('waiting');
  });

  it('says resyncing, not crossed, for old levels that cross', () => {
    expect(bookView(book({ synced: false, bids: [{ price: 4400, qty: 1 }] }))).toBe('resyncing');
  });

  it('says resyncing even when also unreliable', () => {
    expect(bookView(book({ synced: false, reliable: false }))).toBe('resyncing');
  });

  it('is crossed when the best bid is above the best ask', () => {
    expect(bookView(book({ bids: [{ price: 4400, qty: 1 }] }))).toBe('crossed');
  });

  it('is crossed when the best bid equals the best ask', () => {
    expect(bookView(book({ bids: [{ price: 4300, qty: 1 }] }))).toBe('crossed');
  });

  it('is not crossed one unit below', () => {
    expect(bookView(book({ bids: [{ price: 4299, qty: 1 }] }))).toBe('ok');
  });

  it('judges crossing by the first level of each side only', () => {
    expect(
      bookView(
        book({
          bids: [
            { price: 4100, qty: 1 },
            { price: 4500, qty: 1 },
          ],
        }),
      ),
    ).toBe('ok');
  });

  it('says crossed ahead of unreliable', () => {
    expect(bookView(book({ bids: [{ price: 4400, qty: 1 }], reliable: false }))).toBe('crossed');
  });

  it('is unreliable when synced and uncrossed but not trusted', () => {
    expect(bookView(book({ reliable: false }))).toBe('unreliable');
  });

  it('is ok with one side empty, and does not call that crossed', () => {
    expect(bookView(book({ bids: [] }))).toBe('ok');
    expect(bookView(book({ asks: [] }))).toBe('ok');
  });

  it('is ok with both sides empty when synced and reliable, unreliable when not', () => {
    expect(bookView(book({ bids: [], asks: [] }))).toBe('ok');
    expect(bookView(book({ bids: [], asks: [], reliable: false }))).toBe('unreliable');
  });
});

describe('isSoft', () => {
  it.each<[BookView, boolean]>([
    ['waiting', false],
    ['unavailable', false],
    ['ok', false],
    ['resyncing', true],
    ['crossed', true],
    ['unreliable', true],
  ])('%s is %s', (view, soft) => {
    expect(isSoft(view)).toBe(soft);
  });
});

describe('bookWords', () => {
  it('has nothing to say for waiting and ok', () => {
    expect(bookWords('waiting')).toBeNull();
    expect(bookWords('ok')).toBeNull();
  });

  it('warns that the book is unavailable', () => {
    expect(bookWords('unavailable')).toEqual({ text: 'book unavailable', tone: 'warning' });
  });

  it('warns that the book is resyncing', () => {
    expect(bookWords('resyncing')).toEqual({ text: 'book resyncing', tone: 'warning' });
  });

  it('tells the owner not to trade on a crossed book', () => {
    expect(bookWords('crossed')).toEqual({ text: 'book crossed: do not trade on it', tone: 'danger' });
  });

  it('tells the owner not to trade on an unreliable book', () => {
    expect(bookWords('unreliable')).toEqual({ text: 'book unreliable: do not trade on it', tone: 'danger' });
  });
});
