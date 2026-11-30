import { describe, expect, it } from 'vitest';
import type { LiveBook, TicketIntent, TicketPreview } from '@improvedbroccoli/protocol';
import { costOf, dayCapFor, PER_ORDER_CAP, placeRefusal, previewOf, slippageOf } from './fake-checks';
import type { CheckContext, FakeMarketState } from './fake-checks';

const T = 'KXFAKE-26DEC-T1';

function bookOf(bid: number | null, ask: number | null, over: Partial<LiveBook> = {}): LiveBook {
  return {
    bids: bid === null ? [] : [{ price: bid, qty: 1000 }],
    asks: ask === null ? [] : [{ price: ask, qty: 1000 }],
    synced: true,
    reliable: true,
    unavailable: false,
    ...over,
  };
}

function marketOf(bid: number | null, ask: number | null, o: { last?: number | null; tickStep?: number | null; status?: string; book?: LiveBook | null } = {}): FakeMarketState {
  return {
    info: {
      ticker: T,
      eventTicker: 'KXFAKE-26DEC',
      title: 'A fake market',
      yesSubTitle: 'Yes',
      eventTitle: null,
      seriesTitle: null,
      category: null,
      status: o.status ?? 'active',
      openTs: null,
      closeTs: null,
      expirationTs: null,
      settlementTs: null,
      result: null,
      lastPrice: null,
      yesBid: bid,
      yesAsk: ask,
      volume: null,
      volume24h: null,
      openInterest: null,
      tickStep: o.tickStep === undefined ? 100 : o.tickStep,
      syncedAt: 0,
      stale: false,
    },
    quote: { last: o.last ?? null, yesBid: bid, yesAsk: ask, volume: null, openInterest: null, ts: null },
    book: o.book === undefined ? bookOf(bid, ask) : o.book,
    liveStatus: null,
  };
}

function ctxOf(market: FakeMarketState | null, o: Partial<CheckContext> = {}): CheckContext {
  return { market, feed: 'live', account: 0, spent: 0, fee: 0, ...o };
}

const buyYes = (price: number, count = 100): TicketIntent => ({ ticker: T, side: 'yes', action: 'buy', price, count });

function unavailableReason(p: TicketPreview): string {
  if (p.kind !== 'unavailable') throw new Error('expected unavailable');
  return p.reason;
}
function ok(p: TicketPreview): Extract<TicketPreview, { kind: 'ok' }> {
  if (p.kind !== 'ok') throw new Error(`expected ok, got ${p.reason}`);
  return p;
}

describe('dayCapFor', () => {
  it('is 10_000_000, $10, in every run', () => {
    expect(dayCapFor()).toBe(10_000_000);
  });
});

describe('costOf', () => {
  it('is the paid limit times the count for buy and sell, YES and NO', () => {
    expect(costOf({ ticker: T, side: 'yes', action: 'buy', price: 4000, count: 100 })).toBe(4000 * 100);
    expect(costOf({ ticker: T, side: 'yes', action: 'sell', price: 4000, count: 100 })).toBe(6000 * 100); // an ask: $1 less the price
    expect(costOf({ ticker: T, side: 'no', action: 'buy', price: 3000, count: 100 })).toBe(3000 * 100); // a NO buy pays its own price
    expect(costOf({ ticker: T, side: 'no', action: 'sell', price: 3000, count: 100 })).toBe(7000 * 100); // a NO sell is a bid at 7000 and pays 7000
  });
});

