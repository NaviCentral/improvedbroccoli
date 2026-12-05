import { describe, expect, it } from 'vitest';
import { MAX_PERP_CANDLE_BARS } from '@improvedbroccoli/protocol';
import { KalshiHttpError, KalshiPublicClient } from './kalshi/client';
import { createMarginClient, type MarginClient } from './kalshi/margin-client';
import { Priority } from './kalshi/rate-limiter';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './kalshi/synthetic';
import { createPerpService, minuteValues, PERP_ERRORS, PERP_LIST_KEEP_MS, PERP_LIST_RETRY_MS, type PerpReads } from './perp-service';

const NOW = Date.UTC(2026, 10, 25, 16, 0, 30) / 1000; // a Wednesday: the equity perp is open
const margin = (over: Partial<MarginClient> = {}): MarginClient => {
  const k = new SyntheticKalshi({ now: () => NOW });
  const http = new KalshiPublicClient({ environment: 'production', fetch: k.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, limiter: { acquire: async () => undefined } });
  return { ...createMarginClient(http), ...over };
};
const service = (client: PerpReads = margin(), now = () => NOW * 1000) => createPerpService({ client, now });
const level = (price: number) => ({ price, count: 100 });

describe('the perp reads', () => {
  it("answers a market with its funding estimate in the window's units, an inactive one's estimate without a rate, and an unknown perp in a fixed phrase", async () => {
    const { market, funding, error } = await service().market('KXSYNCOINPERP');
    expect(error).toBeNull();
    expect(market).toMatchObject({ ticker: 'KXSYNCOINPERP', title: '0.001 SYNCOIN', assetClass: 'Crypto', status: 'active', contractSize: 1000, underlyingMultiplier: 1_000_000, tickSize: 100, schedule: null });
    expect(market!.leverageEstimates).toEqual([{ notionalDollars: 1000, leverage: '5.25' }, { notionalDollars: 10_000, leverage: '5.2' }, { notionalDollars: 100_000, leverage: '4.85' }, { notionalDollars: 1_000_000, leverage: '3.9' }]);
    expect(market!.bid! < market!.ask!).toBe(true);
    expect(funding).toMatchObject({ nextFundingTimeMs: Date.UTC(2026, 10, 25, 21), rate: expect.any(String) });
    expect(await service().market('KXSYNFXPERP')).toMatchObject({ market: { status: 'inactive', bid: null, ask: null, leverageEstimates: [] }, funding: { rate: null, markPrice: null }, error: null });
    expect(await service().market('KXNOPERP')).toEqual({ market: null, funding: null, error: PERP_ERRORS.notFound });
  });

  it("answers a perp's fundings in the range, oldest first, each its time and its rate as Kalshi wrote it; a range too long or backwards refused", async () => {
    const r = await service().funding({ ticker: 'KXSYNCOINPERP', fromTs: NOW - 3 * 86_400, toTs: NOW });
    expect(r.error).toBeNull();
    expect(r.fundings!.length).toBeGreaterThan(2);
    r.fundings!.forEach((f, i) => expect(f.timeMs >= (NOW - 3 * 86_400) * 1000 && f.timeMs < NOW * 1000 && (i === 0 || f.timeMs > r.fundings![i - 1]!.timeMs) && /^-?\d+(\.\d+)?$/.test(f.rate), `funding ${i}`).toBe(true));
    // Only the perp asked for, though Kalshi's answer may hold others.
    const mixed = margin({ fundingHistory: async () => Object.assign([{ ticker: 'KXOTHERPERP', fundingMs: (NOW - 60) * 1000, rate: '0.1', markPrice: 1 }, { ticker: 'KXSYNCOINPERP', fundingMs: (NOW - 120) * 1000, rate: '0.0002', markPrice: 1 }], { skipped: 0 }) });
    expect(await service(mixed).funding({ ticker: 'KXSYNCOINPERP', fromTs: NOW - 3600, toTs: NOW })).toEqual({ fundings: [{ timeMs: (NOW - 120) * 1000, rate: '0.0002' }], error: null });
    expect(await service().funding({ ticker: 'KXSYNCOINPERP', fromTs: NOW, toTs: NOW - 1 })).toEqual({ fundings: null, error: PERP_ERRORS.refused });
    expect(await service().funding({ ticker: 'KXSYNCOINPERP', fromTs: 0, toTs: 401 * 86_400 })).toEqual({ fundings: null, error: PERP_ERRORS.refused });
    expect(await service(margin({ fundingHistory: async () => Promise.reject(new KalshiHttpError(500, '/margin', 'x')) })).funding({ ticker: 'KXSYNCOINPERP', fromTs: 0, toTs: 60 })).toMatchObject({ fundings: null, error: expect.any(String) });
  });

  it("answers a perp's premium index over at most an hour as each minute's last value, oldest first; a longer range refused before Kalshi", async () => {
    const r = await service().premium({ ticker: 'KXSYNCOINPERP', fromTs: NOW - 600, toTs: NOW });
    expect(r.error).toBeNull();
    // From 15:50:30 to 16:00:30: the minutes 15:50 to 16:00, the first and the last in part.
    expect(r.minutes!.map((m) => m.timeMs)).toEqual(Array.from({ length: 11 }, (_, i) => Date.UTC(2026, 10, 25, 15, 50 + i)));
    expect(r.minutes!.every((m) => /^-?[0-9]+(\.[0-9]+)?$/.test(m.value))).toBe(true);
    expect(await service().premium({ ticker: 'KXSYNCOINPERP', fromTs: NOW - 3601, toTs: NOW })).toEqual({ minutes: null, error: PERP_ERRORS.refused });
  });

  it("takes each minute's last second, in the range only", () => {
    const at = (sec: number, value: string) => ({ timeMs: sec * 1000, value });
    expect(minuteValues([at(125, 'c'), at(60, 'a'), at(119, 'b'), at(59, 'out'), at(180, 'out')], 60, 180)).toEqual([{ timeMs: 60_000, value: 'b' }, { timeMs: 120_000, value: 'c' }]);
  });

  it('answers the market with no funding when only the estimate fails, and a refused or failed read in its fixed phrase', async () => {
    const fail = (status: number) => async () => Promise.reject(new KalshiHttpError(status, '/margin', 'Kalshi said a ticker'));
    expect(await service(margin({ fundingEstimate: fail(500) })).market('KXSYNCOINPERP')).toMatchObject({ market: { ticker: 'KXSYNCOINPERP' }, funding: null, error: null });
    expect(await service(margin({ market: fail(400) })).market('KXSYNCOINPERP')).toEqual({ market: null, funding: null, error: PERP_ERRORS.refused });
    expect(await service(margin({ orderbook: fail(429) })).book('KXSYNCOINPERP')).toEqual({ book: null, error: PERP_ERRORS.failed });
    expect(await service(margin({ candles: async () => Promise.reject(new TypeError('margin candles: missing')) })).candles({ ticker: 'KXSYNCOINPERP', periodMinutes: 1, fromTs: NOW - 60, toTs: NOW })).toEqual({ bars: null, error: PERP_ERRORS.failed });
  });

  it('answers the book best first, at most 20 levels a side, an empty side as []', async () => {
    const coin = await service().book('KXSYNCOINPERP');
    expect(coin.book!.bids[0]![0] > coin.book!.bids[1]![0] && coin.book!.asks[0]![0] < coin.book!.asks[1]![0]).toBe(true);
    expect(await service().book('KXSYNFXPERP')).toEqual({ book: { bids: [], asks: [] }, error: null });
    const deep = { bids: Array.from({ length: 25 }, (_, i) => level(1000 - i)), asks: Array.from({ length: 25 }, (_, i) => level(1001 + i)) };
    const { book } = await service(margin({ orderbook: async () => deep })).book('KXSYNCOINPERP');
    expect([book!.bids.length, book!.bids[19], book!.asks.length, book!.asks[19]]).toEqual([20, [981, 100], 20, [1020, 100]]);
  });

  it('answers 15-minute bars built from 1-minute candles, and a range past the cap without a read', async () => {
    const from = NOW - 3600 - 30;
    const { bars, error } = await service().candles({ ticker: 'KXSYNCOINPERP', periodMinutes: 15, fromTs: from, toTs: NOW - 30 });
    expect(error).toBeNull();
    expect(bars!.map((b) => (b.startMs - Date.UTC(2026, 10, 25, 15)) / 60_000)).toEqual([0, 15, 30, 45]);
    expect(bars!.every((b) => b.endMs - b.startMs === 15 * 60_000 && b.bid !== null)).toBe(true);
    let asked = 0;
    const counting = margin({ candles: async () => (asked++, Object.assign([], { skipped: 0 })) });
    expect(await service(counting).candles({ ticker: 'KXSYNCOINPERP', periodMinutes: 5, fromTs: 0, toTs: (MAX_PERP_CANDLE_BARS + 1) * 300 })).toEqual({ bars: null, error: PERP_ERRORS.tooManyBars });
    expect(asked).toBe(0);
  });

  it('keeps the list of perps for the search: read at the background priority, active ones first, kept 5 minutes, kept too through a failed read, read again 60 s after it', async () => {
    let now = NOW * 1000;
    const asks: unknown[] = [];
    let down = false;
    const client = margin();
    const s = service({ ...client, markets: (q, opts) => (asks.push(opts?.priority), down ? Promise.reject(new Error('down')) : client.markets(q, opts)) }, () => now);
    expect(s.search('perp')).toEqual([]); // nothing held yet: the read starts
    await s.refreshList();
    expect(s.search('PERP').map((h) => h.ticker)).toEqual(['KXSYNBREAKPERP', 'KXSYNCOINPERP', 'KXSYNDIVPERP', 'KXSYNPATTERNPERP', 'KXSYNSHAREPERP', 'KXSYNSWINGPERP', 'KXSYNFXPERP']);
    expect(s.search(' syncoin ')).toEqual([{ ticker: 'KXSYNCOINPERP', title: '0.001 SYNCOIN', assetClass: 'Crypto', status: 'active' }]);
    expect([s.search(''), s.search('zzz')]).toEqual([[], []]);
    now += PERP_LIST_KEEP_MS - 1;
    s.search('perp');
    expect(asks).toEqual([Priority.Background]);
    down = true;
    now += 1;
    expect(s.search('perp')).toHaveLength(7); // the list held is answered while it is read again
    await s.refreshList();
    for (const [step, reads] of [[PERP_LIST_RETRY_MS - 1, 2], [1, 3]]) expect([(now += step!, s.search('perp').length), asks.length]).toEqual([7, reads]);
  });

  it("answers the whole list in the search's order, as copies: the first read's when none is held, at once from the list held, read again when due", async () => {
    let now = NOW * 1000;
    const asks: unknown[] = [];
    let down = false;
    const client = margin();
    const s = service({ ...client, markets: (q, opts) => (asks.push(opts?.priority), down ? Promise.reject(new Error('down')) : client.markets(q, opts)) }, () => now);
    const first = s.list(); // nothing held yet: the read starts, and the list waits for it
    expect(asks).toEqual([Priority.Background]);
    expect((await first).map((h) => [h.ticker, h.status])).toEqual([['KXSYNBREAKPERP', 'active'], ['KXSYNCOINPERP', 'active'], ['KXSYNDIVPERP', 'active'], ['KXSYNPATTERNPERP', 'active'], ['KXSYNSHAREPERP', 'active'], ['KXSYNSWINGPERP', 'active'], ['KXSYNFXPERP', 'inactive']]);
    expect((await s.list())[0]).toEqual({ ticker: 'KXSYNBREAKPERP', title: '0.01 SYNBREAK (breakout drill)', assetClass: 'Crypto', status: 'active' });
    (await s.list())[0]!.ticker = 'CHANGED';
    expect((await s.list())[0]!.ticker).toBe('KXSYNBREAKPERP');
    now += PERP_LIST_KEEP_MS - 1;
    await s.list();
    expect(asks).toHaveLength(1);
    down = true;
    now += 1;
    expect(await s.list()).toHaveLength(7); // the list held is answered while it is read again
    await s.refreshList();
    for (const [step, reads] of [[PERP_LIST_RETRY_MS - 1, 2], [1, 3]]) expect([(now += step!, (await s.list()).length), asks.length]).toEqual([7, reads]);
  });

  it('answers [] when the first read fails, and at once, with no read, until the next is due', async () => {
    let now = NOW * 1000;
    let asks = 0;
    const s = service({ ...margin(), markets: () => (asks++, Promise.reject(new Error('down'))) }, () => now);
    expect(await s.list()).toEqual([]);
    now += PERP_LIST_RETRY_MS - 1;
    expect([await s.list(), asks]).toEqual([[], 1]);
  });
});
