import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CandleService,
  CUTOFF_TTL_SECONDS,
  MAX_BARS_PER_LOAD,
  MAX_BARS_PER_REQUEST,
  type CandleClient,
} from './candle-service';
import { KalshiHttpError } from './kalshi/client';
import { event, market, series, syntheticLiveCandle } from './kalshi/fixtures';
import { parseCandle } from './kalshi/parse';
import type { Candle, HistoricalCutoff, KalshiEvent, Market, Series } from './kalshi/types';
import { barEnd, barOpen } from './live/period';
import { MarketDataStore } from './storage/store';
import { asyncApi } from './storage/testing';
import { useTempDir } from './test-support/temp-dir';

type Period = 1 | 60 | 1440;
interface Call {
  tier: 'live' | 'hist';
  startTs: number;
  endTs: number;
  periodMinutes: Period;
}

/**
 * A fake Kalshi. Like the real one it returns a bar for every period boundary whose END stamp lies in
 * [startTs, endTs] (inclusive), but only if `trades(end)` says the market had activity then, refuses
 * windows over 5,000 bars, and 404s for the tier that doesn't hold the market.
 */
class FakeClient implements CandleClient {
  environment: 'production' = 'production';
  calls: Call[] = [];
  other: string[] = [];
  markets = new Map<string, Market>();
  events = new Map<string, KalshiEvent>([['KXTEST-26JAN01', event()]]);
  seriesMap = new Map<string, Series>([['KXTEST', series()]]);
  /** Markets that settled before T0 + 5 days are archived. */
  cutoff: HistoricalCutoff = { marketSettledTs: 1_800_000_000 - (1_800_000_000 % 86400) + 5 * 86400, tradesCreatedTs: 0, ordersUpdatedTs: 0 };
  cutoffCalls = 0;
  cutoffError: Error | undefined;
  /** Which tier holds the market. */
  holds: 'live' | 'hist' | 'both' | 'none' = 'live';
  trades: (endTs: number) => boolean = () => true;
  /** Fail the Nth candle request (1-based) with a server error. */
  failOnCall: number | undefined;
  eventError: Error | undefined;
  seriesError: Error | undefined;

  async market(ticker: string): Promise<Market> {
    this.other.push(`market:${ticker}`);
    const m = this.markets.get(ticker);
    if (!m) throw new KalshiHttpError(404, `/markets/${ticker}`, 'not found');
    return m;
  }
  async historicalMarket(ticker: string): Promise<Market> {
    this.other.push(`historicalMarket:${ticker}`);
    const m = this.markets.get(ticker);
    if (!m) throw new KalshiHttpError(404, `/historical/markets/${ticker}`, 'not found');
    return m;
  }
  async event(t: string): Promise<KalshiEvent> {
    this.other.push(`event:${t}`);
    if (this.eventError) throw this.eventError;
    return this.events.get(t)!;
  }
  async series(t: string): Promise<Series> {
    this.other.push(`series:${t}`);
    if (this.seriesError) throw this.seriesError;
    return this.seriesMap.get(t)!;
  }
  async historicalCutoff(): Promise<HistoricalCutoff> {
    this.cutoffCalls++;
    if (this.cutoffError) throw this.cutoffError;
    return this.cutoff;
  }
  private bars(q: { startTs: number; endTs: number; periodMinutes: Period }): Candle[] {
    const P = q.periodMinutes * 60;
    if ((q.endTs - q.startTs) / P > 5000) throw new KalshiHttpError(400, '/candlesticks', 'max candlesticks: 5000');
    const out: Candle[] = [];
    for (let end = Math.ceil(q.startTs / P) * P; end <= q.endTs; end += P) {
      if (this.trades(end)) out.push(parseCandle(syntheticLiveCandle(end), q.periodMinutes));
    }
    return out;
  }
  async candles(_s: string, _t: string, q: { startTs: number; endTs: number; periodMinutes: Period }): Promise<Candle[]> {
    this.calls.push({ tier: 'live', ...q });
    if (this.calls.length === this.failOnCall) throw new KalshiHttpError(500, '/candlesticks', 'down');
    if (this.holds === 'hist' || this.holds === 'none') throw new KalshiHttpError(404, '/candlesticks', 'not found');
    return this.bars(q);
  }
  async historicalCandles(_t: string, q: { startTs: number; endTs: number; periodMinutes: Period }): Promise<Candle[]> {
    this.calls.push({ tier: 'hist', ...q });
    if (this.calls.length === this.failOnCall) throw new KalshiHttpError(500, '/candlesticks', 'down');
    if (this.holds === 'live' || this.holds === 'none') throw new KalshiHttpError(404, '/candlesticks', 'not found');
    return this.bars(q);
  }
}

const HOUR = 3600;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000 - (1_800_000_000 % DAY); // a day boundary
const iso = (t: number): string => new Date(t * 1000).toISOString();
const tmp = useTempDir('improvedbroccoli-candles-');
let store: MarketDataStore;
let client: FakeClient;
let clock: number;

const service = () => new CandleService({ client, store: asyncApi(store), now: () => clock });
/** An open market whose life covers the test ranges: opened 10 days before T0, closing 400 days after. */
const live = market({ open_time: iso(T0 - 10 * DAY), close_time: iso(T0 + 400 * DAY), expiration_time: iso(T0 + 400 * DAY) });

beforeEach(async () => {
  store = await MarketDataStore.open(tmp.dir, 'production');
  client = new FakeClient();
  client.markets.set(live.ticker, live);
  clock = T0 + 30 * DAY;
});
afterEach(async () => {
  try {
    store.close();
  } catch {
    /* closed by the test */
  }
});