describe('previewOf: the unavailable reasons, in the real order', () => {
  const reason = (intent: TicketIntent, ctx: CheckContext): string => unavailableReason(previewOf(intent, ctx));

  it('market-unreadable: an unknown market, first of all', () => {
    expect(reason(buyYes(4000), ctxOf(null, { account: null }))).toBe('market-unreadable');
  });

  it('market-not-active: a status that is not active', () => {
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100, { status: 'closed' }), { account: null }))).toBe('market-not-active');
  });

  it('judges the read status only: a live lifecycle word is not judged', () => {
    const m = marketOf(4700, 5100);
    m.liveStatus = { status: 'inactive', result: null };
    expect(previewOf(buyYes(4000), ctxOf(m)).kind).toBe('ok');
    const closed = marketOf(4700, 5100, { status: 'closed' });
    closed.liveStatus = { status: 'active', result: null };
    expect(reason(buyYes(4000), ctxOf(closed))).toBe('market-not-active');
  });

  it('off-grid: a YES price off the tick, after the status', () => {
    expect(reason(buyYes(4050), ctxOf(marketOf(4700, 5100), { account: null }))).toBe('off-grid');
    expect(reason(buyYes(4050), ctxOf(marketOf(4700, 5100, { status: 'closed' })))).toBe('market-not-active');
  });

  it('off-grid: a NO price is judged as its YES price', () => {
    expect(reason({ ticker: T, side: 'no', action: 'buy', price: 4050, count: 100 }, ctxOf(marketOf(4700, 5100)))).toBe('off-grid');
    expect(previewOf({ ticker: T, side: 'no', action: 'buy', price: 4000, count: 100 }, ctxOf(marketOf(4700, 5100))).kind).toBe('ok');
  });

  it('off-grid: an unknown tick is no grid', () => {
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100, { tickStep: null })))).toBe('off-grid');
  });

  it('over-per-order-cap: a count over the cap, after the grid', () => {
    expect(PER_ORDER_CAP).toBe(100);
    expect(reason(buyYes(4000, 101), ctxOf(marketOf(4700, 5100), { account: null }))).toBe('over-per-order-cap');
    expect(reason(buyYes(4050, 101), ctxOf(marketOf(4700, 5100)))).toBe('off-grid');
    expect(previewOf(buyYes(4000, 100), ctxOf(marketOf(4700, 5100))).kind).toBe('ok');
  });

  it('no-subaccount: no account, after the cap and before the book', () => {
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100), { account: null }))).toBe('no-subaccount');
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: null }), { account: null }))).toBe('no-subaccount');
  });

  it('no-live-book: no book, the feed not live, an unreliable, an unsynced or an unavailable book', () => {
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: null })))).toBe('no-live-book');
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100), { feed: 'reconnecting' }))).toBe('no-live-book');
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: bookOf(4700, 5100, { reliable: false }) })))).toBe('no-live-book');
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: bookOf(4700, 5100, { synced: false }) })))).toBe('no-live-book');
    expect(reason(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: bookOf(4700, 5100, { unavailable: true }) })))).toBe('no-live-book');
  });
});

