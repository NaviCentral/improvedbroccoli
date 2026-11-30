import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CandleService } from '../candle-service';
import { CatalogSync } from '../catalog-sync';
import { MarketDataStore } from '../storage/store';
import { asyncApi } from '../storage/testing';
import { useTempDir } from '../test-support/temp-dir';
import { KalshiHttpError, KalshiPublicClient } from './client';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './synthetic';
import { SCHEDULE, SETTLED_DAYS } from './synthetic-events';

const DAY = 86400;
const NOW = Date.UTC(2026, 10, 6, 15, 30) / 1000; // 2026-11-06 15:30 UTC
const T0 = Math.floor(NOW / DAY) * DAY;

const kalshi = () => new SyntheticKalshi({ now: () => NOW });
const collect = async <T>(gen: AsyncGenerator<T[]>): Promise<T[]> => {
  const out: T[] = [];
  for await (const page of gen) out.push(...page);
  return out;
};

describe('the synthetic catalog', () => {
  it('serves every status in Kalshi words, newest first, in small pages', async () => {
    const k = kalshi();
    const pages: number[] = [];
    for await (const page of k.markets({ status: 'open' })) pages.push(page.length);
    expect(pages).toEqual([5, 3]);
    expect((await collect(k.markets({ status: 'open' }))).every((m) => m.status === 'active')).toBe(true);
    expect((await collect(k.markets({ status: 'paused' }))).map((m) => m.status)).toEqual(['inactive']);
    expect((await collect(k.markets({ status: 'closed' }))).map((m) => m.status)).toEqual(['closed']);
    expect((await collect(k.markets({ status: 'settled' }))).length).toBe(2); // five settled in all; the three archived ones are in the historical tier only
    expect((await collect(k.markets({ status: 'unopened' }))).map((m) => m.status)).toEqual(['initialized']);
    const all = await collect(k.markets());
    expect(all.map((m) => m.openTs!)).toEqual([...all.map((m) => m.openTs!)].sort((a, b) => b - a));
  });

  it('has no combo markets and distinct tickers', async () => {
    const all = await collect(kalshi().markets());
    expect(all.some((m) => m.isCombo)).toBe(false);
    expect(new Set(all.map((m) => m.ticker)).size).toBe(all.length);
  });

  it('gives every market an event and a series, the archived ones too (the live tier leaves them out, so they are looked up in the historical one)', async () => {
    const k = kalshi();
    for (const t of DEFAULT_TICKERS) {
      const market = ARCHIVED_TICKERS.includes(t) ? await k.historicalMarket(t) : await k.market(t);
      const event = await k.event(market.eventTicker);
      expect((await k.series(event.seriesTicker)).ticker).toBe(event.seriesTicker);
    }
  });

  it('says 404 for an unknown market, event or series, and for a live-only market in the archive', async () => {
    const k = kalshi();
    for (const call of [k.market('NOPE'), k.event('NOPE'), k.series('NOPE'), k.historicalMarket('KXSYNBUSY-TODAY-T55')]) {
      await expect(call).rejects.toMatchObject({ status: 404 });
    }
    expect((await k.historicalMarket('KXSYNOLD-CUP-REDS')).status).toBe('finalized');
    // The live single read leaves an archived market out too, as Kalshi's does (404 for a market settled well before the cutoff).
    for (const t of ARCHIVED_TICKERS) await expect(k.market(t)).rejects.toMatchObject({ status: 404 });
    await expect(k.historicalMarket('KXSYNMISC-RECENT-YES')).rejects.toBeInstanceOf(KalshiHttpError); // settled after the cutoff
  });

  it('reports the quote as of now', async () => {
    const m = await kalshi().market('KXSYNBUSY-TODAY-T55');
    expect(m.lastPrice).not.toBeNull();
    expect(m.yesBid!).toBeLessThan(m.yesAsk!);
    expect(m.lastPrice! % 100).toBe(0); // whole cents
  });
});