const req = (fromTs: number, toTs: number, periodMinutes: Period = 60, ticker = live.ticker) => ({
  ticker,
  periodMinutes,
  fromTs,
  toTs,
});

describe('windows', () => {
  it('turns a request for bars OPENED in [from, to) into the end-stamp window Kalshi uses', async () => {
    const bars = await service().load(req(T0, T0 + 3 * HOUR));
    expect(client.calls).toEqual([{ tier: 'live', startTs: T0 + HOUR, endTs: T0 + 4 * HOUR - 1, periodMinutes: 60 }]);
    // Bars open at T0, T0+1h, T0+2h: their end stamps are T0+1h, +2h, +3h.
    expect(bars.map((b) => b.openTs)).toEqual([T0, T0 + HOUR, T0 + 2 * HOUR]);
    expect(bars.map((b) => b.endTs)).toEqual([T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR]);
  });

  it('fetches the newest bar again on the next load, since Kalshi may still be finalising it', async () => {
    clock = T0 + 5 * HOUR + 10;
    const svc = service();
    await svc.load(req(T0, T0 + 10 * HOUR, 1));
    const nowEdge = T0 + 5 * HOUR; // "now" rounded down to the minute
    client.calls = [];
    clock += 40; // still the same minute
    await svc.load(req(T0, T0 + 10 * HOUR, 1));
    // Everything older than a period is settled; only the newest bar is asked for again.
    expect(client.calls).toEqual([{ tier: 'live', startTs: nowEdge - 60 + 1, endTs: nowEdge, periodMinutes: 1 }]);
    client.calls = [];
    clock += 120; // two more minutes: the old newest bar is now safely behind us
    await svc.load(req(T0, T0 + 10 * HOUR, 1));
    expect(client.calls).toEqual([{ tier: 'live', startTs: nowEdge - 60 + 1, endTs: nowEdge + 120, periodMinutes: 1 }]);
  });

  it('does not fetch the newest bar again for a range that ended long ago', async () => {
    const svc = service();
    await svc.load(req(T0, T0 + 6 * HOUR)); // far before "now" (30 days later)
    client.calls = [];
    await svc.load(req(T0, T0 + 6 * HOUR));
    expect(client.calls).toEqual([]);
  });

  it('stores the newest bar and returns it even though it is not yet marked as fetched', async () => {
    clock = T0 + 5 * HOUR + 10;
    const bars = await service().load(req(T0 + 4 * HOUR, T0 + 10 * HOUR, 1));
    expect(bars.at(-1)?.endTs).toBe(T0 + 5 * HOUR); // the newest finished bar is in the result
    expect(await asyncApi(store).getCoverage(live.ticker, 1)).toEqual([{ lo: T0 + 4 * HOUR + 60, hi: T0 + 5 * HOUR - 60 }]);
  });

  it('returns nothing, and asks for nothing, for a range that has not finished yet', async () => {
    clock = T0 + HOUR / 2;
    expect(await service().load(req(T0, T0 + 3 * HOUR))).toEqual([]);
    expect(client.calls).toEqual([]);
  });

  it('never asks past now, so a bar still forming is not requested or marked fetched', async () => {
    clock = T0 + 2 * HOUR + 600; // the bar ending at T0+3h hasn't finished
    const svc = service();
    const bars = await svc.load(req(T0, T0 + 10 * HOUR));
    expect(client.calls[0]!.endTs).toBe(T0 + 2 * HOUR); // "now" rounded down to the hour
    expect(bars.map((b) => b.endTs)).toEqual([T0 + HOUR, T0 + 2 * HOUR]);

    clock = T0 + 5 * HOUR;
    client.calls = [];
    const later = await svc.load(req(T0, T0 + 10 * HOUR));
    // The bar that ended at T0+2h was the newest last time, so it is asked for again along with the new ones.
    expect(client.calls).toEqual([{ tier: 'live', startTs: T0 + HOUR + 1, endTs: T0 + 5 * HOUR, periodMinutes: 60 }]);
    expect(later.map((b) => b.endTs)).toEqual([T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR, T0 + 4 * HOUR, T0 + 5 * HOUR]);
  });
});

describe('caching', () => {
  it('makes no request for a stretch it already holds', async () => {
    const svc = service();
    const first = await svc.load(req(T0, T0 + 6 * HOUR));
    client.calls = [];
    const second = await svc.load(req(T0, T0 + 6 * HOUR));
    expect(client.calls).toEqual([]);
    expect(second).toEqual(first);
    expect((await svc.load(req(T0 + HOUR, T0 + 3 * HOUR))).map((b) => b.openTs)).toEqual([T0 + HOUR, T0 + 2 * HOUR]);
    expect(client.calls).toEqual([]); // a sub-range needs nothing either
  });

  it('asks only for the gap when a range is extended', async () => {
    const svc = service();
    await svc.load(req(T0 + 2 * HOUR, T0 + 4 * HOUR)); // end stamps +3h..+5h-1
    client.calls = [];
    const bars = await svc.load(req(T0, T0 + 6 * HOUR));
    expect(client.calls.map((c) => [c.startTs, c.endTs])).toEqual([
      [T0 + HOUR, T0 + 3 * HOUR - 1], // before
      [T0 + 5 * HOUR, T0 + 7 * HOUR - 1], // after
    ]);
    expect(bars.map((b) => b.openTs)).toEqual([0, 1, 2, 3, 4, 5].map((h) => T0 + h * HOUR));
  });

  it('counts a quiet stretch as fetched even though no bars came back', async () => {
    client.trades = () => false;
    const svc = service();
    expect(await svc.load(req(T0, T0 + 6 * HOUR))).toEqual([]);
    expect(client.calls).toHaveLength(1);
    expect(await svc.load(req(T0, T0 + 6 * HOUR))).toEqual([]);
    expect(client.calls).toHaveLength(1); // not asked again
  });

  it('shares the work between two simultaneous requests for the same market and period', async () => {
    const svc = service();
    const [a, b] = await Promise.all([svc.load(req(T0, T0 + 6 * HOUR)), svc.load(req(T0, T0 + 6 * HOUR))]);
    expect(a).toEqual(b);
    expect(client.calls).toHaveLength(1);
  });

  it('keeps periods apart', async () => {
    const svc = service();
    await svc.load(req(T0, T0 + 6 * HOUR, 60));
    await svc.load(req(T0, T0 + 6 * HOUR, 1));
    expect(client.calls.map((c) => c.periodMinutes)).toEqual([60, 1]);
  });
});

