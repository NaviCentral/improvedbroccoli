import { type CoreToUi } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { CandleService } from './candle-service';
import { KalshiHttpError, KalshiPublicClient } from './kalshi/client';
import { createMarginClient, type MarginClient } from './kalshi/margin-client';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './kalshi/synthetic';
import { asyncApi } from './storage/testing';
import type { MarketContext } from './storage/catalog-store';
import { createPerpService, PERP_ERRORS, type PerpService } from './perp-service';
import {
  DataChannel,
  type DataChannelOptions,
  describeError,
  infoOf,
  MAX_ACTIVE_REQUESTS,
  MAX_BARS_PER_REQUEST_FROM_UI,
  PERP_LIST_WAIT_MS,
} from './data-channel';
import { NOW, NOT_FILLING, T0, DAY, store, sent, dropped, failures, kalshi, services, setServices, withStore, gate, channel, idle, reply, useChannelFixture } from './data-channel-test-support';

// The data channel's candle and market requests: search, market, candles, cancelling and bad input.

useChannelFixture();

describe('search', () => {
  it('answers from the local catalog', async () => {
    const c = channel();
    c.handle({ type: 'search', id: 1, text: 'busy index above 55', limit: 10 });
    const r = await reply(1);
    expect(r).toMatchObject({ type: 'search-result', id: 1 });
    expect((r as Extract<CoreToUi, { type: 'search-result' }>).hits.map((h) => h.ticker)).toEqual(['KXSYNBUSY-TODAY-T55']);
  });

  it('returns nothing for a search that matches nothing', async () => {
    const c = channel();
    c.handle({ type: 'search', id: 1, text: 'zzzzqq', limit: 10 });
    expect(await reply(1)).toEqual({ type: 'search-result', id: 1, hits: [], filling: false, series: null, perps: [] });
  });

  it("names each hit's event, as the catalog holds it, not a guess from the ticker", async () => {
    const c = channel();
    c.handle({ type: 'search', id: 1, text: 'busy index above 55', limit: 10 });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'search-result' }>;
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]).toMatchObject({ ticker: 'KXSYNBUSY-TODAY-T55', eventTicker: 'KXSYNBUSY-TODAY' });
  });

  it('says whether the catalog is still filling, on a short answer and an empty one', async () => {
    const c = channel();
    c.handle({ type: 'search', id: 1, text: 'busy index above 55', limit: 10 });
    expect(await reply(1)).toMatchObject({ type: 'search-result', filling: false });
    setServices({ ...services!, catalogFilling: async () => true });
    c.handle({ type: 'search', id: 2, text: 'busy index above 55', limit: 10 });
    expect(await reply(2)).toMatchObject({ type: 'search-result', filling: true });
    c.handle({ type: 'search', id: 3, text: 'zzzzqq', limit: 10 });
    expect(await reply(3)).toEqual({ type: 'search-result', id: 3, hits: [], filling: true, series: null, perps: [] });
  });
});

