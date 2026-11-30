/**
 * Opt-in smoke test against Kalshi's real public API (read-only, no keys).
 * Skipped unless IMPROVEDBROCCOLI_LIVE=1, so normal runs and CI never touch the network.
 * It asserts shapes and prints counts only; nothing it receives is stored.
 */
import { describe, expect, it } from 'vitest';
import { KalshiPublicClient } from './client';
import { Priority } from './rate-limiter';

const live = process.env.IMPROVEDBROCCOLI_LIVE === '1';

describe.skipIf(!live)('live Kalshi public API', () => {
  const client = new KalshiPublicClient({ environment: 'production' });

  it('reads the cutoff, a market page, events, a series and candles from both tiers', { timeout: 60_000 }, async () => {
    const cutoff = await client.historicalCutoff();
    expect(cutoff.marketSettledTs).toBeGreaterThan(1_700_000_000);

    // One page of open markets: no combos, integer prices, sane tick bands.
    const [page] = await collectFirst(client.markets({ status: 'open', limit: 1000 }));
    expect(page!.length).toBeGreaterThan(0);
    expect(page!.some((m) => m.isCombo)).toBe(false);
    for (const m of page!) {
      for (const v of [m.yesBid, m.yesAsk, m.lastPrice]) {
        if (v !== null) expect(Number.isInteger(v)).toBe(true);
      }
      for (const r of m.priceRanges) expect(r.step).toBeGreaterThan(0);
    }
    const statuses = new Set(page!.map((m) => m.status));
    console.log(`open markets page: ${page!.length}, statuses: ${[...statuses].join(',')}`);

    // Kalshi lists the newest markets first, and a brand-new market has no completed hourly bar yet.
    // Page on until there are a few markets that opened over 3 hours ago and have traded.
    const now = Math.floor(Date.now() / 1000);
    const pool: typeof page = [];
    let pages = 0;
    for await (const markets of client.markets({ status: 'open', limit: 1000 })) {
      pool.push(...markets.filter((m) => (m.openTs ?? now) < now - 3 * 3600 && (m.volume24h ?? 0) > 0));
      if (pool.length >= 5 || ++pages >= 40) break;
    }
    const candidates = pool.sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0)).slice(0, 5);
    expect(candidates.length).toBeGreaterThan(0);
    let candles: Awaited<ReturnType<typeof client.candles>> = [];
    for (const market of candidates) {
      const event = await client.event(market.eventTicker);
      const series = await client.series(event.seriesTicker);
      candles = await client.candles(series.ticker, market.ticker, {
        startTs: now - 3 * 86400,
        endTs: now,
        periodMinutes: 60,
      });
      console.log(`candidate: shard ${market.exchangeIndex}, fee_type ${series.feeType}, category ${series.category}, candles ${candles.length}`);
      if (candles.length > 0) break;
    }
    expect(candles.length).toBeGreaterThan(0);
    // These markets traded, so some live candle must have a close price and volume
    // (a wrong field name would give all-null and zero).
    expect(candles.some((c) => c.price.close !== null && c.volume > 0)).toBe(true);
    const bars = candles.map((c) => c.openTs);
    expect([...bars].sort((a, b) => a - b)).toEqual(bars); // ascending
    console.log(`live candles: ${candles.length}`);

    // A settled market from the historical tier, and its daily candles.
    const [hist] = await collectFirst(client.historicalMarkets({ limit: 20 }, Priority.Interactive));
    expect(hist!.length).toBeGreaterThan(0);
    expect(hist!.some((m) => m.isCombo)).toBe(false);
    const traded = hist!.find((m) => (m.volume ?? 0) > 0);
    expect(traded).toBeDefined(); // some settled market in the page traded
    const hcandles = await client.historicalCandles(traded!.ticker, {
      startTs: now - 400 * 86400,
      endTs: now,
      periodMinutes: 1440,
    });
    // The historical tier uses different field names; a parser bug would give all-null and zero.
    expect(hcandles.length).toBeGreaterThan(0);
    expect(hcandles.some((c) => c.price.close !== null && c.volume > 0)).toBe(true);
    console.log(`historical market status: ${traded!.status}, daily candles: ${hcandles.length}`);

    // The historical list with a series, the way the pricing's past-results read asks. Kalshi answered 400 when the combo
    // filter went with a series (2026-11-12), so this catches a client that sends both.
    const [bySeries] = await collectFirst(client.historicalMarkets({ seriesTicker: 'KXHIGHNY', limit: 5 }, Priority.Interactive));
    expect(bySeries).toBeDefined();
    console.log(`historical markets of a series: ${bySeries!.length}`);

    // Events and the series list are reachable.
    const [events] = await collectFirst(client.events({ limit: 5 }));
    expect(events!.length).toBeGreaterThan(0);
    const all = await client.seriesList('Economics');
    console.log(`economics series: ${all.length}`);
  });
});

async function collectFirst<T>(gen: AsyncGenerator<T[]>): Promise<T[][]> {
  const first = await gen.next();
  await gen.return(undefined);
  return first.done ? [] : [first.value];
}