describe('chunking', () => {
  it('splits a long range into requests of at most 4,800 periods, with no gap and no overlap', async () => {
    const bars = 20_000;
    const svc = service();
    const out = await svc.load(req(T0, T0 + bars * 60, 1));
    expect(client.calls.length).toBe(Math.ceil(bars / MAX_BARS_PER_REQUEST));
    for (const c of client.calls) expect((c.endTs - c.startTs) / 60).toBeLessThanOrEqual(MAX_BARS_PER_REQUEST);
    for (let i = 1; i < client.calls.length; i++) {
      expect(client.calls[i]!.startTs).toBe(client.calls[i - 1]!.endTs + 1); // contiguous
    }
    expect(out).toHaveLength(bars); // every bar present exactly once
    expect(new Set(out.map((b) => b.endTs)).size).toBe(bars);
  });

  it('refuses an absurdly large request', async () => {
    await expect(service().load(req(0, (MAX_BARS_PER_LOAD + 1) * 60, 1))).rejects.toThrow(/more than/);
  });
});

describe('tiers', () => {
  it('uses the live tier for a market that has not settled', async () => {
    await service().load(req(T0, T0 + 2 * HOUR));
    expect(client.calls.map((c) => c.tier)).toEqual(['live']);
  });

  it('uses the historical tier for a market that settled before the archive cutoff', async () => {
    // Settled at T0+10h, which is before the archive cutoff of T0+5 days.
    client.markets.set(live.ticker, { ...live, status: 'finalized', settlementTs: T0 + 10 * HOUR, closeTs: T0 + 10 * HOUR });
    client.holds = 'hist';
    await service().load(req(T0, T0 + 2 * HOUR));
    expect(client.calls.map((c) => c.tier)).toEqual(['hist']);
  });

  it('uses the live tier for a market that settled after the cutoff', async () => {
    // Settled at T0+20 days, after the cutoff, so the live tier still holds it.
    client.markets.set(live.ticker, { ...live, status: 'finalized', settlementTs: T0 + 20 * DAY, closeTs: T0 + 20 * DAY });
    await service().load(req(T0, T0 + 2 * HOUR));
    expect(client.calls.map((c) => c.tier)).toEqual(['live']);
  });

  it('falls back to the other tier on a 404', async () => {
    client.holds = 'hist'; // the live tier says "not found", though the market has no settlement time
    const bars = await service().load(req(T0, T0 + 2 * HOUR));
    expect(client.calls.map((c) => c.tier)).toEqual(['live', 'hist']);
    expect(bars).toHaveLength(2);
  });

  it('fails, and records nothing, if neither tier has the market', async () => {
    client.holds = 'none';
    const svc = service();
    await expect(svc.load(req(T0, T0 + 2 * HOUR))).rejects.toMatchObject({ status: 404 });
    expect(await store.getCoverage(live.ticker, 60)).toEqual([]);
    client.holds = 'live'; // and a retry works
    expect(await svc.load(req(T0, T0 + 2 * HOUR))).toHaveLength(2);
  });

  it('does not treat other errors as a missing market', async () => {
    client.trades = () => {
      throw new KalshiHttpError(500, '/candlesticks', 'down');
    };
    await expect(service().load(req(T0, T0 + 2 * HOUR))).rejects.toMatchObject({ status: 500 });
    expect(client.calls.map((c) => c.tier)).toEqual(['live']); // no fallback
  });

  it('tries the live tier if the archive cutoff cannot be fetched, and asks for the cutoff again next time', async () => {
    // Settled long ago, so the cutoff would normally send this load to the archive.
    client.markets.set(live.ticker, { ...live, status: 'finalized', settlementTs: T0 + 10 * HOUR, closeTs: T0 + 10 * HOUR });
    client.cutoffError = new KalshiHttpError(500, '/historical/cutoff', 'down');
    const svc = service();
    const bars = await svc.load(req(T0, T0 + 2 * HOUR));
    expect(bars).toHaveLength(2);
    expect(client.calls.map((c) => c.tier)).toEqual(['live']);
    expect(client.cutoffCalls).toBe(1);
    // The failure was not cached: once the cutoff works, it is asked for again and the archive is used.
    client.cutoffError = undefined;
    client.holds = 'hist';
    client.calls = [];
    await svc.load(req(T0 + 2 * HOUR, T0 + 4 * HOUR));
    expect(client.cutoffCalls).toBe(2);
    expect(client.calls.map((c) => c.tier)).toEqual(['hist']);
  });

  it('asks for the archive cutoff once, until it goes stale', async () => {
    client.markets.set(live.ticker, { ...live, status: 'finalized', settlementTs: T0 + 20 * DAY, closeTs: T0 + 20 * DAY });
    const svc = service();
    await svc.load(req(T0, T0 + 2 * HOUR));
    await svc.load(req(T0 + 10 * HOUR, T0 + 12 * HOUR));
    expect(client.cutoffCalls).toBe(1);
    clock += CUTOFF_TTL_SECONDS + 1;
    await svc.load(req(T0 + 20 * HOUR, T0 + 22 * HOUR));
    expect(client.cutoffCalls).toBe(2);
  });
});

