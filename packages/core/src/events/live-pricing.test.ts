import { describe, expect, it } from 'vitest';
import { referencePrice } from '../pricing/fair';
import type { PayoutResult } from '../pricing/types';
import { liveBook } from './fixtures';
import { applyLive, bookStateOf, isBookLive, livePricing, NO_LIVE, type HeldLive } from './live-pricing';

// SYNTHETIC data only.

const PAYS: PayoutResult = { kind: 'pays-one-dollar' };
const READ = { status: 'active', result: null, lastPrice: 4400 };
const QUOTE = { last: 4700, yesBid: 4000, yesAsk: 4800, volume: 100, openInterest: 50, ts: 1 };

describe('a live book', () => {
  it('is live only when in sync, reliable and available', () => {
    expect(isBookLive(liveBook([[4000, 100]], [[4800, 100]]))).toBe(true);
    expect(isBookLive(null)).toBe(false);
    expect(isBookLive(liveBook([[4000, 100]], [[4800, 100]], { reliable: false }))).toBe(false);
    expect(isBookLive(liveBook([[4000, 100]], [[4800, 100]], { synced: false }))).toBe(false);
    expect(isBookLive(liveBook([[4000, 100]], [[4800, 100]], { unavailable: true }))).toBe(false);
  });

  it('is named as the grid shows it', () => {
    expect(bookStateOf(null)).toBe('waiting');
    expect(bookStateOf(liveBook([], [], { synced: false, reliable: false }))).toBe('waiting');
    expect(bookStateOf(liveBook([[4000, 100]], [], { synced: false, reliable: false }))).toBe('unreliable');
    expect(bookStateOf(liveBook([[4000, 100]], [[4800, 100]], { reliable: false }))).toBe('unreliable');
    expect(bookStateOf(liveBook([], [], { synced: false, reliable: false, unavailable: true }))).toBe('unavailable');
    expect(bookStateOf(liveBook([], []))).toBe('live');
  });
});