describe('previewOf: the figures', () => {
  it('answers ok with the cost, the day, the cap and the payoff', () => {
    const p = ok(previewOf(buyYes(4000), ctxOf(marketOf(4700, 5100), { spent: 2_000_000 })));
    expect(p.maxCost).toBe(400_000);
    expect(p.maxFee).toBe(0);
    expect(p.dayCostBefore).toBe(2_000_000);
    expect(p.dayCostAfter).toBe(2_400_000);
    expect(p.dayCap).toBe(10_000_000);
    expect(p.overCap).toBe(false);
    expect(p.wouldCross).toBe(false);
    expect(p).not.toHaveProperty('band'); // a resting order has no band (fluffyfiesta's decision 28), and no slippage limit
    expect(p).not.toHaveProperty('slippage');
    expect(p.payoff).toEqual({ kind: 'value', payout: 1_000_000, profitIfRight: 600_000, maxLoss: 400_000 });
  });

  it('counts the fee in the day, the payoff and overCap', () => {
    const p = ok(previewOf(buyYes(4000), ctxOf(marketOf(4700, 5100), { spent: 9_500_000, fee: 150_000 })));
    expect(p.maxFee).toBe(150_000);
    expect(p.dayCostAfter).toBe(9_500_000 + 400_000 + 150_000);
    expect(p.dayCap).toBe(10_000_000);
    expect(p.overCap).toBe(true);
    expect(p.payoff).toEqual({ kind: 'value', payout: 1_000_000, profitIfRight: 450_000, maxLoss: 550_000 });
    // Exactly at the cap is not over it.
    expect(ok(previewOf(buyYes(4000), ctxOf(marketOf(4700, 5100), { spent: 9_450_000, fee: 150_000 }))).overCap).toBe(false);
  });

  it('judges wouldCross on the live book, not the quote', () => {
    const m = marketOf(1000, 2000, { book: bookOf(4700, 5100) });
    expect(ok(previewOf(buyYes(5100), ctxOf(m))).wouldCross).toBe(true);
    expect(ok(previewOf(buyYes(5000), ctxOf(m))).wouldCross).toBe(false);
    expect(ok(previewOf({ ticker: T, side: 'yes', action: 'sell', price: 4700, count: 100 }, ctxOf(m))).wouldCross).toBe(true);
    expect(ok(previewOf({ ticker: T, side: 'yes', action: 'sell', price: 4800, count: 100 }, ctxOf(m))).wouldCross).toBe(false);
    // A NO buy at 5300 is a YES ask at 4700: it meets the best bid. At 5200 it is an ask at 4800.
    expect(ok(previewOf({ ticker: T, side: 'no', action: 'buy', price: 5300, count: 100 }, ctxOf(m))).wouldCross).toBe(true);
    expect(ok(previewOf({ ticker: T, side: 'no', action: 'buy', price: 5200, count: 100 }, ctxOf(m))).wouldCross).toBe(false);
  });

  it('does not cross with the opposing side empty', () => {
    expect(ok(previewOf(buyYes(9000), ctxOf(marketOf(4700, null, { book: bookOf(4700, null), last: 9000 })))).wouldCross).toBe(false);
  });
});