describe("the market's life", () => {
  it('asks only for the span from opening to settlement, however wide the request', async () => {
    // Opened at T0+1h, settled at T0+4h (long before "now").
    client.markets.set(live.ticker, { ...live, status: 'finalized', openTs: T0 + HOUR, closeTs: T0 + 4 * HOUR, settlementTs: T0 + 4 * HOUR });
    client.holds = 'hist';
    const bars = await service().load(req(T0 - 20 * DAY, T0 + 30 * DAY));
    expect(client.calls).toEqual([{ tier: 'hist', startTs: T0 + HOUR + 1, endTs: T0 + 5 * HOUR, periodMinutes: 60 }]);
    expect(bars.map((b) => b.endTs)).toEqual([T0 + 2 * HOUR, T0 + 3 * HOUR, T0 + 4 * HOUR, T0 + 5 * HOUR]);
  });

  it('asks for nothing before a market has opened', async () => {
    client.markets.set(live.ticker, { ...live, openTs: clock + 10 * DAY });
    expect(await service().load(req(T0, clock + 20 * DAY))).toEqual([]);
    expect(client.calls).toEqual([]);
  });

  it('does not fetch the last bar again for a market that ended long ago', async () => {
    client.markets.set(live.ticker, { ...live, status: 'finalized', closeTs: T0 + 4 * HOUR, settlementTs: T0 + 4 * HOUR });
    client.holds = 'hist';
    const svc = service();
    await svc.load(req(T0 - DAY, clock));
    client.calls = [];
    await svc.load(req(T0 - DAY, clock));
    expect(client.calls).toEqual([]);
  });

  it('fetches the last bar again for a market that settled less than two periods ago', async () => {
    const settled = clock - HOUR / 2; // half an hour before "now"
    client.markets.set(live.ticker, { ...live, status: 'finalized', closeTs: settled, settlementTs: settled });
    const svc = service();
    await svc.load(req(clock - 5 * HOUR, clock + HOUR));
    client.calls = [];
    await svc.load(req(clock - 5 * HOUR, clock + HOUR));
    // Only the bar that ended at "now" (not yet marked as fetched) is asked for again.
    expect(client.calls).toEqual([{ tier: 'live', startTs: clock - HOUR + 1, endTs: clock, periodMinutes: 60 }]);
  });

  it('stops a closed, unsettled market at its close, though its expiry is far later', async () => {
    client.markets.set(live.ticker, { ...live, status: 'closed', closeTs: T0 + 4 * HOUR, expirationTs: T0 + 400 * DAY });
    const svc = service();
    await svc.load(req(T0 - DAY, clock));
    // One request, ending an hour after the close (late trades), not at "now".
    expect(client.calls).toEqual([{ tier: 'live', startTs: T0 - DAY + HOUR, endTs: T0 + 5 * HOUR, periodMinutes: 60 }]);
    client.calls = [];
    await svc.load(req(T0 - DAY, clock));
    expect(client.calls).toEqual([]); // and nothing is asked for again
  });

  it('copes with an open market that has no close or expiry time', async () => {
    client.markets.set(live.ticker, { ...live, closeTs: null, expirationTs: null });
    expect(await service().load(req(T0, T0 + 2 * HOUR))).toHaveLength(2);
  });

  it('uses the close time for a settled market that has no settlement time', async () => {
    client.markets.set(live.ticker, { ...live, status: 'finalized', settlementTs: null, closeTs: T0 + 4 * HOUR, expirationTs: null });
    await service().load(req(T0 - DAY, clock));
    expect(client.calls).toEqual([{ tier: 'live', startTs: T0 - DAY + HOUR, endTs: T0 + 5 * HOUR, periodMinutes: 60 }]);
  });
});

describe('the event and series', () => {
  it('are not needed to load an archived market', async () => {
    client.markets.set(live.ticker, { ...live, status: 'finalized', settlementTs: T0 + 10 * HOUR, closeTs: T0 + 10 * HOUR });
    client.holds = 'hist';
    client.eventError = new KalshiHttpError(404, '/events/x', 'not found');
    client.seriesError = new KalshiHttpError(500, '/series/x', 'down');
    const bars = await service().load(req(T0, T0 + 2 * HOUR));
    expect(bars).toHaveLength(2);
    expect(client.other).toEqual(['market:KXTEST-26JAN01-T50']); // no event or series fetch at all
  });

  it('are needed for the live tier: a failed event fetch fails the load and records nothing', async () => {
    client.eventError = new KalshiHttpError(500, '/events/x', 'down');
    await expect(service().load(req(T0, T0 + 2 * HOUR))).rejects.toMatchObject({ status: 500 });
    expect(client.calls).toEqual([]);
    expect(await asyncApi(store).getCoverage(live.ticker, 60)).toEqual([]);
  });

  it('are fetched once per load, however many windows it takes', async () => {
    await service().load(req(T0, T0 + 12_000 * 60, 1)); // three windows
    expect(client.calls).toHaveLength(3);
    expect(client.other).toEqual(['market:KXTEST-26JAN01-T50', 'event:KXTEST-26JAN01', 'series:KXTEST']);
  });

  it('may fail to fetch the series without failing the load', async () => {
    client.seriesError = new KalshiHttpError(500, '/series/x', 'down');
    expect(await service().load(req(T0, T0 + 2 * HOUR))).toHaveLength(2);
    expect((await asyncApi(store).getMarketContext(live.ticker))?.series).toBeNull();
  });
});