describe('market', () => {
  it('serves a market the catalog holds without asking Kalshi', async () => {
    let asked = 0;
    const real = kalshi.market.bind(kalshi);
    kalshi.market = async (t) => (asked++, real(t));
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', refresh: false });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'market' }>;
    expect(r.refreshed).toBe(false);
    expect(r.market).toMatchObject({ ticker: 'KXSYNBUSY-TODAY-T55', status: 'active', eventTitle: 'Synthetic busy index close', seriesTitle: 'Synthetic busy index' });
    expect(asked).toBe(0);
  });

  it("names the market's event, so a panel that picks a market knows its event", async () => {
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', refresh: false });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'market' }>;
    expect(r.market.eventTicker).toBe('KXSYNBUSY-TODAY');
  });

  it("gives the market's finest tick, and null when the price ranges are unknown", async () => {
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', refresh: false });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'market' }>;
    expect(r.market.tickStep).toBe(100);
    const ctx = (priceRanges: { start: number; end: number; step: number }[]) =>
      ({ market: { ticker: 'X', eventTicker: 'E', title: '', yesSubTitle: '', status: 'active', result: '', priceRanges }, event: null, series: null, stale: false, syncedAt: 0 }) as unknown as MarketContext;
    expect(infoOf(ctx([{ start: 0, end: 100, step: 10 }, { start: 100, end: 9900, step: 100 }, { start: 9900, end: 10000, step: 10 }])).tickStep).toBe(10);
    expect(infoOf(ctx([])).tickStep).toBeNull();
  });

  it('refreshes the quote from Kalshi when asked, and stores it', async () => {
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', refresh: true });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'market' }>;
    expect(r.refreshed).toBe(true);
    expect(r.market.lastPrice).not.toBeNull();
  });

  it('falls back to the catalog record when Kalshi cannot be reached', async () => {
    kalshi.market = async () => {
      throw new KalshiHttpError(503, '/markets/x', 'down');
    };
    kalshi.historicalMarket = kalshi.market;
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', refresh: true });
    expect(await reply(1)).toMatchObject({ type: 'market', refreshed: false });
  });

  it('looks up a settled market the catalog lacks, through the archive', async () => {
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNOLD-CUP-REDS', refresh: false });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'market' }>;
    expect(r.market).toMatchObject({ status: 'finalized', result: 'yes' });
    expect(r.refreshed).toBe(true);
  });

  it('says so, in plain words, for a ticker nobody has', async () => {
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXNOPE-1', refresh: false });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'Kalshi has no such market or candles', code: 'not-found' });
  });

  it('a Kalshi 404 carries code not-found whatever the request, and a 500 or a 429 carries none', async () => {
    const c = channel();
    for (const [status, code] of [[404, 'not-found'], [500, undefined], [429, undefined]] as const) {
      kalshi.market = async () => {
        throw new KalshiHttpError(status, '/markets/x', 'secret response body');
      };
      kalshi.candles = async () => {
        throw new KalshiHttpError(status, '/candlesticks', 'secret response body');
      };
      kalshi.historicalMarket = kalshi.market;
      const base = status * 10;
      c.handle({ type: 'market', id: base + 1, ticker: 'KXNOPE-1', refresh: false }); // a ticker the catalog lacks: nothing to fall back to
      c.handle({ type: 'candles', id: base + 2, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: T0 - DAY, toTs: T0 });
      for (const id of [base + 1, base + 2]) {
        const r = (await reply(id)) as Extract<CoreToUi, { type: 'error' }>;
        expect(r.type).toBe('error');
        expect(r.code).toBe(code);
        expect('code' in r).toBe(code !== undefined); // absent, not undefined
      }
    }
  });
});

describe('candles', () => {
  it('returns bars with their OPEN time, oldest first', async () => {
    const c = channel();
    c.handle({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: T0 - DAY, toTs: T0 });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'candles' }>;
    expect(r.bars.length).toBeGreaterThan(10);
    expect(r.bars.every((b, i) => i === 0 || b.time > r.bars[i - 1]!.time)).toBe(true);
    expect(r.bars.every((b) => b.time >= T0 - DAY && b.time < T0)).toBe(true);
    expect(r.bars.every((b) => b.time % 3600 === 0)).toBe(true);
    expect(r.bars[0]).toMatchObject({ open: expect.any(Number), volume: expect.any(Number) });
  });

  it('reports a failure as a short message with no Kalshi text in it', async () => {
    kalshi.candles = async () => {
      throw new KalshiHttpError(500, '/candlesticks', 'secret response body');
    };
    const c = channel();
    c.handle({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: T0 - DAY, toTs: T0 });
    const r = await reply(1);
    expect(r).toEqual({ type: 'error', id: 1, message: 'Kalshi returned an error (500)' });
    expect(JSON.stringify(r)).not.toContain('secret');
    expect(failures).toEqual(['candles: KalshiHttpError']);
  });

  it('refuses an absurd range with a clear message', async () => {
    const c = channel();
    c.handle({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 1, fromTs: 0, toTs: 4_000_000_000 });
    expect(await reply(1)).toMatchObject({ type: 'error', message: 'that range holds too many bars' });
  });
});

