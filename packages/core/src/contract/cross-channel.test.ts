import { FakeCore } from '@improvedbroccoli/fake-core/core';
import { DEFAULT_SETTINGS, type CoreToUi, type LiveBook } from '@improvedbroccoli/protocol';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DataChannel, type LiveService } from '../data-channel';
import { SettingsStore } from '../settings-store';
import { NOW, dir, dropped, failures, reply, sent, services, useChannelFixture } from '../data-channel-test-support';
import { harness, ticker as tickerMessage } from '../live/hub-test-support';
import { shapeDifference } from './shape';

// The cross-check of the data channel's own replies (KaDesk's decision 62 point 4): the real `DataChannel`, with the catalog, the live hub and the
// settings it is built with in data-channel-requests.test.ts, data-channel-live-subscriptions.test.ts and data-channel-stores.test.ts,
// against the fake core (packages/fake-core) given the same market. Both are sent the same window messages, and what each sends back is
// paired: the pair must have the same shape (shape.ts), and the values that must agree are compared too. Synthetic data only.

useChannelFixture();

const MARKET = 'KXSYNBUSY-TODAY-T55';
const SEARCH_WORDS = 'busy index above 55';

type Msg<T extends CoreToUi['type']> = Extract<CoreToUi, { type: T }>;

/** The fake core and what it has sent so far. */
function fakeCore(): { core: FakeCore; sent: CoreToUi[] } {
  const out: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => out.push(m), now: () => NOW * 1000 });
  return { core, sent: out };
}

/** The first message the fake core sent for this id. */
function fakeReply(out: CoreToUi[], id: number): CoreToUi {
  const found = out.find((m) => 'id' in m && m.id === id);
  if (!found) throw new Error(`the fake core sent nothing for ${id}`);
  return found;
}

/** Fails with the pair's name and the first path that differs. */
function expectSameShape(pair: string, real: unknown, fake: unknown): void {
  expect(shapeDifference(real, fake), `the pair "${pair}": real vs fake`).toBeUndefined();
}