describe('the synthetic candles', () => {
  it('moves its open interest and spread: the count never falls and grows with trading, the spread steps, and the market agrees with the newest bar', async () => {
    const k = kalshi();
    const ticker = 'KXSYNBUSY-TODAY-T55';
    const bars = await k.candles('KXSYNBUSY', ticker, { startTs: T0 - 5 * DAY, endTs: NOW, periodMinutes: 60 });
    expect(bars.length).toBeGreaterThan(50);
    for (let i = 1; i < bars.length; i++) expect(bars[i]!.openInterest).toBeGreaterThanOrEqual(bars[i - 1]!.openInterest);
    expect(bars[bars.length - 1]!.openInterest).toBeGreaterThan(bars[0]!.openInterest);
    const spreads = new Set<number>();
    for (const c of bars) {
      const bid = c.yesBid.close;
      const ask = c.yesAsk.close;
      if (bid === null || ask === null) continue;
      expect(bid).toBeLessThan(ask);
      expect(bid).toBeGreaterThanOrEqual(100);
      expect(ask).toBeLessThanOrEqual(9900);
      expect(ask - bid).toBeGreaterThanOrEqual(100);
      expect(ask - bid).toBeLessThanOrEqual(400);
      spreads.add(ask - bid);
    }
    expect(spreads.size).toBeGreaterThan(2);
    const minute = await k.candles('KXSYNBUSY', ticker, { startTs: NOW - 600, endTs: NOW, periodMinutes: 1 });
    const market = (await collect(k.markets({ status: 'open' }))).find((m) => m.ticker === ticker)!;
    expect(market.openInterest).toBe(minute[minute.length - 1]!.openInterest);
    expect(k.openInterestNow(ticker, NOW)).toBe(market.openInterest);
    // The market's quote is the close of the newest minute bar's quotes, spread rule included, when that bar ends at the
    // clock's minute (a market that traded in the minute before; most of these clocks do).
    let agreed = 0;
    for (let i = 0; i < 30; i++) {
      const now = NOW + i * 60;
      const at = new SyntheticKalshi({ now: () => now });
      const bars = await at.candles('KXSYNBUSY', ticker, { startTs: now - 600, endTs: now, periodMinutes: 1 });
      const newest = bars[bars.length - 1]!;
      if (newest.endTs !== now) continue;
      const m = await at.market(ticker);
      expect(m.yesBid).toBe(newest.yesBid.close);
      expect(m.yesAsk).toBe(newest.yesAsk.close);
      expect(at.quoteAt(ticker, now)).toEqual({ bid: newest.yesBid.close, ask: newest.yesAsk.close });
      expect(at.walkStart(ticker, now)).toMatchObject({ last: newest.price.close, openInterest: newest.openInterest });
      agreed++;
    }
    expect(agreed).toBeGreaterThan(5);
  });

  it('ties open interest to the volume traded: its growth over a bar never exceeds the volume of the bar, and the market volume covers all of it', async () => {
    const k = kalshi();
    const ticker = 'KXSYNBUSY-TODAY-T55';
    for (const [periodMinutes, days] of [[1, 0.2], [60, 5], [1440, 20]] as const) {
      const bars = await k.candles('KXSYNBUSY', ticker, { startTs: NOW - days * DAY, endTs: NOW, periodMinutes });
      let checked = 0;
      for (let i = 1; i < bars.length; i++) {
        if (bars[i]!.openTs !== bars[i - 1]!.endTs) continue; // only bars that follow each other
        expect(bars[i]!.openInterest - bars[i - 1]!.openInterest).toBeLessThanOrEqual(bars[i]!.volume);
        checked++;
      }
      expect(checked).toBeGreaterThan(5);
    }
    // One hourly bar's volume is the sum of its minutes' (the growth equals the volume here, never more).
    const [hour] = await k.candles('KXSYNBUSY', ticker, { startTs: T0 - DAY + 1, endTs: T0 - DAY + 3600, periodMinutes: 60 });
    const minutes = await k.candles('KXSYNBUSY', ticker, { startTs: T0 - DAY + 1, endTs: T0 - DAY + 3600, periodMinutes: 1 });
    expect(hour!.volume).toBe(minutes.reduce((sum, c) => sum + c.volume, 0));
    // The market's volume since the open covers the open interest's growth since the open.
    const market = await k.market(ticker);
    const start = k.walkStart(ticker, NOW)!;
    expect(Math.round(market.volume! * 100)).toBeGreaterThanOrEqual(start.openInterest - 50_000);
    expect(market.volume!).toBeGreaterThan(0);
    expect(market.volume!).not.toBe(12345);
  });

  it('gives the same open interest at an instant whatever the period or the order of asking, and the same candles from equal instances', async () => {
    const ticker = 'KXSYNBUSY-TODAY-T55';
    const at = async (k: SyntheticKalshi, endTs: number, periodMinutes: 1 | 60) =>
      (await k.candles('KXSYNBUSY', ticker, { startTs: endTs - periodMinutes * 60 + 1, endTs, periodMinutes }))[0]?.openInterest;
    const k = kalshi();
    let same = 0;
    for (let h = 1; h <= 24; h++) {
      const endTs = T0 - h * 3600;
      const hourly = await at(k, endTs, 60);
      const minute = await at(k, endTs, 1); // a minute bar with trades ends at the same instant (not every minute has one)
      if (minute === undefined) continue;
      expect(minute).toBe(hourly);
      same++;
    }
    expect(same).toBeGreaterThan(5);
    // A late bar, then an early one, on one instance: the cached sums give the same as a fresh instance's.
    const q = (endTs: number) => ({ startTs: endTs - 3600, endTs, periodMinutes: 60 as const });
    const warm = kalshi();
    await warm.candles('KXSYNBUSY', ticker, q(NOW));
    const early = await warm.candles('KXSYNBUSY', ticker, q(T0 - 4 * DAY));
    expect(early.length).toBeGreaterThan(0);
    expect(early).toEqual(await kalshi().candles('KXSYNBUSY', ticker, q(T0 - 4 * DAY)));
    expect(warm.openInterestNow(ticker, T0 - 4 * DAY)).toBe(kalshi().openInterestNow(ticker, T0 - 4 * DAY));
    // Two instances with the same clock: the same candles.
    const wide = { startTs: T0 - 3 * DAY, endTs: NOW, periodMinutes: 60 as const };
    expect(await kalshi().candles('KXSYNBUSY', ticker, wide)).toEqual(await kalshi().candles('KXSYNBUSY', ticker, wide));
  });

  it('answers quoteAt and openInterestNow for known markets only, and quoteAt not before the market opens', async () => {
    const k = kalshi();
    expect(k.quoteAt('NOPE', NOW)).toBeUndefined();
    expect(k.openInterestNow('NOPE', NOW)).toBeUndefined();
    const later = (await k.market('KXSYNMISC-EDGE-LATER')).openTs!;
    expect(k.quoteAt('KXSYNMISC-EDGE-LATER', later - 1)).toBeUndefined();
    const q = k.quoteAt('KXSYNBUSY-TODAY-T55', NOW)!;
    expect(q.bid).toBeLessThan(q.ask);
    expect(q.bid).toBeGreaterThanOrEqual(100);
    expect(q.ask).toBeLessThanOrEqual(9900);
  });

  const win = (end: number, hours: number) => ({ startTs: end - hours * 3600, endTs: end, periodMinutes: 60 as const });

  it('gives the same bar whichever window asks for it', async () => {
    const k = kalshi();
    const a = await k.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', win(T0, 48));
    const b = await k.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', win(T0 - 12 * 3600, 10));
    const byEnd = new Map(a.map((c) => [c.endTs, c]));
    expect(b.length).toBeGreaterThan(0);
    for (const c of b) expect(byEnd.get(c.endTs)).toEqual(c);
    expect(await k.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', win(T0, 48))).toEqual(a); // and across calls
  });

  it('returns well-formed bars, on period boundaries, never in the future', async () => {
    const bars = await kalshi().candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', { startTs: T0 - DAY, endTs: NOW + 5 * DAY, periodMinutes: 60 });
    expect(bars.length).toBeGreaterThan(10);
    for (const c of bars) {
      expect(c.endTs % 3600).toBe(0);
      expect(c.endTs).toBeLessThanOrEqual(Math.floor(NOW / 3600) * 3600);
      expect(c.openTs).toBe(c.endTs - 3600);
      if (c.price.open !== null) {
        expect(c.price.high!).toBeGreaterThanOrEqual(Math.max(c.price.open, c.price.close!));
        expect(c.price.low!).toBeLessThanOrEqual(Math.min(c.price.open, c.price.close!));
        expect(c.volume).toBeGreaterThan(0);
      }
    }
  });

  it('refuses more than 5,000 bars, and bars outside the tier that holds the market', async () => {
    const k = kalshi();
    await expect(k.candles('S', 'KXSYNBUSY-TODAY-T55', { startTs: 0, endTs: 6000 * 60, periodMinutes: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(k.historicalCandles('KXSYNBUSY-TODAY-T55', win(T0, 5))).rejects.toMatchObject({ status: 404 }); // live only
    await expect(k.candles('S', 'KXSYNOLD-CUP-REDS', win(T0 - 60 * DAY, 5))).rejects.toMatchObject({ status: 404 }); // archived only
    await expect(k.candles('S', 'KXSYNMISC-RECENT-YES', win(T0 - 3 * DAY, 5))).resolves.toBeDefined(); // recent: live
    expect((await k.historicalCandles('KXSYNOLD-CUP-REDS', win(T0 - 61 * DAY, 24))).length).toBeGreaterThan(0);
  });

  it('has a sparse market with long quiet stretches, and bars that carry only a previous price', async () => {
    const bars = await kalshi().candles('KXSYNQUIET', 'KXSYNQUIET-WEEK-T10', { startTs: T0 - 2 * DAY, endTs: T0, periodMinutes: 1 });
    const traded = bars.filter((c) => c.price.open !== null);
    expect(traded.length).toBeGreaterThan(0);
    expect(traded.length).toBeLessThan(120); // about one minute in a hundred
    expect(bars.some((c) => c.price.open === null && c.price.previous !== null && c.volume === 0)).toBe(true);
    const gaps = traded.slice(1).map((c, i) => c.endTs - traded[i]!.endTs);
    expect(Math.max(...gaps)).toBeGreaterThan(30 * 60);
  });

  it('stamps daily bars at Eastern midnight, 23 hours apart across the March clock change', async () => {
    const start = Date.UTC(2026, 2, 3) / 1000;
    const bars = await kalshi().historicalCandles('KXSYNMISC-MARCH-A', { startTs: start, endTs: start + 18 * DAY, periodMinutes: 1440 });
    const hours = bars.map((c) => new Date(c.endTs * 1000).getUTCHours());
    expect(new Set(hours)).toEqual(new Set([5, 4])); // EST midnight is 05:00 UTC, EDT midnight 04:00
    const gaps = bars.slice(1).map((c, i) => (c.endTs - bars[i]!.endTs) / 3600);
    expect(gaps.filter((g) => g === 23)).toHaveLength(1);
    expect(gaps.every((g) => g === 24 || g === 23)).toBe(true);
    // Kalshi stamps the END; the open is derived as 24 hours earlier.
    for (const c of bars) expect(c.openTs).toBe(c.endTs - DAY);
  });

  it('stamps the daily bar of 2026-03-09 with the old Eastern offset, as Kalshi did, unless told not to', async () => {
    const q = { startTs: Date.UTC(2026, 2, 5) / 1000, endTs: Date.UTC(2026, 2, 14) / 1000, periodMinutes: 1440 as const };
    const stale = await kalshi().historicalCandles('KXSYNMISC-MARCH-A', q);
    const ends = stale.map((c) => c.endTs);
    expect(ends).toContain(Date.UTC(2026, 2, 9, 5) / 1000); // 05:00Z, a day after the change
    expect(ends).not.toContain(Date.UTC(2026, 2, 9, 4) / 1000);
    expect(ends).toContain(Date.UTC(2026, 2, 10, 4) / 1000); // the next day is on the new offset
    const clean = await new SyntheticKalshi({ now: () => NOW, staleMarchStamp: false }).historicalCandles('KXSYNMISC-MARCH-A', q);
    expect(clean.map((c) => c.endTs)).toContain(Date.UTC(2026, 2, 9, 4) / 1000);
  });

  it('never serves a daily bar that ends after now, before or after 05:00 UTC, for either set', async () => {
    for (const now of [Date.UTC(2026, 10, 6, 3, 0) / 1000, Date.UTC(2026, 10, 6, 15, 30) / 1000]) {
      const q = { startTs: now - 20 * DAY, endTs: now + 3 * DAY, periodMinutes: 1440 as const };
      const k = new SyntheticKalshi({ now: () => now, events: true, startTs: now });
      const bars = [...(await k.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', q)), ...(await k.candles('KXSYNHIGH', 'KXSYNHIGH-FULL-T70', q))];
      expect(bars.length).toBeGreaterThan(0);
      for (const c of bars) expect(c.endTs).toBeLessThanOrEqual(now);
      // The hourly bars follow the same rule, so the forming bar is never served at any period.
      const hourly = await k.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', { ...q, periodMinutes: 60 });
      for (const c of hourly) expect(c.endTs).toBeLessThanOrEqual(now);
    }
  });

  it('has a market whose last trades are far from its settlement', async () => {
    const m = await kalshi().market('KXSYNMISC-LAG-A');
    expect(m.settlementTs! - m.closeTs!).toBe(10 * DAY);
    const late = await kalshi().candles('S', 'KXSYNMISC-LAG-A', { startTs: m.closeTs! + 1, endTs: m.settlementTs!, periodMinutes: 60 });
    expect(late).toEqual([]); // nothing trades between the close and the settlement
  });

  it('pulls the price of a settled market toward its result', async () => {
    const k = kalshi();
    const last = async (ticker: string) => {
      const bars = await k.historicalCandles(ticker, { startTs: T0 - 62 * DAY, endTs: T0 - 61 * DAY, periodMinutes: 60 });
      return bars.filter((c) => c.price.close !== null).at(-1)!.price.close!;
    };
    expect(await last('KXSYNOLD-CUP-REDS')).toBeGreaterThan(8000); // settled yes
    expect(await last('KXSYNOLD-CUP-BLUES')).toBeLessThan(2000); // settled no
  });

  it('can be slowed down to exercise loading states', async () => {
    const slow = new SyntheticKalshi({ now: () => NOW, latencyMs: 30 });
    const t = Date.now();
    await slow.market('KXSYNBUSY-TODAY-T55');
    expect(Date.now() - t).toBeGreaterThanOrEqual(25);
  });
});

describe('the synthetic source through the real catalog sync and candle service', () => {
  const tmp = useTempDir('improvedbroccoli-synth-');
  let store: MarketDataStore;
  beforeEach(async () => {
    store = await MarketDataStore.open(tmp.dir, 'production');
  });
  afterEach(() => {
    store.close();
  });

  it('syncs the open, paused and closed markets, leaving out settled and unopened ones', async () => {
    const warnings: string[] = [];
    const result = await new CatalogSync({ client: kalshi(), store: asyncApi(store), now: () => NOW, onWarning: (w) => warnings.push(w) }).run();
    expect(warnings).toEqual([]);
    expect(result).toMatchObject({ kind: 'full', markets: 10, stale: 0, resolved: 0 });
    expect(store.getMarketContext('KXSYNOLD-CUP-REDS')).toBeNull();
    expect(store.getMarketContext('KXSYNMISC-EDGE-LATER')).toBeNull();
    expect(store.getMarketContext('KXSYNBUSY-TODAY-T55')?.series?.title).toBe('Synthetic busy index');
    expect(store.searchMarkets('quiet reach', 10).map((h) => h.ticker).sort()).toEqual([
      'KXSYNQUIET-WEEK-T10',
      'KXSYNQUIET-WEEK-T20',
      'KXSYNQUIET-WEEK-T30',
    ]);
  });

  it('syncs the second set beside the default one, without a warning', async () => {
    const warnings: string[] = [];
    const k = new SyntheticKalshi({ now: () => NOW, events: true, startTs: NOW });
    const result = await new CatalogSync({ client: k, store: asyncApi(store), now: () => NOW, onWarning: (w) => warnings.push(w) }).run();
    expect(warnings).toEqual([]);
    // The default set's 10, and the second set's markets (the created one isn't there yet) less the ones not open yet and the settled
    // ones (the past results' events); the determined one counts as closed. 37 before the later events were added:
    // the three new series each add their one open event (3 + 4 + 3 markets), and their unopened ones aren't synced.
    expect(result).toMatchObject({ kind: 'full', markets: 47 });
    expect(store.getMarketContext('KXSYNGAUGE-PREV-T300')).not.toBeNull();
    expect(store.getMarketContext('KXSYNHIGH-PAST-T70')).toBeNull();
    expect(store.getMarketContext('KXSYNCOIN-DAY-B97500')?.series?.title).toBe('Synthetic coin price');
    const svc = new CandleService({ client: k, store: asyncApi(store), now: () => NOW });
    expect((await svc.load({ ticker: 'KXSYNHIGH-FULL-B72.5', periodMinutes: 60, fromTs: NOW - DAY, toTs: NOW })).length).toBeGreaterThan(20);
  });

  it('loads candles for a live market, an archived market and a daily market, and caches them', async () => {
    const svc = new CandleService({ client: kalshi(), store: asyncApi(store), now: () => NOW });
    const live = await svc.load({ ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: T0 - 5 * DAY, toTs: T0 + DAY });
    expect(live.length).toBeGreaterThan(50);
    const archived = await svc.load({ ticker: 'KXSYNOLD-CUP-REDS', periodMinutes: 60, fromTs: T0 - 70 * DAY, toTs: T0 - 59 * DAY });
    expect(archived.length).toBeGreaterThan(20);
    const daily = await svc.load({
      ticker: 'KXSYNMISC-MARCH-A',
      periodMinutes: 1440,
      fromTs: Date.UTC(2026, 2, 1) / 1000,
      toTs: Date.UTC(2026, 2, 22) / 1000,
    });
    expect(daily.length).toBeGreaterThanOrEqual(19);
    const again = await svc.load({ ticker: 'KXSYNOLD-CUP-REDS', periodMinutes: 60, fromTs: T0 - 70 * DAY, toTs: T0 - 59 * DAY });
    expect(again).toEqual(archived);
  });

  it('finds an exact settled ticker the catalog does not hold, through the archive', async () => {
    const k = kalshi();
    // The live read says 404 for it, so the only way the service can have it is the historical read after that 404.
    await expect(k.market('KXSYNOLD-CUP-BLUES')).rejects.toMatchObject({ status: 404 });
    const historical = vi.spyOn(k, 'historicalMarket');
    const svc = new CandleService({ client: k, store: asyncApi(store), now: () => NOW });
    const { context, refreshed } = await svc.market('KXSYNOLD-CUP-BLUES');
    expect(refreshed).toBe(true);
    expect(historical).toHaveBeenCalledWith('KXSYNOLD-CUP-BLUES', expect.anything());
    expect(context.market.result).toBe('no');
    expect(store.getMarketContext('KXSYNOLD-CUP-BLUES')).not.toBeNull();
  });
});

// ---- The second set and the REST delay ---------------------------------------

const DEFAULT_TICKERS = [
  'KXSYNBUSY-TODAY-T45', 'KXSYNBUSY-TODAY-T50', 'KXSYNBUSY-TODAY-T55', 'KXSYNBUSY-TODAY-T60', 'KXSYNBUSY-TODAY-T65',
  'KXSYNQUIET-WEEK-T10', 'KXSYNQUIET-WEEK-T20', 'KXSYNQUIET-WEEK-T30', 'KXSYNOLD-CUP-REDS', 'KXSYNOLD-CUP-BLUES',
  'KXSYNMISC-RECENT-YES', 'KXSYNMISC-MARCH-A', 'KXSYNMISC-LAG-A', 'KXSYNMISC-SHUT-A', 'KXSYNMISC-EDGE-PAUSED', 'KXSYNMISC-EDGE-LATER',
];
/** What the live list holds: the markets that settled before the historical cutoff (the cup final, the March contest) are archived, so only `/historical/markets` lists them. */
const ARCHIVED_TICKERS = ['KXSYNOLD-CUP-REDS', 'KXSYNOLD-CUP-BLUES', 'KXSYNMISC-MARCH-A'];
const LIVE_TICKERS = DEFAULT_TICKERS.filter((t) => !ARCHIVED_TICKERS.includes(t));
const withEvents = (now: () => number = () => NOW) => new SyntheticKalshi({ now, events: true, startTs: NOW });
const KEY_ID = '11111111-2222-3333-4444-555555555558';
const pair = generateKeyPairSync('ed25519');
const auth = { signer: loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: KEY_ID };
/** The real client over the fake's HTTP face. */
// No waiting on the default limiter (a burst of 10, then 10 a second), which would slow the tests that read many times; the REST delay is the fake's own.
const clientOf = (k: SyntheticKalshi) =>
  new KalshiPublicClient({ environment: 'production', fetch: k.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, limiter: { acquire: async () => undefined } });
type Json = Record<string, unknown>;

describe('the default set, with the second set beside it', () => {
  it('keeps the two tiers apart: a market settled before the cutoff is listed by the historical tier only', async () => {
    const k = kalshi();
    const live = (await collect(k.markets({ status: 'settled' }))).map((m) => m.ticker);
    expect(live.sort()).toEqual(['KXSYNMISC-LAG-A', 'KXSYNMISC-RECENT-YES']);
    expect(await collect(k.markets({ seriesTicker: 'KXSYNOLD' }))).toEqual([]);
    const hist = (await clientOf(k).get('/historical/markets', { series_ticker: 'KXSYNMISC' })) as { markets: { ticker: string }[] };
    expect(hist.markets.map((m) => m.ticker)).toEqual(['KXSYNMISC-MARCH-A']);
  });

  it('refuses the historical list with a combo filter beside a series, event or tickers, as Kalshi does (checked 2026-11-12)', async () => {
    const client = clientOf(kalshi());
    for (const filter of [{ series_ticker: 'KXSYNMISC' }, { event_ticker: 'KXSYNMISC-MARCH' }, { tickers: 'KXSYNMISC-MARCH-A' }]) {
      await expect(client.get('/historical/markets', { ...filter, mve_filter: 'exclude' })).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('mutually exclusive'),
      });
      await expect(client.get('/historical/markets', filter)).resolves.toHaveProperty('markets'); // the filter alone is fine
    }
    await expect(client.get('/historical/markets', { mve_filter: 'exclude' })).resolves.toHaveProperty('markets'); // so is the combo filter alone
  });

  describe('the historical list, by content', () => {
    type Row = { ticker: string; event_ticker: string; open_time: string };
    type Reply = { markets: Row[]; cursor: string };
    const ask = async (params: Record<string, string>, k = kalshi()) => (await clientOf(k).get('/historical/markets', params)) as Reply;
    // Newest first by open time, then by ticker: the two cup markets open together.
    const NEWEST_FIRST = ['KXSYNOLD-CUP-BLUES', 'KXSYNOLD-CUP-REDS', 'KXSYNMISC-MARCH-A'];

    it('lists the archived markets newest first, and only those', async () => {
      const { markets, cursor } = await ask({});
      expect(markets.map((m) => m.ticker)).toEqual(NEWEST_FIRST);
      expect(cursor).toBe('');
      const opened = markets.map((m) => Date.parse(m.open_time));
      expect(opened).toEqual([...opened].sort((a, b) => b - a));
    });

    it('selects the archived markets of an event with event_ticker, and nothing for an event with none', async () => {
      expect((await ask({ event_ticker: 'KXSYNOLD-CUP' })).markets.map((m) => m.ticker)).toEqual(['KXSYNOLD-CUP-BLUES', 'KXSYNOLD-CUP-REDS']);
      expect((await ask({ event_ticker: 'KXSYNMISC-MARCH' })).markets.map((m) => m.ticker)).toEqual(['KXSYNMISC-MARCH-A']);
      expect((await ask({ event_ticker: 'KXSYNBUSY-TODAY' })).markets).toEqual([]); // a live event: its markets are not archived
      expect((await ask({ event_ticker: 'KXSYNNOPE-X' })).markets).toEqual([]);
    });

    it('selects exactly the tickers asked for, ignoring live ones and unknown ones', async () => {
      expect((await ask({ tickers: 'KXSYNOLD-CUP-REDS' })).markets.map((m) => m.ticker)).toEqual(['KXSYNOLD-CUP-REDS']);
      expect((await ask({ tickers: 'KXSYNMISC-MARCH-A,KXSYNOLD-CUP-BLUES' })).markets.map((m) => m.ticker)).toEqual(['KXSYNOLD-CUP-BLUES', 'KXSYNMISC-MARCH-A']); // the list's order, not the request's
      expect((await ask({ tickers: 'KXSYNBUSY-TODAY-T55,NOPE,KXSYNOLD-CUP-REDS' })).markets.map((m) => m.ticker)).toEqual(['KXSYNOLD-CUP-REDS']);
    });

    it('pages with limit and cursor without gaps or repeats, and refuses a bad limit or cursor', async () => {
      const seen: string[] = [];
      let cursor = '';
      const sizes: number[] = [];
      do {
        const reply = await ask(cursor === '' ? { limit: '2' } : { limit: '2', cursor });
        sizes.push(reply.markets.length);
        seen.push(...reply.markets.map((m) => m.ticker));
        cursor = reply.cursor;
      } while (cursor !== '');
      expect(sizes).toEqual([2, 1]);
      expect(seen).toEqual(NEWEST_FIRST);
      // One at a time gives the same list.
      const single: string[] = [];
      let next = '';
      for (let i = 0; i < 5; i++) {
        const reply = await ask(next === '' ? { limit: '1' } : { limit: '1', cursor: next });
        single.push(...reply.markets.map((m) => m.ticker));
        next = reply.cursor;
        if (next === '') break;
      }
      expect(single).toEqual(NEWEST_FIRST);
      await expect(clientOf(kalshi()).get('/historical/markets', { limit: '0' })).rejects.toMatchObject({ status: 400 });
      await expect(clientOf(kalshi()).get('/historical/markets', { cursor: '-1' })).rejects.toMatchObject({ status: 400 });
    });

    it('answers the same with the second set on, which adds no archived markets', async () => {
      expect((await ask({}, withEvents())).markets.map((m) => m.ticker)).toEqual(NEWEST_FIRST);
    });
  });

  it('keeps them apart on the single read too: an archived market is 404 live and found in the historical tier', async () => {
    for (const k of [kalshi(), withEvents()]) {
      const client = clientOf(k);
      for (const t of ARCHIVED_TICKERS) {
        await expect(client.get(`/markets/${t}`, {})).rejects.toMatchObject({ status: 404 });
        expect(((await client.get(`/historical/markets/${t}`, {})) as { market: Json }).market.ticker).toBe(t);
      }
      for (const t of LIVE_TICKERS) {
        expect(((await client.get(`/markets/${t}`, {})) as { market: Json }).market.ticker).toBe(t);
        await expect(client.get(`/historical/markets/${t}`, {})).rejects.toMatchObject({ status: 404 });
      }
    }
  });

  it('gives the same markets from an event read and a market list, the archived ones in neither', async () => {
    for (const k of [kalshi(), withEvents()]) {
      const client = clientOf(k);
      for (const event of ['KXSYNOLD-CUP', 'KXSYNMISC-MARCH', 'KXSYNMISC-LAG', 'KXSYNBUSY-TODAY']) {
        const read = (await client.get(`/events/${event}`, { with_nested_markets: 'true' })) as { event: { markets?: Json[] }; markets: Json[] };
        const listed = (await client.get('/markets', { event_ticker: event })) as { markets: Json[] };
        const tickers = (rows: Json[]) => rows.map((m) => m.ticker as string).sort();
        expect(tickers(read.markets)).toEqual(tickers(listed.markets));
        expect(tickers(read.event.markets ?? [])).toEqual(tickers(listed.markets));
        expect(tickers(read.markets).filter((t) => ARCHIVED_TICKERS.includes(t))).toEqual([]);
      }
      expect(((await client.get('/events/KXSYNOLD-CUP', { with_nested_markets: 'true' })) as { markets: Json[] }).markets).toEqual([]);
      expect(((await client.get('/events/KXSYNMISC-LAG', { with_nested_markets: 'true' })) as { markets: Json[] }).markets).toHaveLength(1);
    }
  });

  it('answers exactly as before, market by market, when the second set is on, and lists only the live markets', async () => {
    const off = kalshi();
    const on = withEvents();
    expect((await collect(off.markets())).map((m) => m.ticker).sort()).toEqual([...LIVE_TICKERS].sort()); // the live tier leaves the archived out
    for (const t of DEFAULT_TICKERS) {
      const archived = ARCHIVED_TICKERS.includes(t);
      const m = await (archived ? off.historicalMarket(t) : off.market(t));
      expect(await (archived ? on.historicalMarket(t) : on.market(t))).toEqual(m);
      expect(await on.event(m.eventTicker)).toEqual(await off.event(m.eventTicker));
    }
    const offSeries = await off.seriesList();
    expect((await on.seriesList()).slice(0, offSeries.length)).toEqual(offSeries);
    const q = { startTs: T0 - 2 * DAY, endTs: T0, periodMinutes: 60 as const };
    expect(await on.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', q)).toEqual(await off.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', q));
  });

  it('knows nothing of the second set with it off: its markets and endpoints are unknown', async () => {
    const off = kalshi();
    off.addKey(KEY_ID, pair.publicKey);
    await expect(off.market('KXSYNHIGH-FULL-T70')).rejects.toMatchObject({ status: 404 });
    await expect(off.event('KXSYNHIGH-FULL')).rejects.toMatchObject({ status: 404 });
    const client = clientOf(off);
    for (const p of ['/portfolio/balance', '/series/fee_changes', '/events/fee_changes', '/incentive_programs']) {
      await expect(client.get(p, {}, undefined, auth)).rejects.toMatchObject({ status: 404 });
    }
    // The account's positions are an account-record list: an empty last page without the second set's account.
    await expect(client.positionsPage(auth, { subaccount: 0 })).resolves.toEqual({ items: [], cursor: '' });
    // The HTTP face serves the default set as the methods do.
    expect((await collect(client.markets())).map((m) => m.ticker).sort()).toEqual([...LIVE_TICKERS].sort());
  });
});

describe('the second set through the client interfaces', () => {
  it('lists its series, events and markets, with the new fields', async () => {
    const k = withEvents();
    expect((await k.seriesList()).find((s) => s.ticker === 'KXSYNHIGH')).toMatchObject({ feeType: 'quadratic_with_maker_fees' });
    expect(await k.event('KXSYNCOIN-DAY')).toMatchObject({ mutuallyExclusive: true, collateralReturnType: 'MECNET', feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5' });
    const coin = await k.market('KXSYNCOIN-DAY-B92500');
    expect(coin).toMatchObject({ strikeType: 'between', floorStrike: '90000', capStrike: '94999.99', settlementBoundsType: 'default', expirationValue: null, functionalStrike: null });
    expect(JSON.parse(coin.customStrike!)).toEqual({ round_digits: '2' });
    expect((await k.market('KXSYNGAUGE-WEEK-T500')).feeWaiverExpirationTs).toBeGreaterThan(NOW);
    const open = (await collect(k.markets({ status: 'open' }))).map((m) => m.ticker);
    expect(open).toContain('KXSYNHIGH-FULL-T70');
    expect(open).not.toContain('KXSYNQUICK-NEXT-T50');
    // Newest first. Besides the two that were here, the later events are unopened: KXSYNHIGH-DAY4 and DAY5 (12 markets),
    // KXSYN15M-W1 to W8 (24), KXSYNHOUR-H1 to H5 (20) and KXSYNMONTH-M1 to M3 (9), 67 in all.
    const unopened = await collect(k.markets({ status: 'unopened' }));
    expect(unopened).toHaveLength(67);
    expect(unopened.every((m) => m.status === 'initialized')).toBe(true);
    expect(unopened.map((m) => m.ticker)).toEqual(expect.arrayContaining(['KXSYNMISC-EDGE-LATER', 'KXSYNQUICK-NEXT-T50']));
    expect(unopened.map((m) => m.openTs)).toEqual([...unopened.map((m) => m.openTs)].sort((a, b) => b! - a!));
    // A series filter narrows every market, the default set's included.
    const high = (await collect(k.markets({ seriesTicker: 'KXSYNHIGH' }))).map((m) => m.ticker);
    expect(high).toHaveLength(19 + 12 + 6 * SETTLED_DAYS); // 12 for DAY4 and DAY5, and the 6-market ladder of each settled day
    expect(high.every((t) => t.startsWith('KXSYNHIGH'))).toBe(true);
    expect((await collect(k.markets({ seriesTicker: 'KXSYNBUSY' }))).map((m) => m.ticker).sort()).toEqual(DEFAULT_TICKERS.slice(0, 5));
    expect(await collect(k.markets({ seriesTicker: 'KXSYNNOPE' }))).toEqual([]);
    expect((await collect(k.events({ seriesTicker: 'KXSYNQUICK' }))).map((e) => e.eventTicker)).toEqual(['KXSYNQUICK-NOW', 'KXSYNQUICK-NEXT']);
  });

  it('answers the events filters the second set adds: unopened, closed with a determined market, and settled', async () => {
    const k = withEvents();
    const tickers = async (q: Parameters<SyntheticKalshi['events']>[0]) => (await collect(k.events(q))).map((e) => e.eventTicker);
    // The quick series' next event is found as unopened; its current one is open until it closes.
    expect(await tickers({ seriesTicker: 'KXSYNQUICK', status: 'unopened' })).toEqual(['KXSYNQUICK-NEXT']);
    expect(await tickers({ seriesTicker: 'KXSYNQUICK', status: 'open' })).toEqual(['KXSYNQUICK-NOW']);
    expect(await tickers({ status: 'settled' })).toContain('KXSYNHIGH-PAST');
    expect(await tickers({ status: 'settled', seriesTicker: 'KXSYNHIGH' })).toEqual(['KXSYNHIGH-PAST', ...Array.from({ length: SETTLED_DAYS }, (_, i) => `KXSYNHIGH-PAST${i + 1}`)]);
    expect(await tickers({ status: 'closed', seriesTicker: 'KXSYNGAUGE' })).toEqual(['KXSYNGAUGE-PREV']); // determined, not settled
    // The default set's events answer as they did: none of them is "unopened" there. The second set's are exactly these 19 (QUICK-NEXT,
    // DAY4 and DAY5, the 15-minute windows W1 to W8, the hours H1 to H5 and the months M1 to M3), in the order of their dates;
    // W6 and H1 close at the same minute, so they stay in the set's order.
    expect(await tickers({ status: 'unopened' })).toEqual([
      'KXSYNQUICK-NEXT',
      ...[1, 2, 3, 4, 5, 6].map((k) => `KXSYN15M-W${k}`),
      'KXSYNHOUR-H1',
      'KXSYN15M-W7',
      'KXSYN15M-W8',
      ...[2, 3, 4, 5].map((k) => `KXSYNHOUR-H${k}`),
      'KXSYNHIGH-DAY4',
      'KXSYNHIGH-DAY5',
      ...[1, 2, 3].map((k) => `KXSYNMONTH-M${k}`),
    ]);
    // The same words for markets.
    expect((await collect(k.markets({ status: 'closed', seriesTicker: 'KXSYNGAUGE' }))).map((m) => m.ticker)).toEqual(['KXSYNGAUGE-PREV-T300']);
    expect((await collect(k.markets({ status: 'settled', seriesTicker: 'KXSYNHIGH' }))).map((m) => m.status)).toEqual(Array(6 * (SETTLED_DAYS + 1)).fill('finalized'));
  });

  it('lists the open events and then the unopened ones across series in ascending strike_date, the undated events of the default set first', async () => {
    const client = clientOf(withEvents());
    const list = async (status: string) => {
      const r = (await client.get('/events', { status, limit: '200' })) as { events: { event_ticker: string; series_ticker: string; strike_date?: string | null }[]; cursor: string };
      expect(r.cursor).toBe(''); // one page holds them all
      return r.events;
    };
    const open = await list('open');
    const names = open.map((e) => e.event_ticker);
    // Without the sort, the list would follow the set's own order, which has KXSYN15M-W0 long after KXSYNHIGH-FULL.
    expect(names.indexOf('KXSYN15M-W0')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('KXSYN15M-W0')).toBeLessThan(names.indexOf('KXSYNHIGH-FULL'));
    expect(names.indexOf('KXSYNQUICK-NOW')).toBeLessThan(names.indexOf('KXSYN15M-W0')); // closes at +3 minutes, W0 at +10
    expect(names.indexOf('KXSYNHOUR-H0')).toBeLessThan(names.indexOf('KXSYNHIGH-FULL'));
    expect(names.indexOf('KXSYNHIGH-FULL')).toBeLessThan(names.indexOf('KXSYNMONTH-M0'));
    const dates = open.map((e) => (e.strike_date ? Date.parse(e.strike_date) : -Infinity));
    expect(dates.some((d) => d === -Infinity)).toBe(true); // the default set's events have no date, and come first
    expect(dates).toEqual([...dates].sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))); // not a - b: -Infinity minus -Infinity is NaN
    expect(dates.filter((d) => d !== -Infinity).length).toBeGreaterThan(10);
    const unopened = await list('unopened');
    const ahead = unopened.map((e) => Date.parse(e.strike_date!));
    expect(unopened).toHaveLength(19);
    expect(ahead).toEqual([...ahead].sort((a, b) => a - b));
    // The series interleave: the 15-minute windows W6 to W8 are among the hours, and the days come after all of them.
    const order = unopened.map((e) => e.series_ticker);
    expect(order.indexOf('KXSYNHOUR')).toBeLessThan(order.lastIndexOf('KXSYN15M'));
    expect(order.indexOf('KXSYNHIGH')).toBeGreaterThan(order.lastIndexOf('KXSYNHOUR'));
  });

  it('follows its clock: a market opens and another closes, one is created, a close moves and a fee changes', async () => {
    let now = NOW;
    const k = withEvents(() => now);
    const fill = async () => (await collect(k.markets({ eventTicker: 'KXSYNHIGH-FILL' }))).map((m) => m.ticker).sort();
    expect(await fill()).toEqual(['KXSYNHIGH-FILL-T72', 'KXSYNHIGH-FILL-T73']);
    expect((await k.market('KXSYNQUICK-NEXT-T50')).status).toBe('initialized');
    now = NOW + SCHEDULE.opens;
    expect((await k.market('KXSYNQUICK-NEXT-T50')).status).toBe('active');
    now = NOW + SCHEDULE.closes;
    expect((await k.market('KXSYNQUICK-NOW-T50')).status).toBe('closed');
    now = NOW + SCHEDULE.created;
    expect(await fill()).toEqual(['KXSYNHIGH-FILL-B72.5', 'KXSYNHIGH-FILL-T72', 'KXSYNHIGH-FILL-T73']);
    // An incremental sync's question (metadata changed since) finds what changed, and nothing else.
    expect((await collect(k.markets({ minUpdatedTs: NOW + 1 }))).map((m) => m.ticker)).toEqual(['KXSYNHIGH-FILL-B72.5']);
    const close = (await k.market('KXSYNESCAL-SYNAVSYNB-P1')).closeTs!;
    now = NOW + SCHEDULE.closeMoved;
    expect((await k.market('KXSYNESCAL-SYNAVSYNB-P1')).closeTs).toBe(close + 7200);
    expect((await collect(k.markets({ minUpdatedTs: NOW + SCHEDULE.created + 1 }))).map((m) => m.ticker)).toEqual(['KXSYNESCAL-SYNAVSYNB-P1']);
    expect((await k.event('KXSYNCOIN-DAY')).feeMultiplierOverride).toBe('0.5');
    now = NOW + SCHEDULE.feeUpdate;
    expect(await k.event('KXSYNCOIN-DAY')).toMatchObject({ feeTypeOverride: 'quadratic', feeMultiplierOverride: '0' });
  });
});

describe('the HTTP face, through the real client', () => {
  it('answers an event with its markets: top level, nested on request, or left out', async () => {
    const client = clientOf(withEvents());
    const plain = (await client.get('/events/KXSYNHIGH-FULL')) as { event: Json; markets: Json[] };
    expect(plain.markets.map((m) => m.ticker)).toHaveLength(6);
    expect(plain.event).not.toHaveProperty('markets');
    const nested = (await client.get('/events/KXSYNHIGH-FULL', { with_nested_markets: 'true' })) as { event: Json; markets: Json[] };
    expect(nested.event.markets).toEqual(nested.markets);
    expect(nested.markets).toEqual(plain.markets);
    expect(((await client.get('/events/KXSYNHIGH-FULL', { exclude_markets: 'true' })) as { markets: Json[] }).markets).toEqual([]);
    await expect(client.get('/events/KXSYNHIGH-FULL', { with_nested_markets: 'true', exclude_markets: 'true' })).rejects.toMatchObject({ status: 400 });
    await expect(client.get('/events/KXSYNNOPE')).rejects.toBeInstanceOf(KalshiHttpError);
    // The client's own reads parse the same answers.
    expect((await client.event('KXSYNCOIN-DAY')).feeTypeOverride).toBe('quadratic');
    expect((await collect(client.markets({ eventTicker: 'KXSYNHIGH-GAP' }))).map((m) => m.ticker)).toHaveLength(5);
  });

  it('answers GET /events filters it accepts, and refuses what it does not take instead of ignoring it', async () => {
    const k = withEvents();
    const client = clientOf(k);
    const events = async (params: Record<string, string>) => ((await client.get('/events', params)) as { events: Json[] }).events.map((e) => e.event_ticker);
    expect(await events({ tickers: 'KXSYNHIGH-FULL,KXSYNCOIN-DAY' })).toEqual(['KXSYNHIGH-FULL', 'KXSYNCOIN-DAY']);
    // Metadata changed since: only the coin event's fee override has changed after the start (once its time has come).
    expect(await events({ min_updated_ts: String(NOW + 1) })).toEqual([]);
    const later = clientOf(withEvents(() => NOW + SCHEDULE.feeUpdate));
    expect(((await later.get('/events', { min_updated_ts: String(NOW + 1) })) as { events: Json[] }).events.map((e) => e.event_ticker)).toEqual(['KXSYNCOIN-DAY']);
    // At least one market closing after the time: the current quick event closes exactly at +180, the next one later.
    expect(await events({ series_ticker: 'KXSYNQUICK', min_close_ts: String(NOW + SCHEDULE.closes) })).toEqual(['KXSYNQUICK-NEXT']);
    expect(await events({ series_ticker: 'KXSYNQUICK', min_close_ts: '0' })).toEqual(['KXSYNQUICK-NOW', 'KXSYNQUICK-NEXT']);
    // Refused: the wrong name for the ticker filter, and times that aren't whole seconds.
    await expect(client.get('/events', { event_tickers: 'KXSYNHIGH-FULL' })).rejects.toMatchObject({ status: 400 });
    await expect(client.get('/events', { min_close_ts: 'soon' })).rejects.toMatchObject({ status: 400 });
    await expect(client.get('/events', { min_updated_ts: '1.5' })).rejects.toMatchObject({ status: 400 });
  });

  it('answers a malformed percent-escape in a path with a 400, not an exception', async () => {
    const k = withEvents();
    for (const path of ['/markets/%E0%A4%A', '/events/%', '/series/KX%ZZ']) {
      const res = await k.fetch(`${SYNTHETIC_BASE_URL}${path}`);
      expect(res.status).toBe(400);
    }
    expect((await k.fetch(`${SYNTHETIC_BASE_URL}/markets/KXSYNHIGH-FULL-T70`)).status).toBe(200);
  });

  it("gives the client's new reads answers they parse without a warning", async () => {
    const k = withEvents();
    k.addKey(KEY_ID, pair.publicKey);
    const warnings: string[] = [];
    const client = new KalshiPublicClient({ environment: 'production', fetch: k.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, onWarning: (w) => warnings.push(w) });
    const { event, markets } = await client.eventWithMarkets('KXSYNHIGH-FULL');
    expect([event.eventTicker, markets.length]).toEqual(['KXSYNHIGH-FULL', 6]);
    expect((await client.balance(auth)).portfolioValue).toBeGreaterThan(0);
    const held = await client.positions(auth, { eventTicker: 'KXSYNHIGH-FULL' });
    expect(held.markets.map((m) => m.ticker)).toEqual(['KXSYNHIGH-FULL-B72.5']);
    expect((await client.seriesFeeChanges({ showHistorical: true })).map((c) => c.seriesTicker)).toEqual(['KXSYNHIGH', 'KXSYNGAUGE']);
    expect((await collect(client.eventFeeChanges())).map((c) => c.feeMultiplierOverride)).toEqual(['0']);
    expect((await collect(client.incentivePrograms())).map((p) => p.marketTicker)).toEqual(['KXSYNHIGH-FULL-B72.5', 'KXSYNCOIN-DAY-B97500']);
    for (const t of ['KXSYNLADDER-SYNAVSYNB', 'KXSYNESCAL-SYNAVSYNB', 'KXSYNCOIN-DAY', 'KXSYNGAUGE-WEEK', 'KXSYNQUICK-NEXT', 'KXSYNHIGH-PAST', 'KXSYNGAUGE-PREV']) await client.eventWithMarkets(t);
    expect(warnings).toEqual([]);
  });

  it('serves the portfolio only to a request signed with a registered key', async () => {
    const k = withEvents();
    const client = clientOf(k);
    await expect(client.get('/portfolio/balance')).rejects.toMatchObject({ status: 401 });
    await expect(client.get('/portfolio/balance', {}, undefined, auth)).rejects.toMatchObject({ status: 401 }); // not registered
    const other = generateKeyPairSync('ed25519');
    k.addKey(KEY_ID, other.publicKey);
    await expect(client.get('/portfolio/balance', {}, undefined, auth)).rejects.toMatchObject({ status: 401 }); // wrong signature
    k.addKey(KEY_ID, pair.publicKey);
    const balance = (await client.get('/portfolio/balance', {}, undefined, auth)) as Json;
    expect(balance).toMatchObject({ balance: 125_000, balance_dollars: '1250.0000' });
    expect(Number.isInteger(balance.portfolio_value)).toBe(true);
  });

  it('refuses the portfolio reads to a key without the read scope, as Kalshi refuses the trade-only key', async () => {
    const k = withEvents();
    const trading = generateKeyPairSync('ed25519');
    const tradingId = '11111111-2222-3333-4444-555555555559';
    k.addKey(tradingId, trading.publicKey, { scopes: ['write::trade'] });
    k.addKey(KEY_ID, pair.publicKey); // scopes default to read
    const client = clientOf(k);
    const asTrading = { signer: loadSigner(trading.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: tradingId };
    for (const p of ['/portfolio/balance', '/portfolio/positions']) {
      await expect(client.get(p, {}, undefined, asTrading)).rejects.toMatchObject({ status: 403 });
      await expect(client.get(p, {}, undefined, auth)).resolves.toBeDefined();
    }
  });

  it('answers the four account-record lists with an empty last page, signed and read-scoped', async () => {
    const k = withEvents();
    const trading = generateKeyPairSync('ed25519');
    const tradingId = '11111111-2222-3333-4444-555555555559';
    k.addKey(tradingId, trading.publicKey, { scopes: ['write::trade'] });
    k.addKey(KEY_ID, pair.publicKey);
    const client = clientOf(k);
    const asTrading = { signer: loadSigner(trading.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: tradingId };
    const routes: [string, string][] = [['/portfolio/settlements', 'settlements'], ['/portfolio/deposits', 'deposits'], ['/portfolio/withdrawals', 'withdrawals'], ['/portfolio/credit_history', 'credits']];
    for (const [p, listKey] of routes) {
      await expect(client.get(p)).rejects.toMatchObject({ status: 401 });
      await expect(client.get(p, {}, undefined, asTrading)).rejects.toMatchObject({ status: 403 });
      await expect(client.get(p, { limit: 1000 }, undefined, auth)).resolves.toEqual({ [listKey]: [], cursor: '' });
    }
    await expect(client.settlementsPage(auth, { subaccount: 0 })).resolves.toEqual({ items: [], cursor: '' });
    await expect(client.depositsPage(auth, {})).resolves.toEqual({ items: [], cursor: '' });
    await expect(client.withdrawalsPage(auth, {})).resolves.toEqual({ items: [], cursor: '' });
    await expect(client.creditHistoryPage(auth, { minTs: 0 })).resolves.toEqual({ items: [], cursor: '' });
  });

  it('answers the two transfer lists with an empty last page, signed and read-scoped', async () => {
    const k = kalshi(); // the second set is off: they answer all the same
    const trading = generateKeyPairSync('ed25519');
    const tradingId = '11111111-2222-3333-4444-555555555559';
    k.addKey(tradingId, trading.publicKey, { scopes: ['write::trade'] });
    k.addKey(KEY_ID, pair.publicKey);
    const client = clientOf(k);
    const asTrading = { signer: loadSigner(trading.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: tradingId };
    for (const p of ['/portfolio/subaccounts/transfers', '/portfolio/intra_exchange_instance_transfers']) {
      await expect(client.get(p)).rejects.toMatchObject({ status: 401 });
      await expect(client.get(p, {}, undefined, asTrading)).rejects.toMatchObject({ status: 403 });
      await expect(client.get(p, { limit: 500 }, undefined, auth)).resolves.toEqual({ transfers: [], cursor: '' });
    }
    await expect(client.subaccountTransfersPage(auth, {})).resolves.toEqual({ items: [], cursor: '' });
    await expect(client.internalTransfersPage(auth, {})).resolves.toEqual({ items: [], cursor: '' });
  });

  it('answers the subaccounts route with the primary account, signed and read-scoped', async () => {
    for (const k of [kalshi(), withEvents()]) {
      const trading = generateKeyPairSync('ed25519');
      const tradingId = '11111111-2222-3333-4444-555555555559';
      k.addKey(tradingId, trading.publicKey, { scopes: ['write::trade'] });
      k.addKey(KEY_ID, pair.publicKey);
      const client = clientOf(k);
      const asTrading = { signer: loadSigner(trading.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: tradingId };
      const p = '/portfolio/subaccounts/balances';
      await expect(client.get(p)).rejects.toMatchObject({ status: 401 });
      await expect(client.get(p, {}, undefined, asTrading)).rejects.toMatchObject({ status: 403 });
      await expect(client.subaccountNumbers(auth)).resolves.toEqual([0]);
    }
  });

  it('answers the positions with the subaccount and count_filter, signed and read-scoped, empty off the main account or without the second set', async () => {
    const off = kalshi();
    off.addKey(KEY_ID, pair.publicKey);
    const trading = generateKeyPairSync('ed25519');
    const tradingId = '11111111-2222-3333-4444-555555555559';
    off.addKey(tradingId, trading.publicKey, { scopes: ['write::trade'] });
    const asTrading = { signer: loadSigner(trading.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: tradingId };
    await expect(clientOf(off).get('/portfolio/positions')).rejects.toMatchObject({ status: 401 });
    await expect(clientOf(off).get('/portfolio/positions', {}, undefined, asTrading)).rejects.toMatchObject({ status: 403 });
    await expect(clientOf(off).positionsPage(auth, { subaccount: 3 })).resolves.toEqual({ items: [], cursor: '' });

    const on = withEvents();
    on.addKey(KEY_ID, pair.publicKey);
    const client = clientOf(on);
    const main = await client.positionsPage(auth, { subaccount: 0 });
    expect(main.items.length).toBeGreaterThan(0);
    expect(main.items.every((m) => Number(m.position_fp) !== 0)).toBe(true);
    await expect(client.positionsPage(auth, { subaccount: 5 })).resolves.toEqual({ items: [], cursor: '' });
  });

  it('serves a market as Kalshi sends it and its one-minute candle, from the live tier or the archive', async () => {
    const k = kalshi();
    const client = clientOf(k);
    const live = await client.marketRaw('KXSYNBUSY-TODAY-T55');
    expect(live).toMatchObject({ ticker: 'KXSYNBUSY-TODAY-T55', event_ticker: 'KXSYNBUSY-TODAY' });
    await expect(client.marketRaw('KXSYNOLD-CUP-REDS')).rejects.toMatchObject({ status: 404 }); // archived: historical only
    const find = async (ticker: string, from: number): Promise<Record<string, unknown> | undefined> => {
      for (let e = from; e > from - 120 * 60; e -= 60) {
        const c = await client.minuteCandleRaw(ticker, e);
        if (c) return c;
      }
      return undefined;
    };
    const end = Math.floor(NOW / 60) * 60 - 600;
    const bar = await find('KXSYNBUSY-TODAY-T55', end);
    expect(bar).toHaveProperty('yes_bid.close_dollars');
    const old = await find('KXSYNOLD-CUP-REDS', T0 - 62 * DAY);
    expect(old).toHaveProperty('yes_bid.close'); // the archive's names have no _dollars
    expect(old).not.toHaveProperty('yes_bid.close_dollars');
    await expect(client.minuteCandleRaw('KXSYNNOPE-X-Y', end)).resolves.toBeUndefined();
  });

  it('answers GET /api_keys as a signed read: 401 for an unknown key or a bad signature, 403 without read, else the registered keys', async () => {
    const k = withEvents();
    const client = clientOf(k);
    await expect(client.get('/api_keys')).rejects.toMatchObject({ status: 401 });
    await expect(client.get('/api_keys', {}, undefined, auth)).rejects.toMatchObject({ status: 401 }); // not registered
    await expect(k.apiKeys(auth)).rejects.toMatchObject({ status: 401 });
    k.addKey(KEY_ID, generateKeyPairSync('ed25519').publicKey);
    await expect(client.get('/api_keys', {}, undefined, auth)).rejects.toMatchObject({ status: 401 }); // wrong signature
    const trading = generateKeyPairSync('ed25519');
    const tradingId = '11111111-2222-3333-4444-555555555559';
    k.addKey(KEY_ID, pair.publicKey);
    k.addKey(tradingId, trading.publicKey, { scopes: ['write::trade'] });
    const asTrading = { signer: loadSigner(trading.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: tradingId };
    await expect(client.get('/api_keys', {}, undefined, asTrading)).rejects.toMatchObject({ status: 403 });
    await expect(k.apiKeys(asTrading)).rejects.toMatchObject({ status: 403 });
    const listed = await k.apiKeys(auth);
    expect(listed.keys).toEqual([
      { apiKeyId: KEY_ID, name: 'improvedbroccoli read', keyType: 'ed25519', scopes: ['read'], subaccount: null },
      { apiKeyId: tradingId, name: 'improvedbroccoli trading', keyType: 'ed25519', scopes: ['write::trade'], subaccount: null },
    ]);
    expect(listed).toMatchObject({ attestationExpiresAt: NOW + 7 * DAY, attestationMalformed: false });
    expect(await client.apiKeys(auth)).toEqual(listed); // the client's own read gets the same answer through the HTTP face
  });

  it('filters positions by event and pages them by event', async () => {
    const k = withEvents();
    k.addKey(KEY_ID, pair.publicKey);
    const client = clientOf(k);
    type Positions = { market_positions: Json[]; event_positions: Json[]; cursor: string };
    const first = (await client.get('/portfolio/positions', { limit: 1 }, undefined, auth)) as Positions;
    expect(first.event_positions.map((e) => e.event_ticker)).toEqual(['KXSYNHIGH-FULL']);
    expect(first.cursor).not.toBe('');
    const second = (await client.get('/portfolio/positions', { limit: 1, cursor: first.cursor }, undefined, auth)) as Positions;
    expect(second.event_positions.map((e) => e.event_ticker)).toEqual(['KXSYNGAUGE-WEEK']);
    expect(second.cursor).not.toBe('');
    const third = (await client.get('/portfolio/positions', { limit: 1, cursor: second.cursor }, undefined, auth)) as Positions;
    expect(third.market_positions).toEqual([expect.objectContaining({ ticker: 'KXSYNHIGH-GAP-B74.5', position_fp: '0.00', realized_pnl_dollars: '1.4200' })]); // fully exited
    expect(third.cursor).toBe('');
    const one = (await client.get('/portfolio/positions', { event_ticker: 'KXSYNHIGH-FULL' }, undefined, auth)) as Positions;
    expect(one.market_positions).toEqual([expect.objectContaining({ ticker: 'KXSYNHIGH-FULL-B72.5', position_fp: '10.00', netting_enabled: false })]);
    const none = (await client.get('/portfolio/positions', { event_ticker: 'KXSYNCOIN-DAY' }, undefined, auth)) as Positions;
    expect(none).toEqual({ market_positions: [], event_positions: [], cursor: '' });
  });

  it('lists fee changes and incentive programmes, paged by their cursors', async () => {
    const client = clientOf(withEvents());
    const series = (await client.get('/series/fee_changes')) as { series_fee_change_arr: Json[] };
    expect(series.series_fee_change_arr.map((c) => c.series_ticker)).toEqual(['KXSYNGAUGE']);
    const all = (await client.get('/series/fee_changes', { show_historical: 'true' })) as { series_fee_change_arr: Json[] };
    expect(all.series_fee_change_arr).toHaveLength(2);
    const events = (await client.get('/events/fee_changes')) as { event_fee_changes: Json[]; cursor: string };
    expect(events).toMatchObject({ event_fee_changes: [expect.objectContaining({ event_ticker: 'KXSYNCOIN-DAY' })], cursor: '' });
    const first = (await client.get('/incentive_programs', { limit: 1 })) as { incentive_programs: Json[]; next_cursor: string };
    expect(first.incentive_programs).toHaveLength(1);
    const second = (await client.get('/incentive_programs', { limit: 1, cursor: first.next_cursor })) as { incentive_programs: Json[]; next_cursor: string };
    expect([...first.incentive_programs, ...second.incentive_programs].map((p) => p.market_ticker)).toEqual(['KXSYNHIGH-FULL-B72.5', 'KXSYNCOIN-DAY-B97500']);
    expect(second.next_cursor).toBe('');
    expect(((await client.get('/incentive_programs', { event_ticker: 'KXSYNCOIN-DAY' })) as { incentive_programs: Json[] }).incentive_programs).toHaveLength(1);
  });
});

describe('the REST delay', () => {
  const timed = async <T>(call: () => Promise<T>): Promise<[unknown, number]> => {
    const t = Date.now();
    const result = await call().catch((err: unknown) => err);
    return [result, Date.now() - t];
  };

  it('hands a reply over late, as it was when asked', async () => {
    let now = NOW + SCHEDULE.closes - 1;
    const k = new SyntheticKalshi({ now: () => now, events: true, startTs: NOW, restDelayMs: 60 });
    const asked = timed(() => k.market('KXSYNQUICK-NOW-T50'));
    await new Promise((r) => setTimeout(r, 20));
    now = NOW + SCHEDULE.closes + 60; // the market closes while the reply is on its way
    const [market, ms] = await asked;
    expect(market).toMatchObject({ status: 'active' });
    expect(ms).toBeGreaterThanOrEqual(50);
  });

  it('delays candles, failures, the HTTP face and every page of a paged call', async () => {
    const k = new SyntheticKalshi({ now: () => NOW, restDelayMs: 60 });
    const [bars, barsMs] = await timed(() => k.candles('KXSYNBUSY', 'KXSYNBUSY-TODAY-T55', { startTs: T0 - DAY, endTs: T0, periodMinutes: 60 }));
    expect((bars as unknown[]).length).toBeGreaterThan(0);
    expect(barsMs).toBeGreaterThanOrEqual(50);
    const [missing, missingMs] = await timed(() => k.market('NOPE'));
    expect(missing).toMatchObject({ status: 404 });
    expect(missingMs).toBeGreaterThanOrEqual(50);
    const [, httpMs] = await timed(() => clientOf(k).get('/series'));
    expect(httpMs).toBeGreaterThanOrEqual(50);
    const paged = new SyntheticKalshi({ now: () => NOW, restDelayMs: 30 });
    const [, pagesMs] = await timed(() => collect(paged.markets())); // 13 live markets in pages of 5: three replies
    expect(pagesMs).toBeGreaterThanOrEqual(3 * 25);
    // A paged call that matches nothing is still one reply: one wait.
    const [none, noneMs] = await timed(() => collect(paged.markets({ eventTicker: 'KXSYNNOPE' })));
    expect(none).toEqual([]);
    expect(noneMs).toBeGreaterThanOrEqual(25);
    expect(noneMs).toBeLessThan(25 + 200);
    const [noEvents, noEventsMs] = await timed(() => collect(paged.events({ seriesTicker: 'KXSYNNOPE' })));
    expect(noEvents).toEqual([]);
    expect(noEventsMs).toBeGreaterThanOrEqual(25);
  });
});

describe("the simulated Kalshi's address", () => {
  it('is one the real fetch refuses before connecting (a bad port), so a wiring slip that pairs it with the real fetch reaches nothing', async () => {
    const err = await fetch(`${SYNTHETIC_BASE_URL}/markets`).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TypeError);
    expect(String((err as { cause?: { message?: unknown } }).cause?.message)).toMatch(/bad port/);
  });
});
