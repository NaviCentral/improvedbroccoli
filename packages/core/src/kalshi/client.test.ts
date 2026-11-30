import { environmentOfHost, isLoopbackHost } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { KALSHI_BASE_URLS, KalshiHttpError, KalshiPublicClient, REQUEST_COST, type KalshiClientOptions } from './client';
import {
  syntheticEvent,
  syntheticEventFeeChange,
  syntheticHistoricalCandle,
  syntheticIncentiveProgram,
  syntheticLiveCandle,
  syntheticMarket,
  syntheticSeries,
  syntheticSeriesFeeChange,
} from './fixtures';
import { Priority, type RateLimiter } from './rate-limiter';
import { SYNTHETIC_BASE_URL } from './synthetic';

type Step = {
  status?: number;
  body?: unknown;
  throws?: Error;
  /** The headers arrive, then reading the body fails (a reset or timeout mid-response). */
  bodyFails?: boolean;
  /** Never answers; waits for the request's abort signal. */
  hang?: boolean;
};

/** A fake fetch that plays back `steps` in order and records every URL asked for. */
function fakeFetch(steps: Step[]) {
  const urls: string[] = [];
  const fn = async (url: string, init?: { signal?: AbortSignal }): Promise<Response> => {
    urls.push(url);
    const step = steps.shift();
    if (!step) throw new Error(`unexpected request to ${url}`);
    if (step.throws) throw step.throws;
    if (step.hang) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    }
    if (step.bodyFails) {
      return { ok: true, status: 200, text: () => Promise.reject(new Error('connection reset')) } as unknown as Response;
    }
    return new Response(typeof step.body === 'string' ? step.body : JSON.stringify(step.body ?? {}), {
      status: step.status ?? 200,
    });
  };
  return { fn, urls };
}

function setup(steps: Step[], extra: { maxRetries?: number; maxPages?: number; timeoutMs?: number } = {}) {
  const warnings: string[] = [];
  const { fn, urls } = fakeFetch(steps);
  const acquired: { cost: number; priority: Priority | undefined }[] = [];
  const limiter: RateLimiter = {
    acquire: async (cost, priority) => {
      acquired.push({ cost, priority });
    },
  };
  const sleeps: number[] = [];
  const client = new KalshiPublicClient({
    environment: 'production',
    fetch: fn,
    limiter,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onWarning: (w) => warnings.push(w),
    ...extra,
  });
  return { client, urls, acquired, sleeps, steps, warnings };
}

async function collect<T>(gen: AsyncGenerator<T[]>): Promise<T[]> {
  const out: T[] = [];
  for await (const page of gen) out.push(...page);
  return out;
}

describe('requests', () => {
  it('goes through the limiter at 10 tokens, with the given priority', async () => {
    const t = setup([{ body: { series: syntheticSeries() } }]);
    await t.client.series('KXTEST', Priority.Background);
    expect(t.acquired).toEqual([{ cost: REQUEST_COST, priority: Priority.Background }]);
    expect(t.urls[0]).toBe('https://external-api.kalshi.com/trade-api/v2/series/KXTEST');
  });

  it('drops undefined query values and encodes the rest', async () => {
    const t = setup([{ body: { series: [] } }]);
    await t.client.seriesList('Climate and Weather');
    expect(t.urls[0]).toContain('/series?category=Climate+and+Weather');
    expect(t.urls[0]).not.toContain('undefined');
  });

  it('encodes tickers in paths', async () => {
    const t = setup([{ body: { event: syntheticEvent() } }]);
    await t.client.event('A/B C');
    expect(t.urls[0]).toContain('/events/A%2FB%20C');
  });
});

// KaDesk's decision 65 point 2: a call at the order path's tier carries a mark for the recording wrapper; it is an option of the request, never a header.
describe("the order path's mark on a request", () => {
  const seen: { url: string; init: Record<string, unknown> }[] = [];
  const market = JSON.stringify({ market: syntheticMarket() });
  function client(): KalshiPublicClient {
    seen.length = 0;
    return new KalshiPublicClient({
      environment: 'production',
      fetch: async (url, init) => {
        seen.push({ url, init: { ...init } });
        return new Response(market, { status: 200 });
      },
      limiter: { acquire: async () => undefined },
      sleep: async () => undefined,
    });
  }

  it('marks a call at the Orders priority, and no header carries it', async () => {
    const c = client();
    await c.market('KXTEST-1', Priority.Orders);
    await c.marketRaw('KXTEST-1', Priority.Orders);
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.init.recordMark).toBe(true);
      expect(JSON.stringify(s.init.headers)).not.toMatch(/mark/i);
      expect(Object.keys(s.init.headers as object).sort()).toEqual(['Accept', 'User-Agent']);
    }
  });

  it('marks nothing at the Interactive or the Background priority, or with none given', async () => {
    const c = client();
    await c.market('KXTEST-1', Priority.Interactive);
    await c.market('KXTEST-1', Priority.Background);
    await c.market('KXTEST-1');
    await c.get('/markets/KXTEST-1');
    expect(seen).toHaveLength(4);
    for (const s of seen) expect('recordMark' in s.init).toBe(false);
  });
});

describe('the limiter is told how Kalshi answered', () => {
  function hooked(steps: Step[]) {
    const { fn } = fakeFetch(steps);
    const events: string[] = [];
    const limiter: RateLimiter = {
      acquire: async () => undefined,
      throttled: () => events.push('throttled'),
      succeeded: () => events.push('succeeded'),
    };
    const client = new KalshiPublicClient({ environment: 'production', fetch: fn, limiter, sleep: async () => undefined });
    return { client, events };
  }

  it('is told to slow down on each 429, and that a request succeeded on a 200', async () => {
    const t = hooked([{ status: 429 }, { status: 429 }, { body: { series: syntheticSeries() } }]);
    await t.client.series('KXTEST');
    expect(t.events).toEqual(['throttled', 'throttled', 'succeeded']);
  });

  it('is not told to slow down for other failures', async () => {
    const t = hooked([{ status: 503 }, { body: { series: syntheticSeries() } }]);
    await t.client.series('KXTEST');
    expect(t.events).toEqual(['succeeded']);
  });

  it('works with a limiter that has no hooks', async () => {
    const t = setup([{ status: 429 }, { body: { series: syntheticSeries() } }]);
    await expect(t.client.series('KXTEST')).resolves.toBeDefined();
  });
});

describe('retries', () => {
  it('retries a 429 with doubling backoff, then succeeds', async () => {
    const t = setup([{ status: 429 }, { status: 429 }, { body: { series: syntheticSeries() } }]);
    const s = await t.client.series('KXTEST');
    expect(s.ticker).toBe('KXTEST');
    expect(t.sleeps).toEqual([500, 1000]);
    expect(t.acquired).toHaveLength(3); // each attempt pays for its tokens
  });

  it('retries server errors and network failures', async () => {
    const t = setup([{ status: 503 }, { throws: new Error('socket hang up') }, { body: { series: syntheticSeries() } }]);
    await t.client.series('KXTEST');
    expect(t.sleeps).toEqual([500, 1000]);
  });

  it('gives up after the retry limit and reports the last error', async () => {
    const t = setup([{ status: 429 }, { status: 429 }, { status: 429 }], { maxRetries: 2 });
    await expect(t.client.series('KXTEST')).rejects.toMatchObject({ status: 429 });
    expect(t.sleeps).toEqual([500, 1000]);
  });

  it('does not retry other client errors', async () => {
    const t = setup([{ status: 404, body: { error: 'not found' } }]);
    const err = await t.client.series('NOPE').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KalshiHttpError);
    expect((err as KalshiHttpError).status).toBe(404);
    expect(t.sleeps).toEqual([]);
  });

  it('retries when the connection fails while the body is being read', async () => {
    const t = setup([{ bodyFails: true }, { body: { series: syntheticSeries() } }]);
    const s = await t.client.series('KXTEST');
    expect(s.ticker).toBe('KXTEST');
    expect(t.sleeps).toEqual([500]);
  });

  it('times a stuck request out and retries it', async () => {
    const t = setup([{ hang: true }, { body: { series: syntheticSeries() } }], { timeoutMs: 20 });
    const s = await t.client.series('KXTEST');
    expect(s.ticker).toBe('KXTEST');
    expect(t.sleeps).toEqual([500]);
  });

  it('reports a non-JSON success body without retrying', async () => {
    const t = setup([{ body: '<html>maintenance</html>' }]);
    await expect(t.client.series('KXTEST')).rejects.toMatchObject({ status: 200 });
    expect(t.sleeps).toEqual([]);
  });

  it('caps the backoff at 30 seconds', async () => {
    const t = setup(
      Array.from({ length: 9 }, () => ({ status: 503 })),
      { maxRetries: 8 },
    );
    await t.client.series('X').catch(() => undefined);
    expect(Math.max(...t.sleeps)).toBe(30_000);
  });
});