describe('placeRefusal', () => {
  const refusal = (intent: TicketIntent, ctx: CheckContext): string | null => placeRefusal(intent, ctx);

  it('is null for an order that would be placed', () => {
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100)))).toBeNull();
  });

  it('no-subaccount: no account, first', () => {
    expect(refusal(buyYes(4000), ctxOf(null, { account: null }))).toBe('no-subaccount');
  });

  it('book-not-live: an unknown market has no live book, after no-subaccount', () => {
    expect(refusal(buyYes(4000), ctxOf(null))).toBe('book-not-live');
  });

  it('judges the read status only on a place too', () => {
    const m = marketOf(4700, 5100);
    m.liveStatus = { status: 'closed', result: null };
    expect(refusal(buyYes(4000), ctxOf(m))).toBeNull();
    const closed = marketOf(4700, 5100, { status: 'closed' });
    closed.liveStatus = { status: 'active', result: null };
    expect(refusal(buyYes(4000), ctxOf(closed))).toBe('market-not-active');
  });

  it('book-not-live: an unheard book, a feed not live, an unreliable, unsynced or unavailable book; the guard runs before the market is read', () => {
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: null, status: 'closed' })))).toBe('book-not-live');
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100, { status: 'closed' }), { feed: 'connecting' }))).toBe('book-not-live');
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: bookOf(4700, 5100, { reliable: false }) })))).toBe('book-not-live');
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: bookOf(4700, 5100, { synced: false }) })))).toBe('book-not-live');
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100, { book: bookOf(4700, 5100, { unavailable: true }) })))).toBe('book-not-live');
  });

  it('market-not-active, then off-grid, then per-order-cap', () => {
    expect(refusal(buyYes(4050, 101), ctxOf(marketOf(4700, 5100, { status: 'closed' })))).toBe('market-not-active');
    expect(refusal(buyYes(4050, 101), ctxOf(marketOf(4700, 5100)))).toBe('off-grid');
    expect(refusal(buyYes(4000, 101), ctxOf(marketOf(4700, 5100)))).toBe('per-order-cap');
  });

  it('daily-cap: spent plus cost plus fee over the cap', () => {
    // cost 400_000: exactly at the cap is placed, one over is refused.
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100), { spent: 9_600_000 }))).toBeNull();
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100), { spent: 9_600_001 }))).toBe('daily-cap');
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100), { spent: 9_500_000, fee: 100_001 }))).toBe('daily-cap');
    expect(refusal(buyYes(4000), ctxOf(marketOf(4700, 5100), { spent: 9_500_000, fee: 100_000 }))).toBeNull();
  });

  it('a resting order has no band (fluffyfiesta\'s decision 28): far from the middle, behind its side, or on a one-sided book with no last trade, it is placed', () => {
    const m = marketOf(2000, 8001, { tickStep: 1 });
    expect([7000, 3000, 1000].map((p) => refusal(buyYes(p), ctxOf(m)))).toEqual([null, null, null]);
    expect(refusal({ ticker: T, side: 'no', action: 'buy', price: 3000, count: 100 }, ctxOf(m))).toBeNull();
    expect(refusal(buyYes(9000), ctxOf(marketOf(4700, null, { book: bookOf(4700, null), last: null })))).toBeNull();
    expect(refusal(buyYes(9000), ctxOf(marketOf(4700, 5100), { spent: 10_000_000 }))).toBe('daily-cap');
  });

  it('would-cross: a resting order that meets the live book, the quote ignored', () => {
    const m = marketOf(1000, 2000, { book: bookOf(4700, 5100) });
    expect(refusal(buyYes(5100), ctxOf(m))).toBe('would-cross');
    expect(refusal(buyYes(5000), ctxOf(m))).toBeNull();
    expect(refusal({ ticker: T, side: 'yes', action: 'sell', price: 4700, count: 100 }, ctxOf(m))).toBe('would-cross');
    expect(refusal({ ticker: T, side: 'no', action: 'buy', price: 5300, count: 100 }, ctxOf(m))).toBe('would-cross');
  });

  it('book-not-live at check 11: a resting order on a locked or crossed book, before would-cross; a one-sided book is judged by would-cross', () => {
    expect(refusal(buyYes(4000), ctxOf(marketOf(5000, 5000)))).toBe('book-not-live');
    expect(refusal(buyYes(5200), ctxOf(marketOf(5100, 4700)))).toBe('book-not-live');
    expect(refusal(buyYes(5000), ctxOf(marketOf(4700, 5100), { spent: 10_000_000 }))).toBe('daily-cap');
    expect(refusal(buyYes(5000), ctxOf(marketOf(5100, 4700), { spent: 10_000_000 }))).toBe('daily-cap'); // the caps come first
    expect(refusal({ ticker: T, side: 'yes', action: 'sell', price: 4700, count: 100 }, ctxOf(marketOf(4700, null)))).toBe('would-cross');
    expect(refusal(buyYes(9000), ctxOf(marketOf(4700, null)))).toBeNull();
  });

  it('post-only (cut 4): only an explicit false places a crossing order; true or absent is would-cross; the caps and check 11 still come first', () => {
    const m = marketOf(4700, 5100);
    expect([false, true, undefined].map((p) => placeRefusal(buyYes(5100), ctxOf(m), false, p))).toEqual([null, 'would-cross', 'would-cross']);
    expect([false, true].map((p) => placeRefusal(buyYes(5100), ctxOf(m, { spent: 9_490_001 }), false, p))).toEqual(['daily-cap', 'daily-cap']);
    expect(placeRefusal(buyYes(5100), ctxOf(m, { spent: 9_490_000 }), false, false)).toBeNull(); // exactly at the cap
    expect(placeRefusal(buyYes(5100, 101), ctxOf(m), false, false)).toBe('per-order-cap');
    expect(placeRefusal(buyYes(5200), ctxOf(marketOf(5100, 5100)), false, false)).toBe('book-not-live');
  });

  it('agrees with the preview: it refuses a daily-cap order that the preview marks overCap', () => {
    const ctx = ctxOf(marketOf(4700, 5100), { spent: 9_700_000 });
    expect(ok(previewOf(buyYes(4000), ctx)).overCap).toBe(true);
    expect(refusal(buyYes(4000), ctx)).toBe('daily-cap');
  });
});

