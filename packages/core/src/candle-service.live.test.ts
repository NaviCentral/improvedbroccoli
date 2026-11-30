/**
 * Opt-in test of the candle service against Kalshi's real public API (read-only).
 * Skipped unless IMPROVEDBROCCOLI_LIVE=1. It asserts shapes and request counts and prints counts only.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CandleService, MAX_BARS_PER_REQUEST } from './candle-service';
import { KalshiPublicClient } from './kalshi/client';
import type { Market } from './kalshi/types';
import { MarketDataStore } from './storage/store';
import { asyncApi } from './storage/testing';

const live = process.env.IMPROVEDBROCCOLI_LIVE === '1';

describe.skipIf(!live)('candle service against the live public API', () => {
  let dir: string;
  let store: MarketDataStore;
  let urls: string[];
  const statuses = new Map<number, number>();
  let client: KalshiPublicClient;
  let service: CandleService;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-live-'));
    store = await MarketDataStore.open(dir, 'production');
    urls = [];
    client = new KalshiPublicClient({
      environment: 'production',
      fetch: async (url, init) => {
        urls.push(url);
        const res = await fetch(url, init);
        statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
        return res;
      },
    });
    service = new CandleService({ client, store: asyncApi(store) });
  });
  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const candleRequests = () => urls.filter((u) => u.includes('/candlesticks')).length;

  it('loads a long-lived market in chunks, caches it, and stores its event and series', { timeout: 120_000 }, async () => {
    const now = Math.floor(Date.now() / 1000);
    // A market that has been open for over 30 days and traded recently. Kalshi lists newest first, so page on.
    let pick: Market | undefined;
    let pages = 0;
    for await (const markets of client.markets({ status: 'open', limit: 1000 })) {
      pick = markets
        .filter((m) => (m.openTs ?? now) < now - 30 * 86400 && (m.volume24h ?? 0) > 0)
        .sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0))[0];
      if (pick || ++pages >= 150) break;
    }
    expect(pick).toBeDefined();

    const days = 20;
    const from = now - days * 86400;
    const bars = await service.load({ ticker: pick!.ticker, periodMinutes: 1, fromTs: from, toTs: now });
    const requests = candleRequests();
    console.log(`1-minute bars over ${days} days: ${bars.length} bars in ${requests} candle requests`);
    console.log(`response statuses so far: ${JSON.stringify([...statuses])}`);

    // 20 days of 1-minute bars is 28,800 periods, so at least ceil(28800 / 4800) = 6 requests.
    expect(requests).toBeGreaterThanOrEqual(Math.ceil((days * 1440) / MAX_BARS_PER_REQUEST));
    expect(bars.length).toBeGreaterThan(0);
    const ends = bars.map((b) => b.endTs);
    expect([...ends].sort((a, b) => a - b)).toEqual(ends); // ascending
    expect(new Set(ends).size).toBe(ends.length); // no duplicates across the chunk seams
    expect(bars.every((b) => b.openTs >= from && b.openTs < now)).toBe(true);
    expect(bars.some((b) => b.price.close !== null && b.volume > 0)).toBe(true);

    // The market, its event and its series were fetched and stored on the way.
    const ctx = await asyncApi(store).getMarketContext(pick!.ticker);
    expect(ctx?.event).not.toBeNull();
    expect(ctx?.series).not.toBeNull();
    console.log(`series fee_type ${ctx?.series?.feeType}, category ${ctx?.series?.category}`);

    // The same request again is served from the cache with no new candle requests.
    // Asking again: everything older than a minute is cached. Only the newest bar (and any bar finished since)
    // is fetched again, in one window, so at most one more request; the older bars are identical.
    const again = await service.load({ ticker: pick!.ticker, periodMinutes: 1, fromTs: from, toTs: now });
    expect(candleRequests() - requests).toBeLessThanOrEqual(1);
    // (`again` may be longer, by bars that finished in between.)
    expect(again.slice(0, bars.length - 2)).toEqual(bars.slice(0, -2));

    // A longer hourly range costs only what it needs, and doesn't disturb the 1-minute data.
    const hourly = await service.load({ ticker: pick!.ticker, periodMinutes: 60, fromTs: now - 90 * 86400, toTs: now });
    expect(hourly.length).toBeGreaterThan(0);
    // (The 1-minute bars are all still stored; the count can only have grown by bars that finished since.)
    expect((await asyncApi(store).getCandles(pick!.ticker, 1, 0, 9e12)).length).toBeGreaterThanOrEqual(bars.length);
    console.log(`hourly bars over 90 days: ${hourly.length}`);
  });

  it('finds a settled market in the historical tier and loads its daily candles', { timeout: 60_000 }, async () => {
    const cutoff = await client.historicalCutoff();
    let traded: Market | undefined;
    for await (const markets of client.historicalMarkets({ limit: 100 })) {
      traded = markets.find((m) => (m.volume ?? 0) > 0 && (m.settlementTs ?? Infinity) < cutoff.marketSettledTs);
      if (traded) break;
    }
    expect(traded).toBeDefined();
    const before = urls.length;
    const now = Math.floor(Date.now() / 1000);
    const bars = await service.load({ ticker: traded!.ticker, periodMinutes: 1440, fromTs: now - 400 * 86400, toTs: now });
    const used = urls.slice(before);
    console.log(`historical daily bars: ${bars.length}; requests used the historical candle path: ${used.some((u) => u.includes('/historical/markets/') && u.includes('/candlesticks'))}`);
    expect(bars.length).toBeGreaterThan(0);
    expect(bars.some((b) => b.price.close !== null)).toBe(true);
    expect(used.some((u) => u.includes('/historical/markets/') && u.includes('/candlesticks'))).toBe(true);
  });
});