describe('a caller that stops waiting (the signal of `get`)', () => {
  const stopped = (): AbortController => new AbortController();

  it('rejects at once for a signal that was aborted before the call: nothing is acquired or sent', async () => {
    const t = setup([{ body: {} }]);
    const ac = stopped();
    ac.abort();
    await expect(t.client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(t.acquired).toEqual([]);
    expect(t.urls).toEqual([]);
  });

  it('does not start a retry for a signal aborted during the backoff: no acquire, no request', async () => {
    const ac = stopped();
    const urls: string[] = [];
    let acquires = 0;
    const client = new KalshiPublicClient({
      environment: 'production',
      fetch: async (url) => {
        urls.push(url);
        return new Response('{}', { status: 503 });
      },
      limiter: {
        acquire: async () => {
          acquires += 1;
        },
      },
      sleep: async () => ac.abort(),
    });
    await expect(client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(urls).toHaveLength(1);
    expect(acquires).toBe(1);
  });

  it('does not wait out the backoff for a signal aborted while a request was answered with an error to retry', async () => {
    const ac = stopped();
    const sleeps: number[] = [];
    const client = new KalshiPublicClient({
      environment: 'production',
      fetch: async () => {
        ac.abort();
        return new Response('{}', { status: 503 });
      },
      limiter: { acquire: async () => undefined },
      sleep: async (ms) => void sleeps.push(ms),
    });
    await expect(client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(sleeps).toEqual([]);
  });

  it("does not send a request for a signal aborted while the limiter's acquire waited", async () => {
    const ac = stopped();
    const urls: string[] = [];
    const client = new KalshiPublicClient({
      environment: 'production',
      fetch: async (url) => {
        urls.push(url);
        return new Response('{}');
      },
      limiter: { acquire: async () => ac.abort() },
    });
    await expect(client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(urls).toEqual([]);
  });

  it('hands its signal to the limiter, so that a caller that stopped while queued leaves the queue at once', async () => {
    const ac = stopped();
    const seen: (AbortSignal | undefined)[] = [];
    const urls: string[] = [];
    // A limiter that holds the request until its signal fires, as the token bucket does for a request that has to wait.
    const limiter: RateLimiter = {
      acquire: (_cost, _priority, signal) => {
        seen.push(signal);
        return new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
      },
    };
    const client = new KalshiPublicClient({
      environment: 'production',
      fetch: async (url) => {
        urls.push(url);
        return new Response('{}');
      },
      limiter,
    });
    const pending = client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([ac.signal]);
    ac.abort();
    const outcome = await Promise.race([pending.then(() => 'answered', (e: Error) => e.name), new Promise((r) => setTimeout(() => r('still waiting'), 200))]);
    expect(outcome).toBe('AbortError');
    expect(urls).toEqual([]);
  });

  it('gives a limiter no signal for a call without one', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const client = new KalshiPublicClient({
      environment: 'production',
      fetch: async () => new Response('{}'),
      limiter: { acquire: async (_cost, _priority, signal) => void seen.push(signal) },
    });
    await client.get('/series');
    expect(seen).toEqual([undefined]);
  });

  it('cuts a request in flight when the signal aborts, and rejects without a retry', async () => {
    const t = setup([{ hang: true }, { body: {} }]);
    const ac = stopped();
    const pending = t.client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    expect(t.urls).toHaveLength(1);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(t.urls).toHaveLength(1); // the second step was never asked for
    expect(t.sleeps).toEqual([]);
  });

  it('still retries and answers for a signal that never fires', async () => {
    const t = setup([{ status: 503 }, { body: { events: [] } }]);
    const ac = stopped();
    expect(await t.client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal })).toEqual({ events: [] });
    expect(t.sleeps).toEqual([500]);
  });

  it('keeps the per-attempt timeout beside a signal that never fires: a stuck request is timed out and retried', async () => {
    const t = setup([{ hang: true }, { body: { events: [] } }], { timeoutMs: 20 });
    const ac = stopped();
    expect(await t.client.get('/series', {}, Priority.Interactive, undefined, { signal: ac.signal })).toEqual({ events: [] });
    expect(t.urls).toHaveLength(2);
    expect(t.sleeps).toEqual([500]);
  });

  it("hands the signal of the ladder's two reads to the request, so that an abort cuts them", async () => {
    const t = setup([{ hang: true }, { hang: true }]);
    const ac = stopped();
    const list = t.client.eventsWithMarkets({ seriesTicker: 'KXTEST', status: 'open', limit: 4 }, Priority.Interactive, ac.signal);
    const candles = t.client.eventCandles('KXTEST', 'KXTEST-E', { periodMinutes: 60, startTs: 1, endTs: 3600 }, Priority.Interactive, ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.urls).toHaveLength(2);
    ac.abort();
    await expect(list).rejects.toMatchObject({ name: 'AbortError' });
    await expect(candles).rejects.toMatchObject({ name: 'AbortError' });
    expect(t.urls).toHaveLength(2);
  });
});

describe('markets', () => {
  it('asks Kalshi to exclude combos and drops any that slip through', async () => {
    const t = setup([
      {
        body: {
          markets: [
            syntheticMarket({ ticker: 'KXTEST-A' }),
            syntheticMarket({ ticker: 'KXMVECROSS-B', mve_collection_ticker: 'KXMVE-C' }),
            syntheticMarket({ ticker: 'KXTEST-D', exchange_index: 1 }),
          ],
          cursor: '',
        },
      },
    ]);
    const markets = await collect(t.client.markets({ status: 'open' }));
    expect(markets.map((m) => m.ticker)).toEqual(['KXTEST-A']);
    const url = new URL(t.urls[0]!);
    expect(url.searchParams.get('mve_filter')).toBe('exclude');
    expect(url.searchParams.get('status')).toBe('open');
    expect(url.searchParams.get('limit')).toBe('1000');
  });

  it('follows cursors to the last page', async () => {
    const t = setup([
      { body: { markets: [syntheticMarket({ ticker: 'KXTEST-1' })], cursor: 'c1' } },
      { body: { markets: [syntheticMarket({ ticker: 'KXTEST-2' })], cursor: 'c2' } },
      { body: { markets: [syntheticMarket({ ticker: 'KXTEST-3' })], cursor: '' } },
    ]);
    const markets = await collect(t.client.markets());
    expect(markets.map((m) => m.ticker)).toEqual(['KXTEST-1', 'KXTEST-2', 'KXTEST-3']);
    expect(new URL(t.urls[1]!).searchParams.get('cursor')).toBe('c1');
    expect(new URL(t.urls[2]!).searchParams.get('cursor')).toBe('c2');
    expect(new URL(t.urls[0]!).searchParams.has('cursor')).toBe(false);
  });

  it('stops if Kalshi repeats a cursor', async () => {
    const t = setup([
      { body: { markets: [], cursor: 'same' } },
      { body: { markets: [], cursor: 'same' } },
    ]);
    await expect(collect(t.client.markets())).rejects.toThrow(/cursor repeated/);
  });

  it('stops after the page limit', async () => {
    const t = setup(
      Array.from({ length: 5 }, (_, i) => ({ body: { markets: [], cursor: `c${i}` } })),
      { maxPages: 3 },
    );
    await expect(collect(t.client.markets())).rejects.toThrow(/more than 3 pages/);
  });

  it('sends the filters it was given, joining tickers', async () => {
    const t = setup([{ body: { markets: [], cursor: '' } }]);
    await collect(t.client.markets({ tickers: ['A', 'B'], status: 'open', limit: 50 }));
    const q = new URL(t.urls[0]!).searchParams;
    expect(q.get('tickers')).toBe('A,B');
    expect(q.get('status')).toBe('open');
    expect(q.get('limit')).toBe('50');
  });

  it('allows minUpdatedTs alone or with a series, and refuses it with other filters before sending anything', async () => {
    const t = setup([{ body: { markets: [], cursor: '' } }, { body: { markets: [], cursor: '' } }]);
    await collect(t.client.markets({ minUpdatedTs: 123 }));
    await collect(t.client.markets({ minUpdatedTs: 123, seriesTicker: 'KXTEST' }));
    expect(new URL(t.urls[0]!).searchParams.get('min_updated_ts')).toBe('123');
    expect(new URL(t.urls[0]!).searchParams.get('mve_filter')).toBe('exclude'); // the one filter Kalshi allows with it
    await expect(collect(t.client.markets({ minUpdatedTs: 123, status: 'open' }))).rejects.toThrow(/can't be combined with status/);
    expect(t.urls).toHaveLength(2); // the refused call never reached the network
  });

  it('keeps going past a bad record and reports it', async () => {
    const t = setup([
      { body: { markets: [syntheticMarket({ ticker: 'KXTEST-A' }), { nope: true }, syntheticMarket({ ticker: 'KXTEST-C' })], cursor: '' } },
    ]);
    const markets = await collect(t.client.markets());
    expect(markets.map((m) => m.ticker)).toEqual(['KXTEST-A', 'KXTEST-C']);
    expect(t.warnings).toHaveLength(1);
  });

  it('says how many markets each page skipped, not counting combos dropped on purpose', async () => {
    const t = setup([
      { body: { markets: [syntheticMarket({ ticker: 'KXTEST-A' }), { nope: true }, syntheticMarket({ ticker: 'KXMVE-B', mve_collection_ticker: 'KXMVE-C' })], cursor: 'c1' } },
      { body: { markets: [syntheticMarket({ ticker: 'KXTEST-D' })], cursor: '' } },
    ]);
    const pages: { tickers: string[]; skipped: number }[] = [];
    for await (const page of t.client.historicalMarkets({ seriesTicker: 'KXTEST' })) pages.push({ tickers: page.map((m) => m.ticker), skipped: page.skipped });
    expect(pages).toEqual([
      { tickers: ['KXTEST-A'], skipped: 1 },
      { tickers: ['KXTEST-D'], skipped: 0 },
    ]);
  });

  it('reads the historical tier from its own path', async () => {
    const t = setup([{ body: { markets: [syntheticMarket({ status: 'finalized' })], cursor: '' } }]);
    const markets = await collect(t.client.historicalMarkets({ seriesTicker: 'KXTEST' }));
    expect(markets).toHaveLength(1);
    const url = new URL(t.urls[0]!);
    expect(url.pathname).toBe('/trade-api/v2/historical/markets');
    expect(url.searchParams.get('series_ticker')).toBe('KXTEST');
  });

  it('leaves the combo filter off the historical list when a series, event or tickers is given, since Kalshi refuses the pair', async () => {
    const t = setup(Array.from({ length: 3 }, () => ({ body: { markets: [], cursor: '' } })));
    await collect(t.client.historicalMarkets({ seriesTicker: 'KXTEST' }));
    await collect(t.client.historicalMarkets({ eventTicker: 'KXTEST-E' }));
    await collect(t.client.historicalMarkets({ tickers: ['KXTEST-A'] }));
    for (const u of t.urls) expect(new URL(u).searchParams.has('mve_filter')).toBe(false);
  });

  it('still sends the combo filter to the historical list when no series, event or tickers is given', async () => {
    const t = setup([{ body: { markets: [], cursor: '' } }]);
    await collect(t.client.historicalMarkets({ limit: 20 }));
    expect(new URL(t.urls[0]!).searchParams.get('mve_filter')).toBe('exclude');
  });

  it('still sends the combo filter to the live list with a series, an event or tickers', async () => {
    const t = setup(Array.from({ length: 3 }, () => ({ body: { markets: [], cursor: '' } })));
    await collect(t.client.markets({ seriesTicker: 'KXTEST', status: 'settled' }));
    await collect(t.client.markets({ eventTicker: 'KXTEST-E' }));
    await collect(t.client.markets({ tickers: ['KXTEST-A'] }));
    for (const u of t.urls) expect(new URL(u).searchParams.get('mve_filter')).toBe('exclude');
  });
});

describe('single markets', () => {
  it('reads one market from the live and historical endpoints', async () => {
    const t = setup([
      { body: { market: syntheticMarket({ ticker: 'KXTEST-A' }) } },
      { body: { market: syntheticMarket({ ticker: 'KXTEST-B', status: 'finalized' }) } },
    ]);
    expect((await t.client.market('KXTEST-A')).ticker).toBe('KXTEST-A');
    expect((await t.client.historicalMarket('KXTEST-B')).status).toBe('finalized');
    expect(new URL(t.urls[0]!).pathname).toBe('/trade-api/v2/markets/KXTEST-A');
    expect(new URL(t.urls[1]!).pathname).toBe('/trade-api/v2/historical/markets/KXTEST-B');
  });

  it('does not hide a combo; the caller decides', async () => {
    const t = setup([{ body: { market: syntheticMarket({ mve_collection_ticker: 'KXMVE-C' }) } }]);
    expect((await t.client.market('KXTEST-A')).isCombo).toBe(true);
  });

  it('throws a 404 the caller can recognise', async () => {
    const t = setup([{ status: 404, body: { error: { code: 'not_found' } } }]);
    await expect(t.client.historicalMarket('NOPE')).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a response without a market', async () => {
    const t = setup([{ body: {} }]);
    await expect(t.client.market('X')).rejects.toThrow(TypeError);
  });
});

describe('events, series and cutoff', () => {
  it('pages events', async () => {
    const t = setup([{ body: { events: [syntheticEvent()], cursor: '', milestones: [] } }]);
    const events = await collect(t.client.events({ seriesTicker: 'KXTEST' }));
    expect(events[0]?.seriesTicker).toBe('KXTEST');
  });

  it('reads the cutoff', async () => {
    const t = setup([
      {
        body: {
          market_settled_ts: '2026-01-01T00:00:00Z',
          trades_created_ts: '2026-01-01T00:00:00Z',
          orders_updated_ts: '2026-01-02T00:00:00Z',
        },
      },
    ]);
    const c = await t.client.historicalCutoff();
    expect(c.marketSettledTs).toBe(Date.UTC(2026, 0, 1) / 1000);
  });

  it('rejects a list response with the wrong shape', async () => {
    const t = setup([{ body: { nope: [] } }]);
    await expect(t.client.seriesList()).rejects.toThrow(TypeError);
  });
});

describe('error bodies', () => {
  it('keep an untrusted body to one short line', async () => {
    const nl = String.fromCharCode(10);
    const t = setup([{ status: 400, body: 'bad request' + nl + '[core] FORGED LOG LINE' + 'x'.repeat(500) }]);
    const err = (await t.client.series('KXTEST').catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(nl);
    expect(err.message.length).toBeLessThan(260);
    expect(err.message).toContain('bad request');
  });
});

describe('candles', () => {
  const q = { startTs: 1_000, endTs: 2_000, periodMinutes: 60 as const };

  it('reads live candles through the series path', async () => {
    const t = setup([{ body: { ticker: 'KXTEST-A', candlesticks: [syntheticLiveCandle(1_800_000_000)] } }]);
    const candles = await t.client.candles('KXTEST', 'KXTEST-A', q);
    expect(candles).toHaveLength(1);
    expect(candles[0]?.openTs).toBe(1_800_000_000 - 3600);
    const url = new URL(t.urls[0]!);
    expect(url.pathname).toBe('/trade-api/v2/series/KXTEST/markets/KXTEST-A/candlesticks');
    expect(url.searchParams.get('period_interval')).toBe('60');
    expect(url.searchParams.get('start_ts')).toBe('1000');
  });

  it('reads historical candles through the historical path', async () => {
    const t = setup([{ body: { ticker: 'KXTEST-A', candlesticks: [syntheticHistoricalCandle(1_800_000_000)] } }]);
    const candles = await t.client.historicalCandles('KXTEST-A', q);
    expect(candles[0]?.price.close).toBe(4400);
    expect(new URL(t.urls[0]!).pathname).toBe('/trade-api/v2/historical/markets/KXTEST-A/candlesticks');
  });

  it('skips a bar it cannot read, warns, and marks the result incomplete so the window is not recorded as fetched', async () => {
    const t = setup([
      {
        body: {
          candlesticks: [
            syntheticLiveCandle(1_800_000_000),
            syntheticLiveCandle(1_800_003_600, { volume_fp: '1.234' }), // hidden precision
            syntheticLiveCandle(1_800_007_200),
          ],
        },
      },
    ]);
    const candles = await t.client.candles('KXTEST', 'KXTEST-A', q);
    expect(candles.map((c) => c.endTs)).toEqual([1_800_000_000, 1_800_007_200]);
    expect(candles.incomplete).toBe(true);
    expect(t.warnings).toEqual(['candlesticks[1] skipped: candle 1800003600 volume_fp: unusable number']);
  });

  it('does not mark a clean response incomplete', async () => {
    const t = setup([{ body: { candlesticks: [syntheticLiveCandle(1_800_000_000)] } }]);
    expect((await t.client.candles('KXTEST', 'KXTEST-A', q)).incomplete).toBeUndefined();
  });

  it('rejects a response without candlesticks', async () => {
    const t = setup([{ body: {} }]);
    await expect(t.client.candles('S', 'T', q)).rejects.toThrow(TypeError);
  });
});

describe('an event with its markets', () => {
  it('asks for the nested markets at interactive priority, and drops combos', async () => {
    const t = setup([
      {
        body: {
          event: {
            ...syntheticEvent(),
            markets: [
              syntheticMarket({ ticker: 'KXTEST-A' }),
              syntheticMarket({ ticker: 'KXMVECROSS-B', mve_collection_ticker: 'KXMVE-C' }),
              syntheticMarket({ ticker: 'KXTEST-C' }),
            ],
          },
          markets: [],
        },
      },
    ]);
    const r = await t.client.eventWithMarkets('KXTEST-26JAN01');
    expect(r.event.eventTicker).toBe('KXTEST-26JAN01');
    expect(r.markets.map((m) => m.ticker)).toEqual(['KXTEST-A', 'KXTEST-C']);
    const url = new URL(t.urls[0]!);
    expect(url.pathname).toBe('/trade-api/v2/events/KXTEST-26JAN01');
    expect(url.searchParams.get('with_nested_markets')).toBe('true');
    expect(t.acquired[0]?.priority).toBe(Priority.Interactive);
  });

  it('falls back to the top-level markets', async () => {
    const t = setup([{ body: { event: syntheticEvent(), markets: [syntheticMarket({ ticker: 'KXTEST-T' })] } }]);
    expect((await t.client.eventWithMarkets('KXTEST-26JAN01')).markets.map((m) => m.ticker)).toEqual(['KXTEST-T']);
  });

  it('counts the markets it could not read, and fails when the reply has no markets list at all', async () => {
    const t = setup([
      { body: { event: { ...syntheticEvent(), markets: [syntheticMarket({ ticker: 'KXTEST-A' }), { nope: true }, syntheticMarket({ ticker: 'KXMVE-X', mve_collection_ticker: 'KXMVE-C' })] } } },
      { body: { event: syntheticEvent() } },
    ]);
    const r = await t.client.eventWithMarkets('KXTEST-26JAN01');
    expect(r.markets.map((m) => m.ticker)).toEqual(['KXTEST-A']);
    expect(r.skipped).toBe(1); // the combo was dropped on purpose and isn't counted
    await expect(t.client.eventWithMarkets('KXTEST-26JAN01')).rejects.toThrow(TypeError);
  });

  it('drops a market judged a combo only by its shard or prefix, and counts it as skipped', async () => {
    const t = setup([
      {
        body: {
          event: {
            ...syntheticEvent(),
            markets: [
              syntheticMarket({ ticker: 'KXTEST-A' }),
              syntheticMarket({ ticker: 'KXTEST-SHARD', exchange_index: 1 }),
              syntheticMarket({ ticker: 'KXMVE-PREFIX' }),
              syntheticMarket({ ticker: 'KXTEST-COMBO', mve_collection_ticker: 'KXMVE-C', exchange_index: 1 }),
            ],
          },
        },
      },
    ]);
    const r = await t.client.eventWithMarkets('KXTEST-26JAN01');
    expect(r.markets.map((m) => m.ticker)).toEqual(['KXTEST-A']);
    expect(r.skipped).toBe(2); // the two guesses; the market that names its collection is dropped silently
  });

  it('carries each market\'s is_provisional', async () => {
    const t = setup([
      {
        body: {
          event: {
            ...syntheticEvent(),
            markets: [syntheticMarket({ ticker: 'KXTEST-A' }), syntheticMarket({ ticker: 'KXTEST-B', is_provisional: true }), syntheticMarket({ ticker: 'KXTEST-C', is_provisional: 'yes' })],
          },
        },
      },
    ]);
    const r = await t.client.eventWithMarkets('KXTEST-26JAN01');
    expect(r.markets.map((m) => [m.ticker, m.isProvisional])).toEqual([
      ['KXTEST-A', false],
      ['KXTEST-B', true],
      ['KXTEST-C', 'unreadable'],
    ]);
    expect(t.warnings).toHaveLength(1);
  });

  it('leaves the plain event read as it was, now keeping a bad fee override as text and reporting it', async () => {
    const t = setup([{ body: { event: syntheticEvent({ fee_multiplier_override: 'half' }), markets: [syntheticMarket()] } }]);
    const e = await t.client.event('KXTEST-26JAN01');
    expect(e.feeMultiplierOverride).toBe('"half"');
    expect(new URL(t.urls[0]!).searchParams.has('with_nested_markets')).toBe(false);
    expect(t.warnings).toHaveLength(1);
  });
});

describe("a series' events with their markets", () => {
  const q = { seriesTicker: 'KXTEST', status: 'unopened' as const, limit: 4 };

  it('makes one request with the filters, at interactive priority, and leaves out min_close_ts when not given', async () => {
    const t = setup([{ body: { events: [], cursor: '' } }]);
    await t.client.eventsWithMarkets(q);
    expect(t.urls).toHaveLength(1);
    const url = new URL(t.urls[0]!);
    expect(url.pathname).toBe('/trade-api/v2/events');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      series_ticker: 'KXTEST',
      status: 'unopened',
      limit: '4',
      with_nested_markets: 'true',
    });
    expect(t.acquired[0]?.priority).toBe(Priority.Interactive);
  });

  it('sends min_close_ts when given', async () => {
    const t = setup([{ body: { events: [] } }]);
    await t.client.eventsWithMarkets({ ...q, status: 'open', minCloseTs: 1_800_000_000 });
    const params = new URL(t.urls[0]!).searchParams;
    expect(params.get('status')).toBe('open');
    expect(params.get('min_close_ts')).toBe('1800000000');
  });

  it("keeps Kalshi's order, drops combos, and attaches each event's own markets", async () => {
    const t = setup([
      {
        body: {
          events: [
            { ...syntheticEvent({ event_ticker: 'KXTEST-B' }), markets: [syntheticMarket({ ticker: 'KXTEST-B1' }), syntheticMarket({ ticker: 'KXTEST-B2' })] },
            { ...syntheticEvent({ event_ticker: 'KXTEST-A' }), markets: [syntheticMarket({ ticker: 'KXMVE-X', mve_collection_ticker: 'KXMVE-C' }), syntheticMarket({ ticker: 'KXTEST-A1' })] },
            { ...syntheticEvent({ event_ticker: 'KXTEST-C' }), markets: [] },
          ],
        },
      },
    ]);
    const r = await t.client.eventsWithMarkets(q);
    expect(r.events.map((e) => [e.event.eventTicker, e.markets.map((m) => m.ticker)])).toEqual([
      ['KXTEST-B', ['KXTEST-B1', 'KXTEST-B2']],
      ['KXTEST-A', ['KXTEST-A1']],
      ['KXTEST-C', []],
    ]);
    expect(r.skipped).toBe(0); // the combo was dropped on purpose
  });

  it('counts the markets it could not read, and an event it could not read at all', async () => {
    const t = setup([
      {
        body: {
          events: [
            { ...syntheticEvent({ event_ticker: 'KXTEST-A' }), markets: [syntheticMarket({ ticker: 'KXTEST-A1' }), { nope: true }, { nope: true }] },
            syntheticEvent({ event_ticker: 'KXTEST-NOLIST' }), // no markets list: not an event with no markets
            { ...syntheticEvent({ event_ticker: 'KXTEST-B' }), markets: [syntheticMarket({ ticker: 'KXTEST-B1' })] },
          ],
        },
      },
    ]);
    const r = await t.client.eventsWithMarkets(q);
    expect(r.events.map((e) => e.event.eventTicker)).toEqual(['KXTEST-A', 'KXTEST-B']);
    expect(r.skipped).toBe(3); // two markets and one whole event
  });

  it('drops a market judged a combo only by its shard, counting it in its event and in the total', async () => {
    const t = setup([
      {
        body: {
          events: [
            { ...syntheticEvent({ event_ticker: 'KXTEST-A' }), markets: [syntheticMarket({ ticker: 'KXTEST-A1', exchange_index: 1 }), syntheticMarket({ ticker: 'KXTEST-A2' }), { nope: true }] },
            syntheticEvent({ event_ticker: 'KXTEST-NOLIST' }),
          ],
        },
      },
    ]);
    const r = await t.client.eventsWithMarkets(q);
    expect(r.events.map((e) => [e.markets.map((m) => m.ticker), e.skipped])).toEqual([[['KXTEST-A2'], 2]]);
    expect(r.skipped).toBe(3); // the guess and the unreadable market inside the event, and the event without a list
  });

  it('rejects a reply without an events list', async () => {
    const t = setup([{ body: { cursor: '' } }]);
    await expect(t.client.eventsWithMarkets(q)).rejects.toThrow(TypeError);
  });
});

describe("an event's candlesticks", () => {
  const q = { periodMinutes: 60 as const, startTs: 1_000, endTs: 9_000 };
  const bar = (endTs: number, bid: string | null, ask: string | null) => ({
    end_period_ts: endTs,
    yes_bid: bid === null ? {} : { close_dollars: bid },
    yes_ask: ask === null ? {} : { close_dollars: ask },
    volume_fp: '1.00',
  });

  it('asks for the event path with the window and period, at interactive priority', async () => {
    const t = setup([{ body: { market_tickers: [], market_candlesticks: [], adjusted_end_ts: 9_000 } }]);
    await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q);
    const url = new URL(t.urls[0]!);
    expect(url.pathname).toBe('/trade-api/v2/series/KXTEST/events/KXTEST-26JAN01/candlesticks');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start_ts: '1000', end_ts: '9000', period_interval: '60' });
    expect(t.acquired[0]?.priority).toBe(Priority.Interactive);
  });

  it('pairs each market with its own bars, reading the closes in $0.0001 units, and gives the adjusted end', async () => {
    const t = setup([
      {
        body: {
          market_tickers: ['KXTEST-A', 'KXTEST-B'],
          market_candlesticks: [[bar(3_600, '0.4300', '0.4500'), bar(7_200, '0.4400', '0.4600')], [bar(3_600, null, '0.9900')]],
          adjusted_end_ts: 7_200,
        },
      },
    ]);
    const r = await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q);
    expect(r).toEqual({
      markets: [
        { ticker: 'KXTEST-A', bars: [{ endTs: 3_600, yesBidClose: 4300, yesAskClose: 4500 }, { endTs: 7_200, yesBidClose: 4400, yesAskClose: 4600 }] },
        { ticker: 'KXTEST-B', bars: [{ endTs: 3_600, yesBidClose: null, yesAskClose: 9900 }] },
      ],
      adjustedEndTs: 7_200,
    });
  });

  it('gives empty lists for an archived event, and a null adjusted end when Kalshi sends none', async () => {
    const t = setup([{ body: { market_tickers: ['KXTEST-A'], market_candlesticks: [[]] } }]);
    const r = await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q);
    expect(r).toEqual({ markets: [{ ticker: 'KXTEST-A', bars: [] }], adjustedEndTs: null });
  });

  it('reads a null bar list as empty, and still pairs the other markets with their own bars', async () => {
    const t = setup([
      { body: { market_tickers: ['KXTEST-A', 'KXTEST-B'], market_candlesticks: [null, [bar(3_600, '0.4300', '0.4500')]], adjusted_end_ts: 9_000 } },
    ]);
    const r = await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q);
    expect(r.markets).toEqual([
      { ticker: 'KXTEST-A', bars: [] },
      { ticker: 'KXTEST-B', bars: [{ endTs: 3_600, yesBidClose: 4300, yesAskClose: 4500 }] },
    ]);
  });

  it('skips a bar it cannot read, warns, and marks the result incomplete', async () => {
    const t = setup([
      {
        body: {
          market_tickers: ['KXTEST-A'],
          market_candlesticks: [[bar(3_600, '0.4300', '0.4500'), bar(7_200, '0.43001', '0.4500'), { volume_fp: '1.00' }]],
          adjusted_end_ts: 9_000,
        },
      },
    ]);
    const r = await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q);
    expect(r.markets[0]?.bars.map((b) => b.endTs)).toEqual([3_600]);
    expect(r.incomplete).toBe(true);
    expect(t.warnings).toHaveLength(2);
  });

  it('does not mark a clean reply incomplete', async () => {
    const t = setup([{ body: { market_tickers: ['KXTEST-A'], market_candlesticks: [[bar(3_600, '0.4300', '0.4500')]], adjusted_end_ts: 9_000 } }]);
    expect((await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q)).incomplete).toBeUndefined();
  });

  it('reads a quiet bar\'s bid close of 0.0000 as 0 and leaves its meaning to the caller', async () => {
    const t = setup([{ body: { market_tickers: ['KXTEST-A'], market_candlesticks: [[bar(3_600, '0.0000', '0.0100')]], adjusted_end_ts: 9_000 } }]);
    const r = await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q);
    expect(r.markets[0]?.bars).toEqual([{ endTs: 3_600, yesBidClose: 0, yesAskClose: 100 }]);
    expect(r.incomplete).toBeUndefined();
  });

  it('refuses a reply whose tickers and bar lists do not line up, in either direction', async () => {
    const t = setup([
      { body: { market_tickers: ['KXTEST-A', 'KXTEST-B'], market_candlesticks: [[]], adjusted_end_ts: 9_000 } }, // a ticker with no list
      // A list with no ticker: without the check the second list would be dropped without a word.
      { body: { market_tickers: ['KXTEST-A'], market_candlesticks: [[bar(3_600, '0.4300', '0.4500')], [bar(3_600, '0.1000', '0.1200')]], adjusted_end_ts: 9_000 } },
    ]);
    for (let i = 0; i < 2; i += 1) await expect(t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q)).rejects.toThrow(/differ in length/);
  });

  it('refuses a reply that lacks either list or holds the wrong kind', async () => {
    const t = setup([
      { body: { market_tickers: ['KXTEST-A'], market_candlesticks: [{}] } }, // a null list is read as empty
      { body: { market_candlesticks: [] } },
      { body: { market_tickers: [] } },
    ]);
    for (let i = 0; i < 3; i += 1) await expect(t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q)).rejects.toThrow(TypeError);
  });

  it('marks the result incomplete and warns when adjusted_end_ts is present but unusable', async () => {
    const good = [[bar(3_600, '0.4300', '0.4500')]];
    const unusable: unknown[] = ['9000', 9_000.5, -1, 999, 9_001, true, {}];
    const t = setup(unusable.map((v) => ({ body: { market_tickers: ['KXTEST-A'], market_candlesticks: good, adjusted_end_ts: v } })));
    for (let i = 0; i < unusable.length; i += 1) {
      const r = await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q);
      expect(r.incomplete, String(unusable[i])).toBe(true);
      expect(r.adjustedEndTs).toBeNull();
      expect(r.markets[0]?.bars).toHaveLength(1); // the bars themselves are still read
      expect(t.warnings).toHaveLength(i + 1);
    }
  });

  it('accepts an adjusted_end_ts at either edge of the window, and a null one as not cut', async () => {
    const t = setup([
      { body: { market_tickers: [], market_candlesticks: [], adjusted_end_ts: 1_000 } },
      { body: { market_tickers: [], market_candlesticks: [], adjusted_end_ts: 9_000 } },
      { body: { market_tickers: [], market_candlesticks: [], adjusted_end_ts: null } },
    ]);
    const reads = [];
    for (let i = 0; i < 3; i += 1) reads.push(await t.client.eventCandles('KXTEST', 'KXTEST-26JAN01', q));
    expect(reads.map((r) => r.adjustedEndTs)).toEqual([1_000, 9_000, null]);
    expect(reads.map((r) => r.incomplete)).toEqual([undefined, undefined, undefined]);
    expect(t.warnings).toHaveLength(0);
  });
});