describe('failures part-way through a load', () => {
  it('keeps the chunks already fetched, and a retry fetches only the rest', async () => {
    client.failOnCall = 2; // the second of three chunks fails
    const svc = service();
    const bars = 3 * MAX_BARS_PER_REQUEST;
    await expect(svc.load(req(T0, T0 + bars * 60, 1))).rejects.toMatchObject({ status: 500 });
    expect(client.calls).toHaveLength(2);
    const covered = await asyncApi(store).getCoverage(live.ticker, 1);
    expect(covered).toHaveLength(1); // chunk 1 only
    expect(covered[0]!.lo).toBe(T0 + 60);

    client.failOnCall = undefined;
    client.calls = [];
    const out = await svc.load(req(T0, T0 + bars * 60, 1));
    expect(client.calls).toHaveLength(2); // chunks 2 and 3; chunk 1 is not fetched again
    expect(client.calls[0]!.startTs).toBe(covered[0]!.hi + 1);
    expect(out).toHaveLength(bars);
  });
});

describe('daily bars', () => {
  it('loads 1440-minute bars with the same window arithmetic', async () => {
    const svc = service();
    const bars = await svc.load(req(T0, T0 + 5 * DAY, 1440));
    expect(client.calls).toEqual([{ tier: 'live', startTs: T0 + DAY, endTs: T0 + 6 * DAY - 1, periodMinutes: 1440 }]);
    expect(bars.map((b) => b.openTs)).toEqual([0, 1, 2, 3, 4].map((d) => T0 + d * DAY));
    expect(bars.map((b) => b.endTs)).toEqual([1, 2, 3, 4, 5].map((d) => T0 + d * DAY));
  });
});

describe('the market behind the candles', () => {
  it('fetches and stores a market the catalog does not hold, with its event and series, once', async () => {
    const svc = service();
    await svc.load(req(T0, T0 + 2 * HOUR));
    expect(client.other).toEqual(['market:KXTEST-26JAN01-T50', 'event:KXTEST-26JAN01', 'series:KXTEST']);
    const ctx = await asyncApi(store).getMarketContext(live.ticker);
    expect(ctx?.event?.seriesTicker).toBe('KXTEST');
    expect(ctx?.series?.ticker).toBe('KXTEST');

    client.other = [];
    await svc.load(req(T0 + 5 * HOUR, T0 + 7 * HOUR)); // more candles needed, but the market is known now
    expect(client.other).toEqual([]);
  });

  it('finds an archived market through the historical endpoint', async () => {
    const archived = { ...live, status: 'finalized', settlementTs: T0 + 10 * HOUR, closeTs: T0 + 10 * HOUR };
    client.markets.clear();
    client.market = async () => {
      throw new KalshiHttpError(404, '/markets/x', 'not found');
    };
    client.historicalMarket = async () => archived;
    client.holds = 'hist';
    await service().load(req(T0, T0 + 2 * HOUR));
    expect(client.calls.map((c) => c.tier)).toEqual(['hist']);
  });

  it('refreshes a market flagged stale before using it', async () => {
    await asyncApi(store).upsertMarkets([live], clock - 100);
    await asyncApi(store).upsertEvents([event()], clock - 100);
    await asyncApi(store).upsertSeries([series()], clock - 100);
    await asyncApi(store).markUnseen(clock);
    expect((await asyncApi(store).getMarketContext(live.ticker))?.stale).toBe(true);

    await service().load(req(T0, T0 + 2 * HOUR));
    expect(client.other).toEqual(['market:KXTEST-26JAN01-T50']); // refreshed; event and series already held
    expect((await asyncApi(store).getMarketContext(live.ticker))?.stale).toBe(false);
  });

  it('falls back to the stale record when it cannot be refreshed, so cached candles still load offline', async () => {
    const api = asyncApi(store);
    await api.upsertMarkets([live], clock - 100);
    await api.upsertEvents([event()], clock - 100);
    await api.upsertSeries([series()], clock - 100);
    const svc = service();
    await svc.load(req(T0, T0 + 6 * HOUR)); // fills the cache
    await api.markUnseen(clock);
    client.market = async () => {
      throw new KalshiHttpError(503, '/markets/x', 'offline');
    };
    client.historicalMarket = client.market;
    client.calls = [];
    const bars = await svc.load(req(T0, T0 + 6 * HOUR));
    expect(bars).toHaveLength(6);
    expect(client.calls).toEqual([]);
  });

  it('fails when the market is not held and cannot be fetched', async () => {
    client.market = async () => {
      throw new KalshiHttpError(503, '/markets/x', 'offline');
    };
    await expect(service().load(req(T0, T0 + 2 * HOUR))).rejects.toMatchObject({ status: 503 });
  });

  it('refuses a combo market', async () => {
    client.markets.set('KXMVE-1', market({ ticker: 'KXMVE-1', mve_collection_ticker: 'KXMVE-C' }));
    await expect(service().load(req(T0, T0 + 2 * HOUR, 60, 'KXMVE-1'))).rejects.toThrow(/combo/);
    expect(client.calls).toEqual([]);
  });

  it('does not fetch the market at all when everything asked for is already cached', async () => {
    const svc = service();
    await svc.load(req(T0, T0 + 2 * HOUR));
    client.other = [];
    await svc.load(req(T0, T0 + 2 * HOUR));
    expect(client.other).toEqual([]);
  });
});