describe('the data channel and the fake core, given the same market', () => {
  let fake: ReturnType<typeof fakeCore>;
  let settings: SettingsStore;

  /** The real channel, with the settings store as data-channel-stores.test.ts builds it. */
  const realChannel = () => new DataChannel({ send: (m) => sent.push(m), services: () => services, settings: () => settings, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });

  /** Looks the market up on the real channel (id 900), and gives the fake core the same market: ticker, title, series, event, status, volume and prices. */
  async function sameMarket(c: DataChannel): Promise<Msg<'market'>> {
    c.handle({ type: 'market', id: 900, ticker: MARKET, refresh: false });
    const m = (await reply(900)) as Msg<'market'>;
    fake.core.addMarket({
      ticker: m.market.ticker,
      title: m.market.title,
      eventTicker: m.market.eventTicker,
      eventTitle: m.market.eventTitle,
      seriesTitle: m.market.seriesTitle,
      status: m.market.status,
      yesBid: m.market.yesBid,
      yesAsk: m.market.yesAsk,
      last: m.market.lastPrice,
      volume24h: m.market.volume24h,
    });
    return m;
  }

  /** The same message to both cores, and the real core's reply and the fake core's. */
  async function both(c: DataChannel, message: { id: number } & Record<string, unknown>): Promise<{ real: CoreToUi; fake: CoreToUi }> {
    c.handle(message);
    fake.core.receive(message);
    return { real: await reply(message.id), fake: fakeReply(fake.sent, message.id) };
  }

  beforeEach(() => {
    fake = fakeCore();
    settings = new SettingsStore({ dir: path.join(dir, 'settings'), readRetryMs: 1 });
  });

  it('settings-load: the same shape, and the defaults on a first start', async () => {
    const c = realChannel();
    const { real, fake: f } = await both(c, { type: 'settings-load', id: 1 });
    expectSameShape('settings', real, f);
    expect(real).toMatchObject({ type: 'settings', id: 1, settings: DEFAULT_SETTINGS });
    expect((f as Msg<'settings'>).settings).toEqual((real as Msg<'settings'>).settings);
    // The page's settings, on both cores: the grid's default columns, value against fair, Enter replaces, alerts sound.
    for (const m of [real, f]) expect((m as Msg<'settings'>).settings).toMatchObject({ gridColumns: null, valueAgainst: 'fair', replaceDefault: 'replace', alertSounds: true });
  });

  it('a search a word of the market hits: the same shape, the market among the hits, as the same hit', async () => {
    const c = realChannel();
    await sameMarket(c);
    const { real, fake: f } = await both(c, { type: 'search', id: 2, text: SEARCH_WORDS, limit: 10 });
    expectSameShape('search-result (a hit)', real, f);
    const r = real as Msg<'search-result'>;
    const k = f as Msg<'search-result'>;
    expect(r.hits.map((h) => h.ticker)).toEqual([MARKET]);
    expect(k.hits.map((h) => h.ticker)).toEqual([MARKET]);
    expect(k.hits[0]).toMatchObject({ ticker: r.hits[0]!.ticker, title: r.hits[0]!.title, status: r.hits[0]!.status, volume24h: r.hits[0]!.volume24h });
    expect(k.filling).toBe(r.filling);
    expect(k.hits[0]!.eventTicker).toBe(r.hits[0]!.eventTicker); // the catalog's event (KXSYNBUSY-TODAY), given to the fake core
  });

  it('a search with no text: the same shape, no hits, the same filling flag', async () => {
    const c = realChannel();
    await sameMarket(c);
    const { real, fake: f } = await both(c, { type: 'search', id: 3, text: '', limit: 10 });
    expectSameShape('search-result (empty text)', real, f);
    expect((real as Msg<'search-result'>).hits).toEqual([]);
    expect((f as Msg<'search-result'>).hits).toEqual([]);
    expect((f as Msg<'search-result'>).filling).toBe((real as Msg<'search-result'>).filling);
  });

  it('a search nothing matches: the same shape and no hits on both', async () => {
    const c = realChannel();
    await sameMarket(c);
    const { real, fake: f } = await both(c, { type: 'search', id: 4, text: 'zzzzqq', limit: 10 });
    expectSameShape('search-result (no match)', real, f);
    expect(real).toEqual({ type: 'search-result', id: 4, hits: [], filling: false, series: null, perps: [] });
    expect(f).toEqual({ type: 'search-result', id: 4, hits: [], filling: false, series: null, perps: [] });
  });

  it('a market both know: the same shape', async () => {
    const c = realChannel();
    await sameMarket(c);
    const { real, fake: f } = await both(c, { type: 'market', id: 5, ticker: MARKET, refresh: false });
    expectSameShape('market', real, f);
  });

  it('a market both know: the same ticker, title, status and prices, and the same refreshed flag', async () => {
    const c = realChannel();
    await sameMarket(c);
    const { real, fake: f } = await both(c, { type: 'market', id: 5, ticker: MARKET, refresh: false });
    const r = real as Msg<'market'>;
    const k = f as Msg<'market'>;
    expect(k.refreshed).toBe(r.refreshed);
    expect(k.market).toMatchObject({ ticker: r.market.ticker, eventTicker: r.market.eventTicker, eventTitle: r.market.eventTitle, seriesTitle: r.market.seriesTitle, title: r.market.title, status: r.market.status, yesBid: r.market.yesBid, yesAsk: r.market.yesAsk, lastPrice: r.market.lastPrice, volume24h: r.market.volume24h });
  });

  it('a market nobody has: the same shape, the same words and the not-found code', async () => {
    const c = realChannel();
    await sameMarket(c);
    const { real, fake: f } = await both(c, { type: 'market', id: 6, ticker: 'KXNOPE-1', refresh: false });
    expectSameShape('error (unknown market)', real, f);
    expect(real).toEqual({ type: 'error', id: 6, message: 'Kalshi has no such market or candles', code: 'not-found' });
    expect(f).toEqual(real);
  });

  it("an invalid message with an id: the same shape, and the same words, 'invalid request'", async () => {
    const c = realChannel();
    await sameMarket(c);
    const { real, fake: f } = await both(c, { type: 'market', id: 7, ticker: 12345, refresh: false });
    expectSameShape('error (invalid request)', real, f);
    expect(real).toEqual({ type: 'error', id: 7, message: 'invalid request' });
    expect(f).toEqual(real);
  });

  it('a message of a kind nobody knows, with an id: both answer or both stay silent', async () => {
    const c = realChannel();
    sent.length = 0;
    c.handle({ type: 'nonsense', id: 8 });
    fake.core.receive({ type: 'nonsense', id: 8 });
    const real = sent.find((m) => 'id' in m && m.id === 8);
    const f = fake.sent.find((m) => 'id' in m && m.id === 8);
    if (real === undefined || f === undefined) expect(f, 'the real core and the fake core must both answer or both stay silent').toBe(real);
    else {
      expectSameShape('error (unknown type)', real, f);
      expect(f).toEqual(real);
    }
  });

  it('the feed on attach: the same shape and the same state, from a channel with a live hub and from a fake core that starts', () => {
    const { hub } = harness();
    const live: LiveService = {
      subscribe: (id, spec, push) => hub.subscribe(id, spec, push),
      onFeedState: (l) => {
        l('live', 'connected'); // the core's first call of its listener: the state the feed is in now
        return () => undefined;
      },
    };
    sent.length = 0;
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, onDrop: (r) => dropped.push(r) });
    fake.core.reset(); // a new port: the feed's state is sent, as on attach
    const real = sent.find((m) => m.type === 'feed');
    const f = fake.sent.find((m) => m.type === 'feed');
    expect(real).toBeDefined();
    expect(f).toBeDefined();
    expectSameShape('feed', real, f);
    expect(f).toEqual(real);
    c.close();
    hub.stop();
  });

  it('a live-subscribe with a book: the first live push has the same shape, for the same market', async () => {
    // The real hub (live/hub.ts) behind the real channel, on a fake clock; the feed holds one book and the hub has seen one ticker message.
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    const { hub, setBook } = harness();
    const book: LiveBook = { bids: [{ price: 4700, qty: 1000 }], asks: [{ price: 5100, qty: 1000 }], synced: true, reliable: true, unavailable: false };
    // The feed's own book carries its best levels too (live/order-book.ts); the window's LiveBook doesn't.
    setBook({ ...book, bestBid: book.bids[0] ?? null, bestAsk: book.asks[0] ?? null });
    const live: LiveService = { subscribe: (id, spec, push) => hub.subscribe(id, spec, push), onFeedState: () => () => undefined };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, onDrop: (r) => dropped.push(r) });
    try {
      fake.core.addMarket({ ticker: MARKET, yesBid: 4700, yesAsk: 5100, last: 4900, book });
      const message = { type: 'live-subscribe', id: 10, ticker: MARKET, periodMinutes: 60, book: true };
      sent.length = 0;
      c.handle(message);
      fake.core.receive(message);
      // The hub keeps a market's ticker messages only while it is shown (or lingering), so the feed's message comes after the subscription.
      hub.onData(tickerMessage({ ticker: MARKET, last: 4900, yesBid: 4700, yesAsk: 5100, volume: 100000, openInterest: 50000, ts: NOW }));
      await vi.advanceTimersByTimeAsync(300); // the hub's first flush
      const real = sent.find((m) => m.type === 'live' && m.id === 10) as Msg<'live'> | undefined;
      const f = fakeReply(fake.sent, 10) as Msg<'live'>;
      expect(real, 'the real hub pushed').toBeDefined();
      expectSameShape('live (first push)', real, f);
      expect(f.ticker).toBe(real!.ticker);
      expect(f.book).toEqual(real!.book);
      expect(f.quote).toMatchObject({ last: real!.quote!.last, yesBid: real!.quote!.yesBid, yesAsk: real!.quote!.yesAsk });
    } finally {
      c.close();
      hub.stop();
      vi.useRealTimers();
    }
  });

  it('a live-subscribe for a market the hub holds nothing of: the same shape of push, and no book unless asked for', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    const { hub } = harness();
    const live: LiveService = { subscribe: (id, spec, push) => hub.subscribe(id, spec, push), onFeedState: () => () => undefined };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, onDrop: (r) => dropped.push(r) });
    try {
      fake.core.addMarket({ ticker: MARKET, yesBid: null, yesAsk: null, last: null, volume24h: null, book: null, heard: false });
      const message = { type: 'live-subscribe', id: 11, ticker: MARKET, periodMinutes: 60, book: false };
      sent.length = 0;
      c.handle(message);
      fake.core.receive(message);
      await vi.advanceTimersByTimeAsync(300);
      const real = sent.find((m) => m.type === 'live' && m.id === 11) as Msg<'live'> | undefined;
      const f = fakeReply(fake.sent, 11) as Msg<'live'>;
      expect(real, 'the real hub pushed').toBeDefined();
      expectSameShape('live (first push, no book, no quote)', real, f);
      expect('book' in real!).toBe(false);
      expect('book' in f).toBe(false);
      expect(f.quote).toEqual(real!.quote); // the hub's empty quote, every field null
    } finally {
      c.close();
      hub.stop();
      vi.useRealTimers();
    }
  });
});