describe('fee changes', () => {
  it('reads series fee changes at background priority, with the filters it was given', async () => {
    const t = setup([{ body: { series_fee_change_arr: [syntheticSeriesFeeChange({ fee_multiplier: 1e-7 })] } }]);
    const changes = await t.client.seriesFeeChanges({ seriesTicker: 'KXTEST', showHistorical: true });
    expect(changes.map((c) => [c.seriesTicker, c.feeMultiplier])).toEqual([['KXTEST', '0.0000001']]);
    const url = new URL(t.urls[0]!);
    expect(url.pathname).toBe('/trade-api/v2/series/fee_changes');
    expect(url.searchParams.get('series_ticker')).toBe('KXTEST');
    expect(url.searchParams.get('show_historical')).toBe('true');
    expect(t.acquired[0]?.priority).toBe(Priority.Background);
  });

  it('sends no filters by default, so Kalshi lists only upcoming changes', async () => {
    const t = setup([{ body: { series_fee_change_arr: [] } }]);
    const none = await t.client.seriesFeeChanges();
    expect([...none]).toEqual([]);
    expect(none.skipped).toBe(0); // an empty list that is whole
    expect(new URL(t.urls[0]!).search).toBe('');
  });

  it('skips a series change it can\'t read, reports it and counts it, and rejects a reply without the list', async () => {
    const t = setup([
      { body: { series_fee_change_arr: [syntheticSeriesFeeChange({ id: 'a' }), syntheticSeriesFeeChange({ id: 'b', fee_multiplier: 'x' })] } },
      { body: { series_fee_change_arr: [syntheticSeriesFeeChange({ id: 'a' })] } },
      { body: {} },
    ]);
    const changes = await t.client.seriesFeeChanges();
    expect(changes.map((c) => c.id)).toEqual(['a']);
    expect(changes.skipped).toBe(1);
    expect(t.warnings).toHaveLength(1);
    expect((await t.client.seriesFeeChanges()).skipped).toBe(0);
    await expect(t.client.seriesFeeChanges()).rejects.toThrow(TypeError);
  });

  it('counts the event changes each page skipped', async () => {
    const t = setup([
      { body: { event_fee_changes: [syntheticEventFeeChange({ id: 'e1' }), syntheticEventFeeChange({ id: 'e2', fee_type_override: null })], cursor: 'c1' } },
      { body: { event_fee_changes: [syntheticEventFeeChange({ id: 'e3' })], cursor: '' } },
    ]);
    const pages: { ids: string[]; skipped: number }[] = [];
    for await (const page of t.client.eventFeeChanges({ eventTicker: 'KXTEST-26JAN01' })) pages.push({ ids: page.map((c) => c.id), skipped: page.skipped });
    expect(pages).toEqual([
      { ids: ['e1'], skipped: 1 }, // a half-set override is skipped, not stored
      { ids: ['e3'], skipped: 0 },
    ]);
  });

  it('pages event fee changes by cursor, at background priority', async () => {
    const t = setup([
      { body: { event_fee_changes: [syntheticEventFeeChange({ id: 'e1' })], cursor: 'c1' } },
      { body: { event_fee_changes: [syntheticEventFeeChange({ id: 'e2', fee_type_override: null, fee_multiplier_override: null })], cursor: '' } },
    ]);
    const changes = await collect(t.client.eventFeeChanges({ eventTicker: 'KXTEST-26JAN01' }));
    expect(changes.map((c) => [c.id, c.feeMultiplierOverride])).toEqual([['e1', '0'], ['e2', null]]);
    expect(new URL(t.urls[0]!).pathname).toBe('/trade-api/v2/events/fee_changes');
    expect(new URL(t.urls[0]!).searchParams.get('event_ticker')).toBe('KXTEST-26JAN01');
    expect(new URL(t.urls[1]!).searchParams.get('cursor')).toBe('c1');
    expect(t.acquired.every((a) => a.priority === Priority.Background)).toBe(true);
  });
});