describe('cancelling', () => {
  it('stops a load between windows, sends no reply, and keeps what was fetched', async () => {
    const api = asyncApi(store);
    setServices({ store: api, candles: new CandleService({ client: kalshi, store: api, now: () => NOW }), catalogFilling: NOT_FILLING });
    const c = channel();
    const calls: number[] = [];
    const real = kalshi.candles.bind(kalshi);
    // Cancel while the first of three windows (4,800 one-minute bars each) is in flight.
    kalshi.candles = async (...args) => {
      calls.push(1);
      if (calls.length === 1) c.handle({ type: 'cancel', id: 1 });
      return real(...args);
    };
    c.handle({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 1, fromTs: T0 - 10 * DAY, toTs: T0 - 10 * DAY + 14_400 * 60 });
    await idle(c); // the load ended, because it was cancelled, not because it finished
    expect(sent.find((m) => 'id' in m && m.id === 1)).toBeUndefined();
    expect(calls).toHaveLength(1); // the window in flight finished; the others were never asked for
    expect((await asyncApi(store).getCoverage('KXSYNBUSY-TODAY-T55', 1)).length).toBeGreaterThan(0);
  });

  it('sends no answer to a candles request cancelled after the candle service had finished, though it ignored the signal', async () => {
    const g = gate();
    setServices({
      ...services!,
      candles: {
        load: async () => {
          await g.wait;
          return [];
        },
        market: async () => {
          throw new Error('not asked');
        },
      },
    });
    const c = channel();
    c.handle({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: T0 - DAY, toTs: T0 });
    c.handle({ type: 'cancel', id: 1 });
    g.open();
    await idle(c);
    expect(sent).toEqual([]);
    expect(failures).toEqual([]);
  });

  it('ignores a cancel for something unknown or already answered', async () => {
    const c = channel();
    c.handle({ type: 'cancel', id: 99 });
    c.handle({ type: 'search', id: 1, text: 'busy', limit: 5 });
    await reply(1);
    c.handle({ type: 'cancel', id: 1 });
    expect(sent).toHaveLength(1);
    expect(dropped).toEqual([]);
  });

  it('does no work for a message that arrives after close(): nothing is read, nothing is counted as dropped', async () => {
    const asked: string[] = [];
    withStore({ searchMarkets: async (text) => (asked.push(text), []) });
    const c = channel();
    c.close();
    c.handle({ type: 'search', id: 1, text: 'busy', limit: 5 });
    c.handle({ type: 'nonsense' });
    await idle(c);
    expect(asked).toEqual([]);
    expect(c.dropped).toBe(0);
    expect(dropped).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('close() cancels everything in flight, so no request is made to Kalshi, and silences the channel', async () => {
    const slow = new SyntheticKalshi({ now: () => NOW, latencyMs: 40 });
    const asked: string[] = [];
    const realMarket = slow.market.bind(slow);
    const realHistorical = slow.historicalMarket.bind(slow);
    slow.market = async (t) => (asked.push(t), realMarket(t));
    slow.historicalMarket = async (t) => (asked.push(t), realHistorical(t));
    setServices({ store: asyncApi(store), candles: new CandleService({ client: slow, store: asyncApi(store), now: () => NOW }), catalogFilling: NOT_FILLING });
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNOLD-CUP-REDS', refresh: true });
    c.close();
    c.handle({ type: 'search', id: 2, text: 'busy', limit: 5 });
    await idle(c);
    await new Promise((r) => setTimeout(r, 120)); // longer than the source's delay
    expect(asked).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('bad input', () => {
  it('drops malformed messages, counts them, and never throws or replies', () => {
    const c = channel();
    const garbage: unknown[] = [
      null, undefined, 42, 'hi', [], {}, { type: 'search' }, { type: 'search', id: 'x' },
      { type: 'candles', id: 1, ticker: "x'; drop", periodMinutes: 60, fromTs: 1, toTs: 2 },
      { type: 'market', id: 1, ticker: 'KX', refresh: 'yes' },
      { type: 'subscribe', id: 1, market: 'FAKE-1' },
      { type: 'candles', id: 1, ticker: 'KX', periodMinutes: 60, fromTs: Number.MAX_SAFE_INTEGER, toTs: Infinity },
    ];
    for (const g of garbage) expect(() => c.handle(g)).not.toThrow();
    expect(c.dropped).toBe(garbage.length);
    expect(dropped).toHaveLength(garbage.length);
    // Only a request with a sound type and id is answered (three here), so its sender is not left waiting.
    expect(sent).toEqual([
      { type: 'error', id: 1, message: 'invalid request' },
      { type: 'error', id: 1, message: 'invalid request' },
      { type: 'error', id: 1, message: 'invalid request' },
    ]);
  });

  it('answers a bad request, but not one that reuses the id of a request in flight', async () => {
    setServices({ store: asyncApi(store), candles: new CandleService({ client: new SyntheticKalshi({ now: () => NOW, latencyMs: 30 }), store: asyncApi(store), now: () => NOW }), catalogFilling: NOT_FILLING });
    const c = channel();
    c.handle({ type: 'market', id: 5, ticker: 'KXSYNOLD-CUP-REDS', refresh: true });
    c.handle({ type: 'market', id: 5, ticker: 'not a ticker', refresh: true }); // would settle the wrong request
    expect(sent).toEqual([]);
    await idle(c);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'market', id: 5 });
  });

  it('refuses more than the allowed number of requests at once, and recovers', async () => {
    setServices({ store: asyncApi(store), candles: new CandleService({ client: new SyntheticKalshi({ now: () => NOW, latencyMs: 20 }), store: asyncApi(store), now: () => NOW }), catalogFilling: NOT_FILLING });
    const c = channel();
    for (let id = 1; id <= MAX_ACTIVE_REQUESTS; id++) c.handle({ type: 'market', id, ticker: 'KXSYNOLD-CUP-REDS', refresh: true });
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS);
    c.handle({ type: 'market', id: 1000, ticker: 'KXSYNOLD-CUP-REDS', refresh: true });
    expect(sent).toEqual([{ type: 'error', id: 1000, message: 'too many requests at once; try again shortly' }]);
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS);
    await idle(c);
    c.handle({ type: 'search', id: 1001, text: 'busy', limit: 5 });
    expect(await reply(1001)).toMatchObject({ type: 'search-result' });
  });

  it('refuses a candles request for more bars than the chart could use', async () => {
    const c = channel();
    const period = 60;
    c.handle({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: 1000, toTs: 1000 + (MAX_BARS_PER_REQUEST_FROM_UI + 1) * period * 60 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'that range holds too many bars' });
    c.handle({ type: 'candles', id: 2, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: T0 - DAY, toTs: T0 });
    expect(await reply(2)).toMatchObject({ type: 'candles' }); // right at a sensible size is fine
  });

  it('drops a second request that reuses an id still in flight', async () => {
    setServices({ store: asyncApi(store), candles: new CandleService({ client: new SyntheticKalshi({ now: () => NOW, latencyMs: 30 }), store: asyncApi(store), now: () => NOW }), catalogFilling: NOT_FILLING });
    const c = channel();
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNOLD-CUP-REDS', refresh: true });
    c.handle({ type: 'market', id: 1, ticker: 'KXSYNOLD-CUP-BLUES', refresh: true });
    expect(dropped).toEqual(['market: id 1 is already in use']);
    expect(await reply(1)).toMatchObject({ type: 'market', market: { ticker: 'KXSYNOLD-CUP-REDS' } });
  });

  it('says so when the core has no services yet', async () => {
    setServices(undefined);
    const c = channel();
    c.handle({ type: 'search', id: 1, text: 'busy', limit: 5 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'storage is not running' });
  });

  it('describes errors without leaking raw text', () => {
    expect(describeError(new KalshiHttpError(429, '/x', 'slow down'))).toContain('rate limiting');
    expect(describeError(new TypeError('fetch failed'))).toBe('could not reach Kalshi');
    const notFound = new KalshiHttpError(404, '/x', 'secret text');
    expect(describeError(notFound)).toBe('Kalshi has no such market or candles');
    expect(describeError(notFound, 'market')).toBe('Kalshi has no such market or candles');
    expect(describeError(notFound, 'candles')).toBe('Kalshi has no such market or candles');
    expect(describeError(notFound, 'series-events')).toBe('Kalshi has no such series or event');
    expect(describeError(notFound, 'event-history')).toBe('Kalshi has no such series or event');
    expect(describeError(notFound, 'track-record')).toBe('Kalshi has no such series');
    expect(describeError(new RangeError('more than 200000 bars requested'))).toBe('more than 200000 bars requested');
    expect(describeError(new RangeError('a ticker is required'))).toBe('a ticker is required');
    expect(describeError(new RangeError('"0.12345SECRET" has more than 4 decimal places'))).toBe('the request failed');
    expect(describeError(new TypeError('some bug in our code'))).toBe('the request failed');
    expect(describeError(new Error('ENOENT: C:\\Users\\someone\\secret.db'))).toBe('the request failed');
    expect(describeError('weird')).toBe('the request failed');
  });
});

describe('the perp reads (the chart phase)', () => {
  const hit = { ticker: 'KXBTCPERP', title: '0.0001 BTC', assetClass: 'Crypto', status: 'active' as const };
  const asked: unknown[][] = [];
  const perps: NonNullable<DataChannelOptions['perps']> = {
    market: async (...a) => (asked.push(a), { market: null, funding: null, error: PERP_ERRORS.notFound }),
    candles: async (...a) => (asked.push(a), { bars: [{ startMs: 0, endMs: 60_000, price: null, bid: null, ask: null, volume: 0 }], error: null }),
    book: async (...a) => (asked.push(a), { book: { bids: [[1, 2]], asks: [] }, error: null }),
    funding: async (...a) => (asked.push(a), { fundings: [{ timeMs: 18_000_000, rate: '0.00015' }], error: null }),
    premium: async (...a) => (asked.push(a), { minutes: [{ timeMs: 60_000, value: '0.0001' }], error: null }),
    search: (text) => (asked.push([text]), text === 'btc' ? [hit] : []),
    list: async () => [hit, { ...hit, ticker: 'KXFXPERP', status: 'inactive' }],
  };
  const perpChannel = (p?: DataChannelOptions['perps']) => new DataChannel({ send: (m) => sent.push(m), services: () => services, perps: p, onFailure: (f) => failures.push(f) });

  it("routes each read to the service with the request's fields and the cancel's signal, and answers its result with the id", async () => {
    asked.length = 0;
    const c = perpChannel(perps);
    c.handle({ type: 'perp-market', id: 1, ticker: 'KXBTCPERP' });
    c.handle({ type: 'perp-candles', id: 2, ticker: 'KXBTCPERP', periodMinutes: 240, fromTs: 0, toTs: 14_400 });
    c.handle({ type: 'perp-book', id: 3, ticker: 'KXBTCPERP' });
    c.handle({ type: 'perp-funding', id: 4, ticker: 'KXBTCPERP', fromTs: 0, toTs: 86_400 });
    c.handle({ type: 'perp-premium', id: 5, ticker: 'KXBTCPERP', fromTs: 0, toTs: 3600 });
    expect(await reply(1)).toEqual({ type: 'perp-market-result', id: 1, market: null, funding: null, error: PERP_ERRORS.notFound });
    expect(await reply(2)).toEqual({ type: 'perp-candles-result', id: 2, bars: [{ startMs: 0, endMs: 60_000, price: null, bid: null, ask: null, volume: 0 }], error: null });
    expect(await reply(3)).toEqual({ type: 'perp-book-result', id: 3, book: { bids: [[1, 2]], asks: [] }, error: null });
    expect(await reply(4)).toEqual({ type: 'perp-funding-result', id: 4, fundings: [{ timeMs: 18_000_000, rate: '0.00015' }], error: null });
    expect(await reply(5)).toEqual({ type: 'perp-premium-result', id: 5, minutes: [{ timeMs: 60_000, value: '0.0001' }], error: null });
    expect(asked.map((a) => [a[0], a[1] instanceof AbortSignal])).toEqual([['KXBTCPERP', true], [{ ticker: 'KXBTCPERP', periodMinutes: 240, fromTs: 0, toTs: 14_400 }, true], ['KXBTCPERP', true], [{ ticker: 'KXBTCPERP', fromTs: 0, toTs: 86_400 }, true], [{ ticker: 'KXBTCPERP', fromTs: 0, toTs: 3600 }, true]]);
  });

  it('adds the perps to a search, the event hits unchanged, and none when the service throws or is not there', async () => {
    const c = perpChannel(perps);
    c.handle({ type: 'search', id: 1, text: 'btc', limit: 10 });
    expect(await reply(1)).toEqual({ type: 'search-result', id: 1, hits: [], filling: false, series: null, perps: [hit] });
    perpChannel({ ...perps, search: () => { throw new Error('x'); } }).handle({ type: 'search', id: 2, text: 'busy index above 55', limit: 10 });
    expect(await reply(2)).toMatchObject({ hits: [{ ticker: 'KXSYNBUSY-TODAY-T55' }], perps: [] });
    expect(failures).toEqual(['search: the perp list failed']);
  });

  it("answers the whole list from the service, in its order, and an empty one while the service is not there, needing no storage", async () => {
    setServices(undefined);
    perpChannel(perps).handle({ type: 'perp-list', id: 1 });
    expect(await reply(1)).toEqual({ type: 'perp-list-result', id: 1, perps: [hit, { ...hit, ticker: 'KXFXPERP', status: 'inactive' }] });
    perpChannel(undefined).handle({ type: 'perp-list', id: 2 });
    expect(await reply(2)).toEqual({ type: 'perp-list-result', id: 2, perps: [] });
  });

  describe("the whole list, with the real service: the fresh start's window may load before the core's first read of it", () => {
    /** The real service over the simulated Kalshi, whose read of the list waits for `markets` (the test's to let through, fail or hold). */
    function serviceOf(markets?: (real: MarginClient['markets']) => MarginClient['markets']) {
      const http = new KalshiPublicClient({ environment: 'production', fetch: kalshi.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, limiter: { acquire: async () => undefined } });
      const client = createMarginClient(http);
      let reads = 0;
      const real = client.markets.bind(client);
      const wrapped = markets ? markets(real) : real;
      const service = createPerpService({ client: { ...client, markets: (q, o) => (reads++, wrapped(q, o)) }, now: () => NOW * 1000 });
      return { service, reads: () => reads };
    }
    function rig(markets?: (real: MarginClient['markets']) => MarginClient['markets']) {
      const s = serviceOf(markets);
      const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, perps: s.service, onFailure: (f) => failures.push(f) });
      return { ...s, c };
    }
    /**
     * A channel whose perp reads are built later, as a simulated run's are: `build` makes them there and settles `perpsReady`; `shutDown` settles
     * it with none, as the core's shutdown does.
     */
    function late() {
      let perps: PerpService | undefined;
      let settle!: () => void;
      const ready = new Promise<void>((r) => (settle = r));
      const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, get perps() { return perps; }, perpsReady: () => ready, onFailure: (f) => failures.push(f) });
      return { c, build: (s: PerpService) => ((perps = s), settle()), shutDown: () => settle() };
    }
    const answered = (id: number) => sent.some((m) => 'id' in m && m.id === id);
    const turns = async (n = 20) => {
      for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
    };
    const tickers = (m: CoreToUi) => (m as Extract<CoreToUi, { type: 'perp-list-result' }>).perps.map((p) => p.ticker);

    it('answers once the first read under way lands, with the list in its order', async () => {
      const g = gate();
      const { service, c, reads } = rig((real) => (q, o) => g.wait.then(() => real(q, o)));
      void service.refreshList(); // the core's start
      c.handle({ type: 'perp-list', id: 1 });
      await turns();
      expect(answered(1)).toBe(false);
      g.open();
      expect(tickers(await reply(1))).toEqual(['KXSYNBREAKPERP', 'KXSYNCOINPERP', 'KXSYNDIVPERP', 'KXSYNPATTERNPERP', 'KXSYNSHAREPERP', 'KXSYNSWINGPERP', 'KXSYNFXPERP']);
      expect(reads()).toBe(1);
    });

    it('answers [] when that read fails', async () => {
      const { service, c } = rig(() => () => Promise.reject(new Error('down')));
      void service.refreshList();
      c.handle({ type: 'perp-list', id: 1 });
      expect(await reply(1)).toEqual({ type: 'perp-list-result', id: 1, perps: [] });
    });

    it('answers [] at the deadline when the read is still under way', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { service, c } = rig(() => () => new Promise<never>(() => undefined));
        void service.refreshList();
        c.handle({ type: 'perp-list', id: 1 });
        await vi.advanceTimersByTimeAsync(PERP_LIST_WAIT_MS - 1);
        await turns();
        expect(answered(1)).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await reply(1)).toEqual({ type: 'perp-list-result', id: 1, perps: [] });
      } finally {
        vi.useRealTimers();
      }
    });

    it('waits for the perp reads to be built, then for their first read, and answers the list', async () => {
      const g = gate();
      const { c, build } = late();
      c.handle({ type: 'perp-list', id: 1 });
      await turns();
      expect(answered(1)).toBe(false);
      const { service, reads } = serviceOf((real) => (q, o) => g.wait.then(() => real(q, o)));
      build(service);
      void service.refreshList(); // the core's build reads the list at once
      await turns();
      expect(answered(1)).toBe(false);
      g.open();
      expect(tickers(await reply(1))).toEqual(['KXSYNBREAKPERP', 'KXSYNCOINPERP', 'KXSYNDIVPERP', 'KXSYNPATTERNPERP', 'KXSYNSHAREPERP', 'KXSYNSWINGPERP', 'KXSYNFXPERP']);
      expect(reads()).toBe(1);
    });

    it('answers [] at the deadline, counted from the request, when the perp reads are never built, or built too late', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const never = late();
        never.c.handle({ type: 'perp-list', id: 1 });
        await vi.advanceTimersByTimeAsync(PERP_LIST_WAIT_MS - 1);
        await turns();
        expect(answered(1)).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await reply(1)).toEqual({ type: 'perp-list-result', id: 1, perps: [] });

        // One deadline for both waits: built at 6 s, its first read still under way at 10 s.
        const slow = late();
        slow.c.handle({ type: 'perp-list', id: 2 });
        await vi.advanceTimersByTimeAsync(6_000);
        const { service } = serviceOf(() => () => new Promise<never>(() => undefined));
        slow.build(service);
        void service.refreshList();
        await vi.advanceTimersByTimeAsync(PERP_LIST_WAIT_MS - 6_000 - 1);
        await turns();
        expect(answered(2)).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await reply(2)).toEqual({ type: 'perp-list-result', id: 2, perps: [] });
      } finally {
        vi.useRealTimers();
      }
    });

    it("answers [] when the shutdown begins while it waits, and nothing once the channel is closed, as the other reads", async () => {
      const shut = late();
      shut.c.handle({ type: 'perp-list', id: 1 });
      await turns();
      shut.shutDown();
      expect(await reply(1)).toEqual({ type: 'perp-list-result', id: 1, perps: [] });
      const closed = late();
      closed.c.handle({ type: 'perp-list', id: 2 });
      await turns();
      closed.c.close();
      closed.shutDown();
      await turns();
      expect(answered(2)).toBe(false);
      expect(closed.c.inFlight).toBe(0);
    });

    it('answers at once from a list held, with no read and no wait', async () => {
      const { service, c, reads } = rig();
      await service.refreshList();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        c.handle({ type: 'perp-list', id: 2 });
        expect(tickers(await reply(2))).toEqual(['KXSYNBREAKPERP', 'KXSYNCOINPERP', 'KXSYNDIVPERP', 'KXSYNPATTERNPERP', 'KXSYNSHAREPERP', 'KXSYNSWINGPERP', 'KXSYNFXPERP']);
        expect([reads(), vi.getTimerCount()]).toEqual([1, 0]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('answers each read with its own result and a fixed phrase while the service is not there, and needs no storage', async () => {
    setServices(undefined);
    const c = perpChannel(undefined);
    c.handle({ type: 'perp-market', id: 1, ticker: 'KXBTCPERP' });
    c.handle({ type: 'perp-candles', id: 2, ticker: 'KXBTCPERP', periodMinutes: 1, fromTs: 0, toTs: 60 });
    c.handle({ type: 'perp-book', id: 3, ticker: 'KXBTCPERP' });
    const error = PERP_ERRORS.unavailable;
    expect([await reply(1), await reply(2), await reply(3)]).toEqual([{ type: 'perp-market-result', id: 1, market: null, funding: null, error }, { type: 'perp-candles-result', id: 2, bars: null, error }, { type: 'perp-book-result', id: 3, book: null, error }]);
  });
});