describe('a take (Kenning\'s decision 46, fluffyfiesta\'s decision 28), as the real core judges it', () => {
  const take = (intent: TicketIntent, ctx: CheckContext): string | null => placeRefusal(intent, ctx, true);
  const m = marketOf(4700, 5100);
  const sellYes = (price: number): TicketIntent => ({ ticker: T, side: 'yes', action: 'sell', price, count: 100 });
  const noBuy = (price: number): TicketIntent => ({ ticker: T, side: 'no', action: 'buy', price, count: 100 });

  it('the limit is 3 grid steps through the better of the shown price and the best opposite price, in the order side\'s terms', () => {
    expect(slippageOf(buyYes(5100), m)).toEqual({ kind: 'limit', price: 5400 });
    expect(slippageOf(buyYes(5000), m)).toEqual({ kind: 'limit', price: 5300 }); // the shown price is the better
    expect(slippageOf(buyYes(5600), m)).toEqual({ kind: 'limit', price: 5400 }); // the best ask is the better
    expect(slippageOf(sellYes(4700), m)).toEqual({ kind: 'limit', price: 4400 });
    expect(slippageOf(sellYes(4800), m)).toEqual({ kind: 'limit', price: 4500 });
    expect(slippageOf(noBuy(5300), m)).toEqual({ kind: 'limit', price: 5600 }); // a YES ask at 4700, its limit 4400: 56 cents NO
    expect(slippageOf(buyYes(5100), marketOf(4700, 5100, { tickStep: 1 }))).toEqual({ kind: 'limit', price: 5103 });
  });

  it('stops at the grid\'s end, so it may be fewer ticks', () => {
    expect(slippageOf(buyYes(9800), marketOf(9700, 9800))).toEqual({ kind: 'limit', price: 9900 });
    expect(slippageOf(sellYes(200), marketOf(200, 300))).toEqual({ kind: 'limit', price: 100 });
    expect(slippageOf(buyYes(9900), marketOf(9800, 9900))).toEqual({ kind: 'limit', price: 9900 });
  });

  it('nothing-to-fill with the opposite side empty; unreadable for a crossed or locked book or a better price off the grid', () => {
    expect(slippageOf(buyYes(5100), marketOf(4700, null, { book: bookOf(4700, null) }))).toEqual({ kind: 'nothing-to-fill' });
    expect(slippageOf(buyYes(5100), marketOf(5100, 4700, { book: bookOf(5100, 4700) }))).toEqual({ kind: 'unreadable' });
    expect(slippageOf(buyYes(5100), marketOf(5100, 5100, { book: bookOf(5100, 5100) }))).toEqual({ kind: 'unreadable' });
    expect(slippageOf(buyYes(5200), marketOf(4700, 5150, { book: bookOf(4700, 5150) }))).toEqual({ kind: 'unreadable' }); // the best ask
    expect(slippageOf(buyYes(4950), m)).toEqual({ kind: 'unreadable' }); // the shown price
    expect(slippageOf(buyYes(5150), m)).toEqual({ kind: 'unreadable' }); // the shown price off the grid, the best ask on it
  });

  it('the take preview carries the limit, its cost and the day priced at it; a resting preview carries none', () => {
    const p = ok(previewOf(buyYes(5100), ctxOf(m, { spent: 1_000_000 }), true));
    expect(p.slippage).toEqual({ kind: 'limit', price: 5400 });
    expect([p.maxCost, p.dayCostAfter, p.payoff]).toEqual([540_000, 1_540_000, { kind: 'value', payout: 1_000_000, profitIfRight: 460_000, maxLoss: 540_000 }]);
    expect(ok(previewOf(sellYes(4700), ctxOf(m), true)).maxCost).toBe(560_000);
    expect(ok(previewOf(buyYes(5100), ctxOf(m))).slippage).toBeUndefined();
    // wouldCross is judged at the shown price, as the real core's is, not at the limit: a shown 50 cents on 47/51 does not cross (Take off).
    expect(ok(previewOf(buyYes(5000), ctxOf(m), true)).wouldCross).toBe(false);
    const empty = ok(previewOf(buyYes(5100), ctxOf(marketOf(4700, null, { book: bookOf(4700, null) })), true));
    expect([empty.slippage, empty.maxCost]).toEqual([{ kind: 'nothing-to-fill' }, 510_000]);
  });

  it('goes at its limit: not-crossing only when the best opposite price moved more than 3 ticks from the shown one; never would-cross', () => {
    expect(take(buyYes(5100), ctxOf(m))).toBeNull();
    expect(take(buyYes(4800), ctxOf(m))).toBeNull(); // its limit 5100 meets the ask
    expect(take(buyYes(4700), ctxOf(m))).toBe('not-crossing'); // its limit 5000 does not
    expect(take(sellYes(5000), ctxOf(m))).toBeNull();
    expect(take(sellYes(5100), ctxOf(m))).toBe('not-crossing');
    expect(take(noBuy(4900), ctxOf(m))).toBe('not-crossing'); // a YES ask at 5100, its limit 4800
    expect(placeRefusal(buyYes(5100), ctxOf(m))).toBe('would-cross');
  });

  it('the press refuses first (book-not-live, nothing-to-fill, off-grid), then the caps at the cost of the limit, then check 11 (off-grid), then 13', () => {
    expect(take(buyYes(5100), ctxOf(m, { spent: 9_460_000 }))).toBeNull(); // 540_000 at the limit: exactly the cap
    expect(take(buyYes(5100), ctxOf(m, { spent: 9_460_001 }))).toBe('daily-cap');
    expect(take(buyYes(5100, PER_ORDER_CAP + 100), ctxOf(m))).toBe('per-order-cap');
    expect(take(buyYes(5100), ctxOf(marketOf(4700, null, { book: bookOf(4700, null) })))).toBe('nothing-to-fill');
    expect(take(buyYes(5100), ctxOf(marketOf(5100, 4700, { book: bookOf(5100, 4700) })))).toBe('book-not-live');
    expect(take(buyYes(4950), ctxOf(m))).toBe('off-grid'); // the shown price is the better, off the grid
    // the best ask is the better, but the shown price is off the grid: refused at the press, as its preview is (ticket-band.ts `takeLimit`)
    expect([take(buyYes(5150), ctxOf(m)), take(sellYes(4650), ctxOf(m)), unavailableReason(previewOf(buyYes(5150), ctxOf(m), true))]).toEqual(['off-grid', 'off-grid', 'off-grid']);
    // the press refuses before the gateway's checks: an empty opposite side or an unheard book outranks the per-order cap, the account and the status
    expect(take(buyYes(5100, PER_ORDER_CAP + 100), ctxOf(marketOf(4700, null, { book: bookOf(4700, null) })))).toBe('nothing-to-fill');
    expect(take(buyYes(5100, PER_ORDER_CAP + 100), ctxOf(m, { feed: 'reconnecting', account: null }))).toBe('book-not-live');
    expect(take(buyYes(5100), ctxOf(marketOf(4700, 5100, { status: 'closed' }), { account: null }))).toBe('no-subaccount');
    // the limit 5400 is on the grid; the best ask off it fails check 11, after the caps
    expect(take(buyYes(5100), ctxOf(marketOf(4700, 5150, { book: bookOf(4700, 5150) })))).toBe('off-grid');
    expect(take(buyYes(5100, PER_ORDER_CAP + 100), ctxOf(marketOf(4700, 5150, { book: bookOf(4700, 5150) })))).toBe('per-order-cap');
  });
});