describe('incentive programmes', () => {
  it('pages by next_cursor, sending it back as cursor, until it comes back empty', async () => {
    const t = setup([
      { body: { incentive_programs: [syntheticIncentiveProgram({ id: 'i1' })], next_cursor: 'n1' } },
      { body: { incentive_programs: [syntheticIncentiveProgram({ id: 'i2' })], next_cursor: 'n2' } },
      { body: { incentive_programs: [syntheticIncentiveProgram({ id: 'i3' })], next_cursor: '' } },
    ]);
    const programs = await collect(t.client.incentivePrograms({ status: 'active', type: 'liquidity' }));
    expect(programs.map((p) => p.id)).toEqual(['i1', 'i2', 'i3']);
    expect(new URL(t.urls[0]!).searchParams.has('cursor')).toBe(false);
    expect(new URL(t.urls[1]!).searchParams.get('cursor')).toBe('n1');
    expect(new URL(t.urls[2]!).searchParams.get('cursor')).toBe('n2');
    const q = new URL(t.urls[0]!).searchParams;
    expect(new URL(t.urls[0]!).pathname).toBe('/trade-api/v2/incentive_programs');
    expect(q.get('status')).toBe('active');
    expect(q.get('type')).toBe('liquidity');
    expect(t.acquired.every((a) => a.priority === Priority.Background)).toBe(true);
  });

  it('stops after one page when next_cursor is absent, whatever a cursor field says', async () => {
    const t = setup([{ body: { incentive_programs: [syntheticIncentiveProgram()], cursor: 'ignored' } }]);
    expect(await collect(t.client.incentivePrograms())).toHaveLength(1);
    expect(t.urls).toHaveLength(1);
  });

  it('stops if Kalshi repeats a next_cursor', async () => {
    const t = setup([
      { body: { incentive_programs: [], next_cursor: 'same' } },
      { body: { incentive_programs: [], next_cursor: 'same' } },
    ]);
    await expect(collect(t.client.incentivePrograms())).rejects.toThrow(/cursor repeated/);
  });
});