describe('a response with a bar that could not be read', () => {
  it('keeps the readable bars but does not record the window as fetched, so the next load asks again', async () => {
    const realCandles = client.candles.bind(client);
    let damaged = true;
    client.candles = async (...args) => {
      const bars = await realCandles(...args);
      if (damaged) (bars as typeof bars & { incomplete?: boolean }).incomplete = true;
      return bars;
    };
    const svc = service();
    const first = await svc.load(req(T0, T0 + 3 * HOUR));
    expect(first).toHaveLength(3); // what was readable is stored and returned
    expect(await asyncApi(store).getCoverage(live.ticker, 60)).toEqual([]); // but nothing is claimed as fetched
    client.calls = [];
    damaged = false;
    expect(await svc.load(req(T0, T0 + 3 * HOUR))).toHaveLength(3);
    expect(client.calls).toHaveLength(1); // asked again
    expect((await asyncApi(store).getCoverage(live.ticker, 60)).length).toBe(1); // and now recorded
    client.calls = [];
    await svc.load(req(T0, T0 + 3 * HOUR));
    expect(client.calls).toEqual([]);
  });
});

describe('cancelling', () => {
  it('refuses to start a load that is already cancelled', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(service().load(req(T0, T0 + 2 * HOUR), undefined, ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.calls).toEqual([]);
  });

  it('stops before the next window, and keeps the windows already fetched', async () => {
    const ctrl = new AbortController();
    client.trades = () => {
      ctrl.abort(); // cancelled while the first window is being answered
      return true;
    };
    const bars = 3 * MAX_BARS_PER_REQUEST;
    await expect(service().load(req(T0, T0 + bars * 60, 1), undefined, ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.calls).toHaveLength(1);
    expect(await asyncApi(store).getCoverage(live.ticker, 1)).toHaveLength(1); // the first window is cached
  });

  it('never starts a load that was cancelled while it waited behind another for the same market', async () => {
    const svc = service();
    const first = svc.load(req(T0, T0 + 3 * HOUR));
    const ctrl = new AbortController();
    const second = svc.load(req(T0 + 10 * HOUR, T0 + 13 * HOUR), undefined, ctrl.signal);
    ctrl.abort();
    await first;
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.calls).toHaveLength(1); // only the first load asked Kalshi for anything
  });

  it('a cancelled load does not stop the next one for the same market', async () => {
    const svc = service();
    const ctrl = new AbortController();
    const cancelled = svc.load(req(T0, T0 + 3 * HOUR), undefined, ctrl.signal);
    ctrl.abort();
    await expect(cancelled).rejects.toBeDefined();
    expect(await svc.load(req(T0, T0 + 3 * HOUR))).toHaveLength(3);
  });
});