describe('livePricing', () => {
  it('takes the best bid and ask of a live book, whatever order its levels come in', () => {
    const p = livePricing(READ, { ...NO_LIVE, book: liveBook([[3900, 10], [4100, 20], [4000, 30]], [[5000, 5], [4800, 7], [4900, 9]]) }, PAYS);
    expect(p.bestBid).toEqual({ price: 4100, qty: 20 });
    expect(p.bestAsk).toEqual({ price: 4800, qty: 7 });
    expect(p.book.live).toBe(true);
    expect(p.book.bids).toHaveLength(3);
    expect(p.quote).toMatchObject({ bookLive: true, bid: 4100, ask: 4800 });
    expect(p.state).toEqual({ payout: PAYS, status: 'active', book: p.book });
  });

  it('carries no prices from a book that is not live', () => {
    for (const flags of [{ reliable: false }, { synced: false }, { unavailable: true }]) {
      const p = livePricing(READ, { ...NO_LIVE, book: liveBook([[4000, 100]], [[4800, 100]], flags) }, PAYS);
      expect(p.book).toEqual({ live: false, bids: [], asks: [] });
      expect(p.bestBid).toBeNull();
      expect(p.bestAsk).toBeNull();
      expect(p.quote).toMatchObject({ bookLive: false, bid: null, ask: null });
      expect(referencePrice(p.quote)).toEqual({ kind: 'none', reason: 'book-not-live' });
    }
  });

  it('gives an empty side as null', () => {
    const p = livePricing(READ, { ...NO_LIVE, book: liveBook([], [[4800, 100]]) }, PAYS);
    expect(p.bestBid).toBeNull();
    expect(p.quote.bid).toBeNull();
    expect(p.quote.ask).toBe(4800);
  });

  it("takes the hub's status over the read's, and the read's when the hub has none", () => {
    expect(livePricing(READ, { ...NO_LIVE, status: { status: 'inactive', result: null } }, PAYS).status).toBe('inactive');
    expect(livePricing(READ, NO_LIVE, PAYS).status).toBe('active');
    const settled = livePricing(READ, { ...NO_LIVE, status: { status: 'determined', result: 'yes' } }, PAYS);
    expect(settled.result).toBe('yes');
    expect(settled.state.status).toBe('determined');
    expect(settled.quote.status).toBe('determined');
  });

  it("takes the grid's last trade from the ticker, and the read's until the ticker speaks", () => {
    expect(livePricing(READ, { ...NO_LIVE, quote: QUOTE }, PAYS).last).toBe(4700);
    expect(livePricing(READ, { ...NO_LIVE, quote: { ...QUOTE, last: null } }, PAYS).last).toBe(4400);
    expect(livePricing(READ, NO_LIVE, PAYS).last).toBe(4400);
    expect(livePricing({ ...READ, lastPrice: null }, NO_LIVE, PAYS).last).toBeNull();
  });

  it("gives the pricing the ticker's last trade only, never the read's", () => {
    expect(livePricing(READ, { ...NO_LIVE, quote: QUOTE }, PAYS).quote.lastTrade).toBe(4700);
    expect(livePricing(READ, { ...NO_LIVE, quote: QUOTE }, PAYS).lastTrade).toBe(4700);
    expect(livePricing(READ, { ...NO_LIVE, quote: { ...QUOTE, last: null } }, PAYS).quote.lastTrade).toBeNull();
    expect(livePricing(READ, NO_LIVE, PAYS).quote.lastTrade).toBeNull();
    expect(livePricing(READ, NO_LIVE, PAYS).lastTrade).toBeNull();
  });

  it('prices a market only when the live status and the read status are both active', () => {
    const book = liveBook([[4000, 100]], [[4800, 100]]);
    const live = (status: string): HeldLive => ({ ...NO_LIVE, book, status: { status, result: null } });
    const ok = livePricing(READ, live('active'), PAYS);
    expect(ok.state.status).toBe('active');
    expect(ok.state.book.live).toBe(true);
    expect(ok.quote).toMatchObject({ status: 'active', bookLive: true, bid: 4000, ask: 4800 });
    // The feed says it is not active: the pricing sees that status and no book; the grid still has the live book and the live status.
    const paused = livePricing(READ, live('inactive'), PAYS);
    expect(paused.status).toBe('inactive');
    expect(paused.state).toEqual({ payout: PAYS, status: 'inactive', book: { live: false, bids: [], asks: [] } });
    expect(paused.quote).toMatchObject({ status: 'inactive', bookLive: false, bid: null, ask: null });
    expect(paused.bestBid).toEqual({ price: 4000, qty: 100 });
    expect(referencePrice(paused.quote)).toEqual({ kind: 'none', reason: 'not-active' });
    // The read says it is not active while the feed says active: the grid shows the live status, the pricing the read's.
    const stale = livePricing({ ...READ, status: 'closed' }, live('active'), PAYS);
    expect(stale.status).toBe('active');
    expect(stale.state).toEqual({ payout: PAYS, status: 'closed', book: { live: false, bids: [], asks: [] } });
    expect(stale.quote).toMatchObject({ status: 'closed', bookLive: false, bid: null, ask: null });
    // With no live status, the read's alone decides.
    expect(livePricing({ ...READ, status: 'closed' }, { ...NO_LIVE, book }, PAYS).state.status).toBe('closed');
    expect(livePricing(READ, { ...NO_LIVE, book }, PAYS).state.status).toBe('active');
  });
});

describe('applyLive', () => {
  it('keeps what a push leaves out, and takes what it carries, a null included', () => {
    const book = liveBook([[4000, 100]], []);
    let held = applyLive(NO_LIVE, { type: 'live', id: -1, ticker: 'T', quote: QUOTE, marketStatus: { status: 'active', result: null }, book });
    held = applyLive(held, { type: 'live', id: -1, ticker: 'T', recording: false });
    expect(held).toEqual({ quote: QUOTE, status: { status: 'active', result: null }, book });
    held = applyLive(held, { type: 'live', id: -1, ticker: 'T', marketStatus: null, book: null });
    expect(held).toEqual({ quote: QUOTE, status: null, book: null });
  });
});