describe('exchangeStatus', () => {
  const shard = (extra: Record<string, unknown> = {}) => ({ exchange_index: 0, exchange_active: true, trading_active: true, ...extra });

  it('parses the whole exchange\'s status and each shard\'s', async () => {
    const t = setup([
      {
        body: {
          exchange_active: true,
          trading_active: false,
          exchange_index_statuses: [shard({ exchange_index: 0 }), shard({ exchange_index: 3, exchange_active: false, trading_active: false })],
        },
      },
    ]);
    expect(await t.client.exchangeStatus()).toEqual({
      exchangeActive: true,
      tradingActive: false,
      shards: [
        { index: 0, exchangeActive: true, tradingActive: true },
        { index: 3, exchangeActive: false, tradingActive: false },
      ],
    });
  });

  it('reads the transfer flags, at the top and per shard, only when they are booleans', async () => {
    const t = setup([
      {
        body: {
          exchange_active: true,
          trading_active: true,
          intra_exchange_transfers_active: false,
          exchange_index_statuses: [shard({ intra_exchange_transfers_active: true }), shard({ exchange_index: 2, intra_exchange_transfers_active: 'yes' }), shard({ exchange_index: 3 })],
        },
      },
    ]);
    const s = await t.client.exchangeStatus();
    expect(s.transfersActive).toBe(false);
    expect(s.shards.map((x) => x.transfersActive)).toEqual([true, undefined, undefined]);
    expect(s.shards[1]).not.toHaveProperty('transfersActive');
  });

  it('reads a closed exchange as closed', async () => {
    const t = setup([{ body: { exchange_active: false, trading_active: false } }]);
    expect(await t.client.exchangeStatus()).toEqual({ exchangeActive: false, tradingActive: false, shards: [] });
  });

  it.each<[string, unknown]>([
    ['absent', undefined],
    ['null', null],
    ['an empty list', []],
  ])('gives no shards when exchange_index_statuses is %s', async (_name, list) => {
    const t = setup([{ body: { exchange_active: true, trading_active: true, ...(list === undefined ? {} : { exchange_index_statuses: list }) } }]);
    expect((await t.client.exchangeStatus()).shards).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['exchange_active is missing', { trading_active: true }],
    ['trading_active is missing', { exchange_active: true }],
    ['exchange_active is a string', { exchange_active: 'true', trading_active: true }],
    ['trading_active is a number', { exchange_active: true, trading_active: 1 }],
    ['exchange_active is null', { exchange_active: null, trading_active: true }],
    ['both are missing', {}],
  ])('rejects an answer where %s: a pause must never read as open', async (_name, body) => {
    const t = setup([{ body }]);
    await expect(t.client.exchangeStatus()).rejects.toThrow(/exchange\/status/);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a list', []],
    ['a number', 5],
  ])('rejects an answer that is %s', async (_name, body) => {
    const t = setup([{ body }]);
    await expect(t.client.exchangeStatus()).rejects.toThrow(/exchange\/status/);
  });

  it.each<[string, unknown]>([
    ['an object', { a: 1 }],
    ['a string', 'shards'],
    ['a number', 1],
    ['true', true],
  ])('rejects exchange_index_statuses that is %s, not a list', async (_name, list) => {
    const t = setup([{ body: { exchange_active: true, trading_active: true, exchange_index_statuses: list } }]);
    await expect(t.client.exchangeStatus()).rejects.toThrow(/not a list/);
  });

  it.each<[string, unknown]>([
    ['a missing index', shard({ exchange_index: undefined })],
    ['a null index', shard({ exchange_index: null })],
    ['a negative index', shard({ exchange_index: -1 })],
    ['a fractional index', shard({ exchange_index: 1.5 })],
    ['an index that is text', shard({ exchange_index: '1' })],
    ['an infinite index', shard({ exchange_index: 1e999 })],
    ['a missing exchange_active', shard({ exchange_active: undefined })],
    ['a missing trading_active', shard({ trading_active: undefined })],
    ['an exchange_active that is text', shard({ exchange_active: 'true' })],
    ['a trading_active that is a number', shard({ trading_active: 0 })],
    ['a null shard', null],
    ['a shard that is a number', 3],
    ['a shard that is a list', []],
  ])('rejects a shard with %s, even when the others are fine', async (_name, bad) => {
    const t = setup([{ body: { exchange_active: true, trading_active: true, exchange_index_statuses: [shard(), bad] } }]);
    await expect(t.client.exchangeStatus()).rejects.toThrow(/a shard cannot be read/);
  });

  it('accepts index 0 and a shard in a pause', async () => {
    const t = setup([{ body: { exchange_active: true, trading_active: true, exchange_index_statuses: [shard({ exchange_index: 0, trading_active: false })] } }]);
    expect((await t.client.exchangeStatus()).shards).toEqual([{ index: 0, exchangeActive: true, tradingActive: false }]);
  });

  it('is a public read on /exchange/status: no auth headers, at the given priority', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const acquired: (Priority | undefined)[] = [];
    const client = new KalshiPublicClient({
      environment: 'production',
      fetch: async (url, init) => {
        calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
        return new Response(JSON.stringify({ exchange_active: true, trading_active: true }));
      },
      limiter: { acquire: async (_cost, priority) => void acquired.push(priority) },
      sleep: async () => undefined,
    });
    await client.exchangeStatus(Priority.Background);
    await client.exchangeStatus();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://external-api.kalshi.com/trade-api/v2/exchange/status');
    expect(new URL(calls[1]!.url).pathname).toBe('/trade-api/v2/exchange/status');
    for (const c of calls) {
      expect(new URL(c.url).search).toBe('');
      expect(Object.keys(c.headers).map((h) => h.toUpperCase()).filter((h) => h.startsWith('KALSHI-'))).toEqual([]);
      expect(Object.keys(c.headers).map((h) => h.toLowerCase())).not.toContain('authorization');
    }
    expect(acquired).toEqual([Priority.Background, Priority.Interactive]);
  });

  it('rejects when Kalshi answers an error, with no status read', async () => {
    const t = setup([{ status: 404, body: { error: 'nope' } }]);
    await expect(t.client.exchangeStatus()).rejects.toBeInstanceOf(KalshiHttpError);
  });
});