describe('market()', () => {
  it('serves a market the catalog holds without asking Kalshi', async () => {
    await asyncApi(store).upsertMarkets([live], clock - 100);
    const { context, refreshed } = await service().market(live.ticker);
    expect(refreshed).toBe(false);
    expect(context.market.ticker).toBe(live.ticker);
    expect(client.other).toEqual([]);
  });

  it('fetches and stores a market the catalog lacks', async () => {
    const { refreshed } = await service().market(live.ticker);
    expect(refreshed).toBe(true);
    expect(client.other).toEqual(['market:KXTEST-26JAN01-T50']);
    expect(await asyncApi(store).getMarketContext(live.ticker)).not.toBeNull();
  });

  it('refreshes a held market when asked, and stores the newer quote', async () => {
    await asyncApi(store).upsertMarkets([{ ...live, lastPrice: 1000 }], clock - 100);
    client.markets.set(live.ticker, { ...live, lastPrice: 7000 });
    const { context, refreshed } = await service().market(live.ticker, { refresh: true });
    expect(refreshed).toBe(true);
    expect(context.market.lastPrice).toBe(7000);
    expect((await asyncApi(store).getMarketContext(live.ticker))?.market.lastPrice).toBe(7000);
  });

  it('refreshes a record even if the clock has stepped back behind the time it was stored', async () => {
    await asyncApi(store).upsertMarkets([{ ...live, lastPrice: 1000 }], clock + 5000); // stored "in the future"
    client.markets.set(live.ticker, { ...live, lastPrice: 7000 });
    const { context } = await service().market(live.ticker, { refresh: true });
    expect(context.market.lastPrice).toBe(7000); // not skipped as older
    expect(context.syncedAt).toBe(clock + 5001);
  });

  it('keeps the held record if the refresh fails, and fails if there is none', async () => {
    client.market = async () => {
      throw new KalshiHttpError(503, '/markets/x', 'down');
    };
    await expect(service().market(live.ticker, { refresh: true })).rejects.toMatchObject({ status: 503 });
    await asyncApi(store).upsertMarkets([live], clock - 100);
    const { context, refreshed } = await service().market(live.ticker, { refresh: true });
    expect(refreshed).toBe(false);
    expect(context.market.ticker).toBe(live.ticker);
  });

  it('does not hide a cancellation behind the held record', async () => {
    await asyncApi(store).upsertMarkets([live], clock - 100);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(service().market(live.ticker, { refresh: true, signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses a combo market and an empty ticker', async () => {
    client.markets.set('KXMVE-1', market({ ticker: 'KXMVE-1', mve_collection_ticker: 'KXMVE-C' }));
    await expect(service().market('KXMVE-1')).rejects.toThrow(/combo/);
    await expect(service().market('')).rejects.toThrow(RangeError);
  });
});

describe('validation', () => {
  it('rejects bad requests', async () => {
    const svc = service();
    await expect(svc.load(req(T0 + 10, T0))).rejects.toThrow(RangeError);
    await expect(svc.load(req(T0, T0))).rejects.toThrow(RangeError);
    await expect(svc.load(req(T0 + 0.5, T0 + 100))).rejects.toThrow(RangeError);
    await expect(svc.load({ ticker: '', periodMinutes: 60, fromTs: 0, toTs: 10 })).rejects.toThrow(RangeError);
    await expect(svc.load({ ticker: 'X', periodMinutes: 7 as Period, fromTs: 0, toTs: 10 })).rejects.toThrow(/period/);
  });
});

describe('timeframes built from native bars', () => {
  it('a 15-minute load asks Kalshi for 1-minute bars only, over whole buckets, and returns 15-minute bars', async () => {
    const from = T0 + 17 * 60; // inside a bucket
    const to = T0 + 2 * HOUR + 5 * 60; // inside another
    const bars = await service().load(req(from, to, 15 as never));
    expect(client.calls.every((c) => c.periodMinutes === 1)).toBe(true);
    const firstBucket = barEnd(barOpen(from, 15), 15); // the first bucket that OPENS at or after `from`
    const lastEnd = barEnd(barOpen(to - 1, 15), 15);
    expect(client.calls[0]).toMatchObject({ startTs: firstBucket + 60, endTs: lastEnd + 59 });
    expect(bars.every((b) => b.periodMinutes === 15)).toBe(true);
    expect(bars[0]!.openTs).toBe(firstBucket);
    expect(bars.every((b) => b.openTs % 900 === 0 && b.endTs - b.openTs === 900)).toBe(true);
    expect(bars.at(-1)!.openTs).toBe(barOpen(to - 1, 15));
  });

  it('a derived bar is exactly what the stored 1-minute bars of its bucket add up to', async () => {
    const from = T0 + HOUR;
    const bars = await service().load(req(from, from + 30 * 60, 30 as never));
    const minutes = await asyncApi(store).getCandles(live.ticker, 1, from + 60, from + 30 * 60);
    expect(bars).toHaveLength(1);
    expect(bars[0]!.volume).toBe(minutes.reduce((n, c) => n + c.volume, 0));
    expect(bars[0]!.price.high).toBe(Math.max(...minutes.map((c) => c.price.high ?? -1)));
    expect(bars[0]!.price.open).toBe(minutes[0]!.price.open);
    expect(bars[0]!.price.close).toBe(minutes.at(-1)!.price.close);
  });

  it('asks Kalshi once: a second load of the same range, and a load of another derived timeframe over the same minutes, are served from the cache', async () => {
    const svc = service();
    await svc.load(req(T0, T0 + HOUR, 15 as never));
    const asked = client.calls.length;
    expect(asked).toBeGreaterThan(0);
    await svc.load(req(T0, T0 + HOUR, 15 as never));
    await svc.load(req(T0, T0 + HOUR, 30 as never));
    await svc.load(req(T0, T0 + HOUR, 5 as never));
    expect(client.calls).toHaveLength(asked);
  });

  it('a 4-hour load is built from 1-hour bars, in buckets that begin at Eastern midnight', async () => {
    const from = T0;
    const to = T0 + DAY;
    const bars = await service().load(req(from, to, 240 as never));
    expect(client.calls.every((c) => c.periodMinutes === 60)).toBe(true);
    for (const b of bars) {
      expect(barOpen(b.openTs, 240)).toBe(b.openTs);
      expect(b.endTs).toBe(barEnd(b.openTs, 240));
      expect(b.periodMinutes).toBe(240);
    }
    expect(bars[0]!.openTs).toBe(barEnd(barOpen(from, 240), 240)); // the first that opens at or after `from`
    expect(bars.at(-1)!.openTs).toBe(barOpen(to - 1, 240));
    // UTC midnight is 19:00 Eastern in winter, so the 4-hour grid is NOT on the UTC clock: buckets open at 05, 09, 13 ... UTC
    expect(bars.every((b) => (b.openTs - T0) % (4 * HOUR) === HOUR)).toBe(true);
  });

  it('a quiet market gives a bucket with no bars nothing: it is absent, not zero', async () => {
    client.trades = (end) => end === T0 + 3 * HOUR + 120 || end === T0 + 3 * HOUR + 180; // two minutes in one 15-minute bucket
    const bars = await service().load(req(T0, T0 + 2 * DAY, 15 as never));
    expect(bars).toHaveLength(1);
    expect(bars[0]!.openTs).toBe(barOpen(T0 + 3 * HOUR, 15));
  });

  it('the forming bar of a derived timeframe is built from the source bars of its bucket, the one forming included, in ONE request', async () => {
    const at = T0 + 3 * HOUR + 7 * 60 + 20;
    const open = barOpen(at, 15);
    const svc = service();
    await svc.market(live.ticker); // the page has loaded the market before it asks for live bars
    client.calls.length = 0;
    const bar = await svc.forming(live.ticker, 15 as never, undefined, at);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({ periodMinutes: 1, startTs: open + 1, endTs: barEnd(open, 15) });
    expect(bar).toMatchObject({ openTs: open, endTs: open + 900, periodMinutes: 15 });
    expect(bar!.volume).toBeGreaterThan(0);
  });

  it('a bar Kalshi sends from outside the bucket is not counted into it', async () => {
    const at = T0 + 3 * HOUR + 7 * 60 + 20;
    const open = barOpen(at, 15);
    const svc = service();
    await svc.market(live.ticker);
    const real = client.candles.bind(client);
    client.candles = async (...args) => {
      const inside = await real(...args);
      const stray = parseCandle(syntheticLiveCandle(open - 60), 1); // the minute before the bucket
      return [stray, ...inside];
    };
    const bar = await svc.forming(live.ticker, 15 as never, undefined, at);
    const alone = (await real('KXTEST', live.ticker, { startTs: open + 1, endTs: barEnd(open, 15), periodMinutes: 1 })).reduce((n, c) => n + c.volume, 0);
    expect(bar!.volume).toBe(alone);
  });

  it('nothing in the bucket yet means no forming bar (null), and a market that is not trading has none either', async () => {
    const svc = service();
    await svc.market(live.ticker);
    client.trades = () => false;
    expect(await svc.forming(live.ticker, 15 as never, undefined, T0 + 3 * HOUR)).toBeNull();
    store.upsertMarkets([{ ...live, status: 'finalized' }], clock + 10);
    client.trades = () => true;
    expect(await svc.forming(live.ticker, 15 as never, undefined, T0 + 3 * HOUR)).toBeNull();
  });
});

describe('storing a bar that has just finished', () => {
  const OPEN = T0 + 5 * HOUR + 10 * 60; // the 1-minute bar that just finished opened here
  /** The market is in the catalog by then (the page loaded it), and the loading is not counted. */
  const primed = async () => {
    const svc = service();
    await svc.market(live.ticker);
    client.calls.length = 0;
    client.other.length = 0;
    return svc;
  };

  it('fetches it with the one before, stores both, and marks only the earlier one as fetched', async () => {
    await (await primed()).settle(live.ticker, 1, OPEN);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({ periodMinutes: 1, startTs: OPEN - 59, endTs: OPEN + 60 });
    const stored = await asyncApi(store).getCandles(live.ticker, 1, 0, 2e9);
    expect(stored.map((c) => c.endTs)).toEqual([OPEN, OPEN + 60]);
    expect(await asyncApi(store).getCoverage(live.ticker, 1)).toEqual([{ lo: OPEN - 59, hi: OPEN }]);
  });

  it('a later load of that stretch fetches only what is not marked (the newest bar again, nothing before it)', async () => {
    const svc = await primed();
    await svc.settle(live.ticker, 1, OPEN);
    client.calls.length = 0;
    clock = OPEN + 120;
    await svc.load(req(OPEN - 60, OPEN + 60, 1));
    // the bar that ended at OPEN is covered; the one that ended at OPEN + 60 is stored but not marked, so it is asked for again
    expect(client.calls.every((c) => c.startTs > OPEN)).toBe(true);
  });

  it('works for hourly bars too, and leaves daily bars to a load', async () => {
    const hourOpen = T0 + 5 * HOUR;
    const svc = await primed();
    await svc.settle(live.ticker, 60, hourOpen);
    expect(client.calls[0]).toMatchObject({ periodMinutes: 60, startTs: hourOpen - HOUR + 1, endTs: hourOpen + HOUR });
    client.calls.length = 0;
    await svc.settle(live.ticker, 1440, T0);
    expect(client.calls).toEqual([]);
  });

  it('a market that has settled is not touched (settled bars come through a load, from the archive)', async () => {
    const svc = await primed();
    store.upsertMarkets([{ ...live, status: 'finalized', settlementTs: T0 }], clock + 10);
    await svc.settle(live.ticker, 1, OPEN);
    expect(client.calls).toEqual([]);
    expect(await asyncApi(store).getCandles(live.ticker, 1, 0, 2e9)).toEqual([]);
  });

  it('a response with an unreadable bar is stored, but the stretch is not claimed as fetched', async () => {
    const real = client.candles.bind(client);
    client.candles = async (...args) => Object.assign(await real(...args), { incomplete: true });
    await (await primed()).settle(live.ticker, 1, OPEN);
    expect(await asyncApi(store).getCoverage(live.ticker, 1)).toEqual([]);
    expect((await asyncApi(store).getCandles(live.ticker, 1, 0, 2e9)).length).toBeGreaterThan(0);
  });

  it('a failing request is reported and stores nothing', async () => {
    const svc = await primed();
    client.failOnCall = 1;
    await expect(svc.settle(live.ticker, 1, OPEN)).rejects.toThrow();
    expect(await asyncApi(store).getCandles(live.ticker, 1, 0, 2e9)).toEqual([]);
    expect(await asyncApi(store).getCoverage(live.ticker, 1)).toEqual([]);
  });

  it('a quiet stretch still counts as fetched: nothing came back, so nothing is missing', async () => {
    client.trades = () => false;
    await (await primed()).settle(live.ticker, 1, OPEN);
    expect(await asyncApi(store).getCoverage(live.ticker, 1)).toEqual([{ lo: OPEN - 59, hi: OPEN }]);
  });
});

describe("the client's environment", () => {
  it("refuses every entry point with a client of another environment than the store's, before asking Kalshi anything", async () => {
    client.environment = 'demo' as never;
    const s = service();
    const message = "the candle service's Kalshi client is for demo, but its store holds production data: each environment keeps its own data";
    await expect(s.load(req(T0, T0 + 3 * HOUR))).rejects.toThrow(message);
    await expect(s.load({ ticker: live.ticker, periodMinutes: 15, fromTs: T0, toTs: T0 + 3 * HOUR })).rejects.toThrow(message); // a built timeframe
    await expect(s.settle(live.ticker, 60, T0 + HOUR)).rejects.toThrow(message);
    await expect(s.market(live.ticker)).rejects.toThrow(message);
    await expect(s.market(live.ticker, { refresh: true })).rejects.toThrow(message);
    await expect(s.forming(live.ticker, 60)).rejects.toThrow(message);
    expect(client.calls).toEqual([]);
    expect(client.other).toEqual([]);
    expect(await store.getMarketContext(live.ticker)).toBeNull(); // nothing written
  });

  it('asks again after a failed check, and loads once the environments match', async () => {
    client.environment = 'demo' as never;
    const s = service();
    await expect(s.load(req(T0, T0 + 3 * HOUR))).rejects.toThrow('is for demo');
    client.environment = 'production';
    expect(await s.load(req(T0, T0 + 3 * HOUR))).toHaveLength(3);
  });
});
