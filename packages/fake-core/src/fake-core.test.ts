import { DEFAULT_SETTINGS, type CoreToUi } from '@improvedbroccoli/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeCore } from './fake-core';

const NOW = 1_800_000_000_000;

function setup() {
  const sent: CoreToUi[] = [];
  const timers = new Map<number, () => void>();
  let next = 1;
  const core = new FakeCore({
    send: (m) => sent.push(m),
    now: () => NOW,
    setTimer: (fn) => {
      const h = next++;
      timers.set(h, fn);
      return h;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
  });
  return { core, sent, timers };
}

let current: FakeCore | undefined;
afterEach(() => {
  current?.stop();
  current = undefined;
});
function made() {
  const s = setup();
  current = s.core;
  return s;
}

const ofType = <T extends CoreToUi['type']>(sent: CoreToUi[], type: T) => sent.filter((m): m is Extract<CoreToUi, { type: T }> => m.type === type);

describe('FakeCore', () => {
  it('answers settings-load with the fresh profile defaults and the request id', () => {
    const { core, sent } = made();
    core.receive({ type: 'settings-load', id: 7 });
    expect(sent).toEqual([{ type: 'settings', id: 7, settings: DEFAULT_SETTINGS }]);
    expect(core.received).toEqual([{ type: 'settings-load', id: 7 }]);
  });

  it('keeps the settings a save sent and loads them back; refuses a set that is not usable; a test may set them', () => {
    const { core, sent } = made();
    const changed = { ...DEFAULT_SETTINGS, valueAgainst: 'mine' as const, gridColumns: ['outcome', 'bid'] };
    core.receive({ type: 'settings-save', id: 1, settings: changed });
    expect(sent.at(-1)).toEqual({ type: 'settings', id: 1, settings: changed });
    core.receive({ type: 'settings-load', id: 2 });
    expect(sent.at(-1)).toEqual({ type: 'settings', id: 2, settings: changed });
    // A set the validator refuses never gets as far as the save (the message check refuses it first) and is not kept.
    core.receive({ type: 'settings-save', id: 3, settings: { ...changed, gridColumns: ['outcome', 'outcome'] } });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 3, message: 'invalid request' });
    expect(core.settings).toEqual(changed);
    core.settings = { ...DEFAULT_SETTINGS, replaceDefault: 'new' };
    core.receive({ type: 'settings-load', id: 4 });
    expect(sent.at(-1)).toMatchObject({ type: 'settings', id: 4, settings: { replaceDefault: 'new' } });
  });

  it('finds the added markets whose ticker or title holds the text, ignoring case, and says the catalog is not filling', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1', title: 'Will it rain?' });
    core.addMarket({ ticker: 'KXBBB-2' });
    core.receive({ type: 'search', id: 1, text: 'RAIN', limit: 10 });
    core.receive({ type: 'search', id: 2, text: 'kxbbb', limit: 10 });
    core.receive({ type: 'search', id: 3, text: 'nothing like it', limit: 10 });
    const results = ofType(sent, 'search-result');
    expect(results.map((r) => [r.id, r.hits.map((h) => h.ticker), r.filling])).toEqual([
      [1, ['KXAAA-1'], false],
      [2, ['KXBBB-2'], false],
      [3, [], false],
    ]);
    expect(results[0]?.hits[0]).toMatchObject({ ticker: 'KXAAA-1', title: 'Will it rain?', status: 'active' });
    expect(results[1]?.hits[0]?.title).toBe('Fake market KXBBB-2');
  });

  it('answers a market request with its info, or not-found as the real channel words it', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1', yesBid: 4000, yesAsk: 4200, last: 4100 });
    core.receive({ type: 'market', id: 1, ticker: 'KXAAA-1', refresh: true });
    core.receive({ type: 'market', id: 2, ticker: 'KXNONE-9', refresh: false });
    const found = ofType(sent, 'market')[0];
    expect(found).toMatchObject({ id: 1, refreshed: true, market: { ticker: 'KXAAA-1', status: 'active', yesBid: 4000, yesAsk: 4200, lastPrice: 4100, tickStep: 100, stale: false } });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 2, message: 'Kalshi has no such market or candles', code: 'not-found' });
  });

  it('sends a live subscription its whole state at once, then each setQuote, and nothing after unsubscribe', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.receive({ type: 'live-subscribe', id: 5, ticker: 'KXAAA-1', periodMinutes: 1, book: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'live',
      id: 5,
      ticker: 'KXAAA-1',
      quote: { last: 4900, yesBid: 4700, yesAsk: 5100 },
      marketStatus: null, // the real hub's first push is often all-null
      bar: null,
      recording: false,
      book: { bids: [{ price: 4700, qty: 1000 }], asks: [{ price: 5100, qty: 1000 }], synced: true, reliable: true, unavailable: false },
    });
    core.setQuote('KXAAA-1', { yesBid: 4800 });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ type: 'live', id: 5, quote: { yesBid: 4800, yesAsk: 5100 }, book: { bids: [{ price: 4800, qty: 1000 }] } });
    core.receive({ type: 'live-unsubscribe', id: 5 });
    core.setQuote('KXAAA-1', { yesBid: 4900 });
    expect(sent).toHaveLength(2);
  });

  it('leaves the book and bar out of a quote-only subscription, and gives an unknown ticker an empty quote', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false, bars: false });
    core.receive({ type: 'live-subscribe', id: 2, ticker: 'KXNONE-9', periodMinutes: 1, book: false, bars: false });
    expect(sent[0]).not.toHaveProperty('book');
    expect(sent[0]).not.toHaveProperty('bar');
    expect(sent[1]).toMatchObject({ id: 2, quote: { last: null, yesBid: null, yesAsk: null }, marketStatus: null });
  });

  it('refuses an invalid message as the real channel does: recorded in rejected, answered `invalid request` when it has an id', () => {
    const { core, sent } = made();
    core.receive({ type: 'market', id: 3, ticker: 'bad ticker!', refresh: true });
    core.receive({ type: 'no-such-type', id: 4 });
    core.receive('nonsense');
    core.receive(null);
    expect(core.rejected).toHaveLength(4);
    expect(core.received).toEqual([]);
    expect(sent).toEqual([{ type: 'error', id: 3, message: 'invalid request' }]);
  });

  it('answers a message it does not do with an error carrying its id', () => {
    const { core, sent } = made();
    core.receive({ type: 'watchlist-load', id: 9 });
    expect(sent).toEqual([{ type: 'error', id: 9, message: 'not in the fake core' }]);
    expect(core.received).toHaveLength(1);
  });

  it('while silent records the message but answers and pushes nothing, and does not hold the drops', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.silent = true;
    core.receive({ type: 'settings-load', id: 1 });
    core.receive({ type: 'live-subscribe', id: 2, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
    core.setQuote('KXAAA-1', { last: 5000 });
    core.setFeed('reconnecting', 'lost');
    core.receive({ type: 'market', id: 3, ticker: 'bad ticker!', refresh: true });
    expect(core.received.map((m) => m.type)).toEqual(['settings-load', 'live-subscribe']);
    expect(core.rejected).toHaveLength(1);
    expect(sent).toEqual([]);
    core.silent = false;
    expect(sent).toEqual([]);
    core.setQuote('KXAAA-1', { last: 5100 });
    expect(sent).toHaveLength(1); // the subscription was kept while silent
    expect(sent[0]).toMatchObject({ type: 'live', id: 2, quote: { last: 5100 } });
  });

  it('reset forgets every subscription and sends the feed state', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
    sent.length = 0;
    core.reset();
    expect(sent).toEqual([{ type: 'feed', state: 'live', detail: 'connected' }]);
    core.setQuote('KXAAA-1', { last: 5000 });
    expect(sent).toHaveLength(1);
    // The old id is free again.
    core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
    expect(sent).toHaveLength(2);
    core.setFeed('reconnecting', 'lost');
    core.reset();
    expect(sent.at(-1)).toEqual({ type: 'feed', state: 'reconnecting', detail: 'lost' });
  });

  it('hands ticket and account messages to the trading side, and reset drops its subscriptions', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.receive({ type: 'ticket-subscribe', id: 11, ticker: 'KXAAA-1' });
    core.receive({ type: 'account-subscribe', id: 12 });
    expect(ofType(sent, 'ticket-state').map((m) => m.id)).toEqual([11, 11]); // the first state, then the one with the position, as the real core's
    expect(ofType(sent, 'account-state').map((m) => m.id)).toEqual([12]);
    expect(sent.some((m) => m.type === 'error')).toBe(false);
    core.reset();
    sent.length = 0;
    core.trading.setPosition('KXAAA-1', 100);
    expect(sent).toEqual([]);
  });

  it('lets the trading side read the added market quote', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1', yesBid: 4000, yesAsk: 4200 });
    core.receive({
      type: 'ticket-preview',
      id: 20,
      intent: { ticker: 'KXAAA-1', side: 'yes', action: 'buy', price: 4300, count: 100 },
    });
    const reply = ofType(sent, 'ticket-preview-result')[0];
    expect(reply?.id).toBe(20);
    // A buy at 4300 is above the market's ask (4200): it would cross the market's own book.
    expect(reply?.preview).toMatchObject({ kind: 'ok', wouldCross: true });
    core.receive({ type: 'ticket-preview', id: 21, intent: { ticker: 'KXAAA-1', side: 'yes', action: 'buy', price: 4100, count: 100 } });
    expect(ofType(sent, 'ticket-preview-result')[1]?.preview).toMatchObject({ kind: 'ok', wouldCross: false });
  });

  it('builds the day cap, $10', () => {
    const sent: CoreToUi[] = [];
    const core = new FakeCore({ send: (m) => sent.push(m), now: () => NOW });
    core.addMarket({ ticker: 'KXAAA-1', yesBid: 4000, yesAsk: 4200 });
    core.receive({ type: 'ticket-preview', id: 1, intent: { ticker: 'KXAAA-1', side: 'yes', action: 'buy', price: 4100, count: 100 } });
    core.stop();
    const p = ofType(sent, 'ticket-preview-result')[0]?.preview;
    expect(p?.kind === 'ok' ? p.dayCap : null).toBe(10_000_000);
  });

  it('gives the trading side the feed state setFeed last set', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1', yesBid: 4000, yesAsk: 4200 });
    core.setFeed('reconnecting', 'lost');
    core.receive({ type: 'ticket-preview', id: 1, intent: { ticker: 'KXAAA-1', side: 'yes', action: 'buy', price: 4100, count: 100 } });
    expect(ofType(sent, 'ticket-preview-result')[0]?.preview).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
  });

  it('drops a request whose id is a running subscription, as the real channel does, but lets the unsubscribes through', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.receive({ type: 'live-subscribe', id: 5, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
    core.receive({ type: 'ticket-subscribe', id: 6, ticker: 'KXAAA-1' });
    core.receive({ type: 'account-subscribe', id: 7 });
    sent.length = 0;
    const intent = { ticker: 'KXAAA-1', side: 'yes' as const, action: 'buy' as const, price: 4100, count: 100 };
    for (const id of [5, 6, 7]) {
      core.receive({ type: 'settings-load', id });
      core.receive({ type: 'search', id, text: 'kx', limit: 10 });
      core.receive({ type: 'market', id, ticker: 'KXAAA-1', refresh: false });
      core.receive({ type: 'ticket-preview', id, intent });
      core.receive({ type: 'ticket-place', id, intent });
    }
    expect(sent).toEqual([]);
    core.receive({ type: 'ticket-unsubscribe', id: 6 });
    core.receive({ type: 'settings-load', id: 6 });
    expect(sent).toHaveLength(1); // the unsubscribe freed the id
    expect(sent[0]).toMatchObject({ type: 'settings', id: 6 });
  });

  it('stops for good: nothing recorded or answered, nothing pushed, the trading side stopped', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: 'KXAAA-1' });
    core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
    core.receive({ type: 'account-subscribe', id: 2 });
    sent.length = 0;
    const receivedBefore = core.received.length;
    core.stop();
    core.receive({ type: 'settings-load', id: 3 });
    core.receive({ type: 'market', id: 4, ticker: 'bad ticker!', refresh: true });
    core.setQuote('KXAAA-1', { last: 5000 });
    core.setFeed('reconnecting', 'lost');
    core.trading.setPosition('KXAAA-1', 100);
    expect(core.received).toHaveLength(receivedBefore);
    expect(core.rejected).toEqual([]);
    expect(sent).toEqual([]);
  });

  describe('setStatus', () => {
    it('changes the status the market read, the search and the ticket checks see, and pushes nothing', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      sent.length = 0;
      core.setStatus('KXAAA-1', 'closed');
      expect(sent).toEqual([]);
      core.receive({ type: 'market', id: 2, ticker: 'KXAAA-1', refresh: false });
      expect(ofType(sent, 'market')[0]?.market.status).toBe('closed');
      const intent = { ticker: 'KXAAA-1', side: 'yes' as const, action: 'buy' as const, price: 4100, count: 100 };
      core.receive({ type: 'ticket-preview', id: 3, intent });
      expect(ofType(sent, 'ticket-preview-result')[0]?.preview).toEqual({ kind: 'unavailable', reason: 'market-not-active' });
      core.setStatus('KXAAA-1', 'active');
      core.receive({ type: 'ticket-preview', id: 4, intent });
      expect(ofType(sent, 'ticket-preview-result')[1]?.preview).toMatchObject({ kind: 'ok' });
    });

    it('is not moved by the live lifecycle word, which the checks do not judge', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.setQuote('KXAAA-1', { liveStatus: { status: 'closed', result: null } });
      core.receive({ type: 'ticket-preview', id: 1, intent: { ticker: 'KXAAA-1', side: 'yes', action: 'buy', price: 4100, count: 100 } });
      expect(ofType(sent, 'ticket-preview-result')[0]?.preview).toMatchObject({ kind: 'ok' });
    });

    it('throws for a market the fake core does not have', () => {
      const { core } = made();
      expect(() => core.setStatus('KXNONE-9', 'closed')).toThrow('no market KXNONE-9');
    });
  });

  describe('search as the catalog store', () => {
    const hitsOf = (sent: CoreToUi[], id: number) => ofType(sent, 'search-result').find((r) => r.id === id)?.hits.map((h) => h.ticker);

    it('finds nothing for empty or whitespace text', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.receive({ type: 'search', id: 1, text: '', limit: 10 });
      core.receive({ type: 'search', id: 2, text: '   ', limit: 10 });
      expect(hitsOf(sent, 1)).toEqual([]);
      expect(hitsOf(sent, 2)).toEqual([]);
    });

    it('orders by volume24h descending, then ticker ascending, then applies the limit', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXM-C', volume24h: 10 });
      core.addMarket({ ticker: 'KXM-B', volume24h: 10 });
      core.addMarket({ ticker: 'KXM-A', volume24h: 5 });
      core.addMarket({ ticker: 'KXM-D', volume24h: 500 });
      core.addMarket({ ticker: 'KXM-E', volume24h: null });
      core.receive({ type: 'search', id: 1, text: 'kxm', limit: 10 });
      core.receive({ type: 'search', id: 2, text: 'kxm', limit: 2 });
      expect(hitsOf(sent, 1)).toEqual(['KXM-D', 'KXM-B', 'KXM-C', 'KXM-A', 'KXM-E']);
      expect(hitsOf(sent, 2)).toEqual(['KXM-D', 'KXM-B']);
      expect(ofType(sent, 'search-result')[0]?.hits[0]?.volume24h).toBe(500);
    });

    it('uses at most 6 words', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1', title: 'one two three four five six' });
      core.receive({ type: 'search', id: 1, text: 'one two three four five six', limit: 10 });
      core.receive({ type: 'search', id: 2, text: 'one two three four five six nowhere', limit: 10 }); // the 7th word is ignored
      core.receive({ type: 'search', id: 3, text: 'nowhere one two three four five six', limit: 10 }); // the 1st is not
      expect(hitsOf(sent, 1)).toEqual(['KXAAA-1']);
      expect(hitsOf(sent, 2)).toEqual(['KXAAA-1']);
      expect(hitsOf(sent, 3)).toEqual([]);
    });
  });

  describe('the live status', () => {
    it('is null in the first push by default, and the spec sets it', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.addMarket({ ticker: 'KXBBB-2', liveStatus: { status: 'closed', result: null } });
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      core.receive({ type: 'live-subscribe', id: 2, ticker: 'KXBBB-2', periodMinutes: 1, book: false });
      expect(sent[0]).toMatchObject({ id: 1, marketStatus: null });
      expect(sent[1]).toMatchObject({ id: 2, marketStatus: { status: 'closed', result: null } });
    });

    it('is pushed by setQuote only when given, and is kept for later subscriptions', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      core.setQuote('KXAAA-1', { last: 5000 });
      expect(sent[1]).not.toHaveProperty('marketStatus');
      core.setQuote('KXAAA-1', { liveStatus: { status: 'settled', result: 'yes' } });
      expect(sent[2]).toMatchObject({ type: 'live', id: 1, marketStatus: { status: 'settled', result: 'yes' } });
      core.receive({ type: 'live-subscribe', id: 2, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      expect(sent[3]).toMatchObject({ id: 2, marketStatus: { status: 'settled', result: 'yes' } });
      core.setQuote('KXAAA-1', { liveStatus: null });
      expect(sent[4]).toMatchObject({ marketStatus: null });
    });
  });

  describe('the catalog names and the quote numbers a spec sets', () => {
    it('names the event and series by default, and the spec sets them (null too), in the market reply and the search hits', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.addMarket({ ticker: 'KXBBB-2', eventTicker: 'KXBBB', eventTitle: null, seriesTitle: 'A series' });
      core.receive({ type: 'market', id: 1, ticker: 'KXAAA-1', refresh: false });
      core.receive({ type: 'market', id: 2, ticker: 'KXBBB-2', refresh: false });
      core.receive({ type: 'search', id: 3, text: 'kx', limit: 10 });
      const [a, b] = ofType(sent, 'market');
      expect(a?.market).toMatchObject({ eventTicker: 'FAKEEVT-KXAAA-1', eventTitle: 'Fake event KXAAA-1', seriesTitle: 'Fake series' });
      expect(b?.market).toMatchObject({ eventTicker: 'KXBBB', eventTitle: null, seriesTitle: 'A series' });
      const hits = ofType(sent, 'search-result')[0]!.hits;
      expect(hits.find((h) => h.ticker === 'KXAAA-1')?.eventTicker).toBe('FAKEEVT-KXAAA-1');
      expect(hits.find((h) => h.ticker === 'KXBBB-2')?.eventTicker).toBe('KXBBB');
    });

    it('sets the volume, open interest and ts of the market reply and the live quote', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.addMarket({ ticker: 'KXBBB-2', volume: 7, openInterest: null, ts: null });
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      core.receive({ type: 'live-subscribe', id: 2, ticker: 'KXBBB-2', periodMinutes: 1, book: false });
      core.receive({ type: 'market', id: 3, ticker: 'KXBBB-2', refresh: false });
      expect(sent[0]).toMatchObject({ id: 1, quote: { volume: 100000, openInterest: 50000, ts: NOW / 1000 } });
      expect(sent[1]).toMatchObject({ id: 2, quote: { volume: 7, openInterest: null, ts: null } });
      expect(ofType(sent, 'market')[0]?.market).toMatchObject({ volume: 7, openInterest: null });
    });
  });

  describe('heard: false', () => {
    it('sends the hub empty quote, no status and a null book on the first push, and setQuote marks the market heard', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1', heard: false, liveStatus: { status: 'closed', result: null } });
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: true });
      expect(sent[0]).toMatchObject({
        id: 1,
        quote: { last: null, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: null },
        marketStatus: { status: 'closed', result: null },
        book: null,
      });
      core.setQuote('KXAAA-1', { last: 5000 });
      expect(sent[1]).toMatchObject({ id: 1, quote: { last: 5000, yesBid: 4700, yesAsk: 5100, volume: 100000, openInterest: 50000 } });
      expect((sent[1] as { book: unknown }).book).toMatchObject({ synced: true });
    });

    it('leaves the status null when none is set, as a hub that has heard nothing', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1', heard: false });
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      expect(sent[0]).toMatchObject({ id: 1, marketStatus: null, quote: { volume: null } });
      expect(sent[0]).not.toHaveProperty('book');
    });
  });

  describe('one set of ids', () => {
    it('drops a live-subscribe whose id a ticket or account subscription holds, and does not answer an invalid message with it', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.receive({ type: 'ticket-subscribe', id: 11, ticker: 'KXAAA-1' });
      core.receive({ type: 'account-subscribe', id: 12 });
      sent.length = 0;
      core.receive({ type: 'live-subscribe', id: 11, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      core.receive({ type: 'live-subscribe', id: 12, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      expect(sent).toEqual([]);
      core.setQuote('KXAAA-1', { last: 5000 });
      expect(ofType(sent, 'live')).toEqual([]);
      core.receive({ type: 'market', id: 11, ticker: 'bad ticker!', refresh: true });
      expect(sent).toEqual([]);
      core.receive({ type: 'market', id: 13, ticker: 'bad ticker!', refresh: true });
      expect(sent).toEqual([{ type: 'error', id: 13, message: 'invalid request' }]);
    });

    it('drops a ticket or account subscribe whose id a live subscription holds', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.receive({ type: 'live-subscribe', id: 5, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      sent.length = 0;
      core.receive({ type: 'ticket-subscribe', id: 5, ticker: 'KXAAA-1' });
      core.receive({ type: 'account-subscribe', id: 5 });
      expect(sent).toEqual([]);
      expect(core.trading.has(5)).toBe(false);
    });
  });

  describe('refuseLive', () => {
    it('answers a live-subscribe with an error of those words, holds no subscription, and stops when cleared', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1' });
      core.refuseLive = 'live data is not available';
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false });
      expect(sent).toEqual([{ type: 'error', id: 1, message: 'live data is not available' }]);
      core.setQuote('KXAAA-1', { last: 5000 });
      expect(sent).toHaveLength(1);
      core.refuseLive = null;
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false }); // the same id is free: the refused one was never held
      expect(sent[1]).toMatchObject({ type: 'live', id: 1 });
    });
  });

  describe('bookLevels', () => {
    const levels = (n: number, from: number, step: number) => Array.from({ length: n }, (_, i) => ({ price: from + step * i, qty: 100 }));
    const deep = { bids: levels(30, 4000, -10), asks: levels(30, 4100, 10), synced: true, reliable: true, unavailable: false };

    it('keeps the top 20 levels of each side by default, and the subscription count when it says', () => {
      const { core, sent } = made();
      core.addMarket({ ticker: 'KXAAA-1', book: deep });
      core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: true });
      core.receive({ type: 'live-subscribe', id: 2, ticker: 'KXAAA-1', periodMinutes: 1, book: true, bookLevels: 3 });
      const [a, b] = ofType(sent, 'live');
      expect(a?.book?.bids).toEqual(deep.bids.slice(0, 20));
      expect(a?.book?.asks).toEqual(deep.asks.slice(0, 20));
      expect(b?.book?.bids).toEqual(deep.bids.slice(0, 3));
      expect(b?.book?.asks).toEqual(deep.asks.slice(0, 3));
      core.setQuote('KXAAA-1', { last: 4050 });
      const pushes = ofType(sent, 'live').slice(2);
      expect(pushes.map((m) => m.book?.bids.length)).toEqual([20, 3]);
    });
  });

  describe('faults', () => {
    it('collects what receive caught, and receive still does not throw', () => {
      const { core } = made();
      expect(core.faults).toEqual([]);
      core.trading.has = () => {
        throw new Error('boom');
      };
      expect(() => core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXAAA-1', periodMinutes: 1, book: false })).not.toThrow();
      expect(core.faults).toHaveLength(1);
      expect((core.faults[0] as Error).message).toBe('boom');
    });
  });
});