describe("the client's environment", () => {
  const seriesBody = () => JSON.stringify({ series: syntheticSeries() });
  const capturing = (environment: 'production', baseUrl?: string) => {
    const urls: string[] = [];
    const client = new KalshiPublicClient({
      environment,
      baseUrl,
      fetch: async (url) => (urls.push(url), new Response(seriesBody())),
      limiter: { acquire: async () => undefined },
    });
    return { client, urls };
  };

  it("uses Kalshi's documented production address, and says which it is", async () => {
    expect(KALSHI_BASE_URLS).toEqual({ production: 'https://external-api.kalshi.com/trade-api/v2' });
    const production = capturing('production');
    await production.client.series('KXTEST');
    expect(production.urls).toEqual(['https://external-api.kalshi.com/trade-api/v2/series/KXTEST']);
    expect(production.client.environment).toBe('production');
  });

  it('refuses to be built without an environment, or with one it does not know', () => {
    expect(() => new KalshiPublicClient({} as KalshiClientOptions)).toThrow('the Kalshi client needs its environment');
    expect(() => new KalshiPublicClient(undefined as unknown as KalshiClientOptions)).toThrow('the Kalshi client needs its environment');
    expect(() => new KalshiPublicClient({ environment: 'staging' } as unknown as KalshiClientOptions)).toThrow('the Kalshi client needs its environment');
    expect(() => new KalshiPublicClient({ environment: 'demo' } as unknown as KalshiClientOptions)).toThrow('the Kalshi client needs its environment');
  });

  it("refuses an address on Kalshi's demo domain, the older host included", () => {
    expect(() => capturing('production', 'https://external-api.demo.kalshi.co/trade-api/v2')).toThrow("a production Kalshi client can't use a demo address");
    expect(() => capturing('production', 'https://demo-api.kalshi.co/trade-api/v2')).toThrow("a production Kalshi client can't use a demo address");
    // The bare domain, and a trailing dot (an absolute name for the same host).
    expect(() => capturing('production', 'https://kalshi.co/trade-api/v2')).toThrow("a production Kalshi client can't use a demo address");
    expect(() => capturing('production', 'https://demo-api.kalshi.co../trade-api/v2')).toThrow("a production Kalshi client can't use a demo address");
  });

  it("accepts its own environment's older host, and an http address on this PC for a test's fake, the simulated Kalshi's included", async () => {
    const older = capturing('production', 'https://api.elections.kalshi.com/trade-api/v2');
    await older.client.series('KXTEST');
    expect(older.urls).toEqual(['https://api.elections.kalshi.com/trade-api/v2/series/KXTEST']);
    const environment = 'production' as const;
    // `127.1` and `[0:0:0:0:0:0:0:1]` are this PC too: the URL parser makes them `127.0.0.1` and `[::1]`, as fetch connects.
    for (const address of [SYNTHETIC_BASE_URL, 'http://localhost:8080/trade-api/v2', 'http://[::1]:8080/trade-api/v2', 'http://127.5.6.7/trade-api/v2', 'http://127.1/trade-api/v2', 'http://[0:0:0:0:0:0:0:1]/trade-api/v2']) {
      expect(() => capturing(environment, address), `${environment} ${address}`).not.toThrow();
    }
    const fake = capturing('production', SYNTHETIC_BASE_URL);
    await fake.client.series('KXTEST');
    expect(fake.urls).toEqual([`${SYNTHETIC_BASE_URL}/series/KXTEST`]);
  });

  it("refuses a host that is not Kalshi's production, plain http to Kalshi, https to this PC, any other scheme, and a user name, password, query or fragment, with a phrase that names no address", () => {
    const environment = 'production' as const;
    const own = KALSHI_BASE_URLS[environment].replace(/^https:/, '');
    const refused = [
      'https://kalshi.synthetic.test/trade-api/v2', // the simulated Kalshi's old address: a reserved name, but not Kalshi's
      'https://example.test/trade-api/v2',
      'https://kalshi.com.cn/trade-api/v2',
      'https://kalshi.co.uk/trade-api/v2',
      'https://notkalshi.com/trade-api/v2',
      'https://evil-kalshi.co/trade-api/v2',
      'https://external-api.kalshi.com.evil.example/trade-api/v2',
      'https://kalshi.net/trade-api/v2',
      `https://${own.slice(2).split('/')[0]}@evil.example/trade-api/v2`, // the host is evil.example, not Kalshi's
      `http:${own}`,
      `wss:${own}`,
      `ftp:${own}`,
      'https://127.0.0.1/trade-api/v2',
      'https://localhost/trade-api/v2',
      'ws://127.0.0.1/trade-api/v2',
      'http://10.0.0.1/trade-api/v2',
      'http://localhost./trade-api/v2',
      'http://127.0.0.1.example.com/trade-api/v2',
      'http://[::ffff:127.0.0.1]/trade-api/v2', // an IPv4-mapped address: refused, though it is this PC
      // A user name, a password, a query or a fragment, on Kalshi's own host or the fake's: fetch would refuse a URL with credentials
      // and name them in its error, and a query or fragment would turn the routes into query or fragment text.
      `https://u@${own.slice(2)}`,
      `https://:pw@${own.slice(2)}`,
      `https://u:pw@${own.slice(2)}`,
      `https:${own}?x=1`,
      `https:${own}#f`,
      `https:${own}?`, // empty, but the routes would become query text
      `https:${own}#`,
      'http://u:pw@127.0.0.1:9/trade-api/v2',
      'http://127.0.0.1:9/trade-api/v2?x=1',
    ];
    for (const address of refused) {
      expect(() => capturing(environment, address), `${environment} ${address}`).toThrow(
        new Error(`a ${environment} Kalshi client takes only an https address on Kalshi's ${environment} domain, or an http one on this PC for a test's fake`),
      );
    }
    expect(() => capturing('production', 'not an address')).toThrow(new Error('a production Kalshi client was given an address it cannot read'));
    expect(() => capturing('production', 'https://')).toThrow(new Error('a production Kalshi client was given an address it cannot read'));
  });
});

describe('the Kalshi client takes an address by these rules', () => {
  // An https address on Kalshi's production domain, or an http one on this PC; nothing else.
  const hosts = [
    'kalshi.com', 'external-api.kalshi.com', 'external-api-ws.kalshi.com', 'api.elections.kalshi.com', 'api.elections.kalshi.com.', 'KALSHI.COM',
    'kalshi.co', 'external-api.demo.kalshi.co', 'demo-api.kalshi.co', 'demo-api.kalshi.co.', 'demo-api.kalshi.co..',
    'kalshi.com.cn', 'notkalshi.com', 'notkalshi.co', 'kalshi.co.uk', 'kalshi.com.evil.example', 'evil-kalshi.co', 'kalshi.org',
    'kalshi.test', 'api.kalshi.test', 'example.test', 'kalshi.synthetic.test', 'localhost', 'LOCALHOST', '127.0.0.1', '127.9.8.7', '[::1]',
    'localhost.', '127.0.0.1.', '127.0.0.1.example.com', '10.0.0.1',
  ];

  it('takes a base URL exactly when it is https on the production domain, or http on this PC', () => {
    let taken = 0;
    const environment = 'production' as const;
    for (const scheme of ['https:', 'http:', 'wss:', 'ws:', 'ftp:']) {
      for (const h of hosts) {
        const address = `${scheme}//${h}/trade-api/v2`;
        const hostname = new URL(address).hostname;
        const builds = (): unknown => new KalshiPublicClient({ environment, baseUrl: address });
        const allowed = (scheme === 'https:' && environmentOfHost(hostname) === environment) || (scheme === 'http:' && isLoopbackHost(hostname));
        if (allowed) {
          taken += 1;
          expect(builds, `${environment} ${address}`).not.toThrow();
        } else expect(builds, `${environment} ${address}`).toThrow();
      }
    }
    // Production's 6 own hosts over https, and over http the 6 on this PC: localhost, LOCALHOST,
    // 127.0.0.1, 127.9.8.7, [::1], and 127.0.0.1. (a URL parser drops an IPv4 address's trailing dot; `localhost.` keeps its own).
    expect(taken).toBe(6 + 6);
  });
});
