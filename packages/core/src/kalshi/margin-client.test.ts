import { describe, expect, it } from 'vitest';
import { KalshiHttpError, KalshiPublicClient } from './client';
import { BREAKOUT_DRILL, CANDLESTICK_DRILL, DIVERGENCE_DRILL, SWING_DRILL } from '@improvedbroccoli/detect';
import { createMarginClient, type MarginHttp } from './margin-client';
import { Priority } from './rate-limiter';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './synthetic';

const MINUTE = 60;
const DAY = 86_400;
const NOW = Date.UTC(2026, 10, 25, 16, 0, 30) / 1000; // a Wednesday, 16:00:30 UTC: the equity perp is open
const COIN = 'KXSYNCOINPERP';
const SHARE = 'KXSYNSHAREPERP';
const FX = 'KXSYNFXPERP';

/** A margin client over the simulated Kalshi's HTTP face, recording every call it makes, its clock at `now` until the test moves it. */
function setup(now = NOW) {
  const clock = { now };
  const k = new SyntheticKalshi({ now: () => clock.now });
  const client = new KalshiPublicClient({ environment: 'production', fetch: k.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, limiter: { acquire: async () => undefined } });
  const calls: { path: string; query: Record<string, unknown>; priority: unknown; auth: unknown; opts: unknown }[] = [];
  const http: MarginHttp = {
    get: (path, query = {}, priority, auth, opts) => {
      calls.push({ path, query, priority, auth, opts });
      return client.get(path, query, priority, auth, opts);
    },
  };
  const warnings: string[] = [];
  return { client, clock, calls, warnings, margin: createMarginClient(http, { onWarning: (w) => warnings.push(w) }) };
}

describe('the margin client', () => {
  it('sends each read unsigned to its route, with its query and priority', async () => {
    const { calls, warnings, margin } = setup();
    const signal = new AbortController().signal;
    await margin.markets({ status: 'active' });
    await margin.market(COIN);
    await margin.orderbook(COIN, { depth: 3 }, { signal });
    await margin.candles(COIN, { periodMinutes: 60, startTs: NOW - DAY, endTs: NOW });
    await margin.tradesPage({ ticker: COIN, limit: 1000, minTs: NOW - 3600, maxTs: NOW, isBlockTrade: false });
    await margin.fundingEstimate(COIN);
    await margin.fundingHistory(COIN, { startTs: NOW - 7 * DAY }, { priority: Priority.Background });
    await margin.riskParameters();
    expect(calls.map((c) => [c.path, c.query, c.priority])).toEqual([
      ['/margin/markets', { status: 'active' }, Priority.Background],
      [`/margin/markets/${COIN}`, {}, Priority.Interactive],
      [`/margin/markets/${COIN}/orderbook`, { depth: 3 }, Priority.Interactive],
      [`/margin/markets/${COIN}/candlesticks`, { start_ts: NOW - DAY, end_ts: NOW, period_interval: 60 }, Priority.Interactive],
      ['/margin/trades', { ticker: COIN, limit: 1000, min_ts: NOW - 3600, max_ts: NOW, is_block_trade: 'false' }, Priority.Interactive],
      ['/margin/funding_rates/estimate', { ticker: COIN }, Priority.Interactive],
      ['/margin/funding_rates/historical', { ticker: COIN, start_ts: NOW - 7 * DAY }, Priority.Background],
      ['/margin/risk_parameters', {}, Priority.Interactive],
    ]);
    expect([calls.every((c) => c.auth === undefined), warnings]).toEqual([true, []]);
    expect(calls[2]!.opts).toEqual({ signal });
  });

  it('refuses a bad argument before sending anything', async () => {
    const { calls, margin } = setup();
    const bad: (() => Promise<unknown>)[] = [
      () => margin.market(''),
      () => margin.markets({ status: 'open' as never }),
      () => margin.orderbook(COIN, { depth: -1 }),
      () => margin.candles(COIN, { periodMinutes: 5 as never, startTs: 0, endTs: 60 }),
      () => margin.candles(COIN, { periodMinutes: 1, startTs: 120, endTs: 60 }),
      () => margin.candles(COIN, { periodMinutes: 1, startTs: 0, endTs: 100_000 * MINUTE }),
      () => margin.tradesPage({ ticker: COIN, limit: 1001 }),
      () => margin.fundingHistory(COIN, { startTs: 1.5 }),
    ];
    for (const read of bad) await expect(read()).rejects.toThrow(/^margin: /);
    expect(calls).toEqual([]);
  });

  it('splits a candle range into calls of at most 5,000 candles, none read twice', async () => {
    const { client, calls, margin } = setup();
    const end = Math.floor(NOW / MINUTE) * MINUTE;
    const start = end - 11_999 * MINUTE; // 12,000 one-minute candle ends
    const path = `/margin/markets/${COIN}/candlesticks`;
    await expect(client.get(path, { start_ts: start, end_ts: end, period_interval: 1 })).rejects.toMatchObject({ status: 400 });
    calls.length = 0;
    const candles = await margin.candles(COIN, { periodMinutes: 1, startTs: start, endTs: end });
    expect(calls.map((c) => [c.query.start_ts, c.query.end_ts])).toEqual([
      [start, start + 4999 * MINUTE],
      [start + 4999 * MINUTE + 1, start + 9998 * MINUTE + 1],
      [start + 9998 * MINUTE + 2, end],
    ]);
    expect([candles.length, candles.skipped, candles[0]!.endMs, candles.at(-1)!.endMs]).toEqual([12_000, 0, start * 1000, end * 1000]);
    expect(candles.every((c, i) => i === 0 || c.endMs - candles[i - 1]!.endMs === MINUTE * 1000)).toBe(true);
  });

  it('follows the trades cursor to the last page, newest first, ends at an empty page, and stops on a repeated cursor', async () => {
    const { calls, margin } = setup();
    const pages = [];
    for await (const page of margin.trades({ ticker: COIN, limit: 1000 })) pages.push(page);
    const trades = pages.flat();
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(pages.slice(0, -1).every((p) => p.length === 1000)).toBe(true);
    expect(calls.map((c) => c.query.cursor)).toEqual([undefined, `${NOW}.1000`, `${NOW}.2000`].slice(0, pages.length));
    expect(new Set(trades.map((t) => t.tradeId)).size).toBe(trades.length);
    expect(trades.every((t, i) => i === 0 || t.createdMs <= trades[i - 1]!.createdMs)).toBe(true);
    expect(trades.every((t) => t.ticker === COIN && t.price > 0 && t.count > 0)).toBe(true);
    const loop = (trades: unknown[]) => createMarginClient({ get: async () => ({ trades, cursor: 'again' }) }).trades({ ticker: COIN });
    const [empty, again] = [loop([]), loop([{ trade_id: 't', ticker: COIN, count: '1.00', price: '5.00', created_time: '2026-11-25T16:00:00Z', taker_side: 'bid' }])];
    expect([(await empty.next()).done, (await empty.next()).done, (await again.next()).done, (await again.next()).done]).toEqual([false, true, false, false]); // an empty page ends it, whatever its cursor
    await expect(again.next()).rejects.toThrow('margin trades: the cursor repeated; stopping');
  });
});

describe("the simulated Kalshi's perps, read through the margin client", () => {
  it('loops the candlestick drill as KXSYNPATTERNPERP, at its bar 9 in the minute it was made, a 1-minute candle a bar (decision 55)', async () => {
    const { clock, margin } = setup();
    const n = CANDLESTICK_DRILL.bars.length;
    const loop = Math.floor(NOW / 60) * 60 - 9 * 60; // the loop under way at NOW, made then, started here
    const read = await margin.candles('KXSYNPATTERNPERP', { periodMinutes: 1, startTs: loop - n * 60 + 60, endTs: loop });
    // The loop before NOW's, whole: each candle the drill's bar, its contract price the underlying's times the contract size (0.01).
    expect(read.length).toBe(n);
    expect(read.map((c) => c.price.close)).toEqual(CANDLESTICK_DRILL.bars.map((b) => b.close * 10_000));
    expect(read.map((c) => c.price.open)).toEqual(CANDLESTICK_DRILL.bars.map((b) => b.open * 10_000));
    expect(read.map((c) => c.price.high)).toEqual(CANDLESTICK_DRILL.bars.map((b) => b.high * 10_000));
    expect(read.map((c) => c.price.low)).toEqual(CANDLESTICK_DRILL.bars.map((b) => b.low * 10_000));
    expect(read[0]!.startMs).toBe((loop - n * 60) * 1000);
    // The minute in progress (NOW is half a minute in) is served to a read whose end reaches past it: the bar now, half formed, on its
    // way from its open past one extreme to the other (a third and two thirds in), its close the market's price now.
    const bar = CANDLESTICK_DRILL.bars[9]!;
    const end = Math.ceil(NOW / 60) * 60;
    const [forming] = await margin.candles('KXSYNPATTERNPERP', { periodMinutes: 1, startTs: end, endTs: end });
    expect(forming!.price.open).toBe(bar.open * 10_000);
    expect(forming!.price.close).toBe(Math.round((bar.high + bar.low) * 50) * 100);
    expect([forming!.price.high! <= bar.high * 10_000, forming!.price.low! >= bar.low * 10_000, forming!.volume]).toEqual([true, true, 500]);
    expect((await margin.market('KXSYNPATTERNPERP')).settlementMark!.price).toBe(forming!.price.close);
    // The swing drill's loop is at its bar 157 then, six bars before the first of its patterns known.
    const [swing] = await margin.candles('KXSYNSWINGPERP', { periodMinutes: 1, startTs: end, endTs: end });
    expect(swing!.price.open).toBe(SWING_DRILL.bars[157]!.open * 10_000);
    // The divergence drill's at its bar 62, six bars before its RSI Bearish Divergence is known.
    const [divergence] = await margin.candles('KXSYNDIVPERP', { periodMinutes: 1, startTs: end, endTs: end });
    expect(divergence!.price.open).toBe(DIVERGENCE_DRILL.bars[62]!.open * 10_000);
    // The breakout drill's at its bar 37, six bars before its first Squeeze.
    const [breakout] = await margin.candles('KXSYNBREAKPERP', { periodMinutes: 1, startTs: end, endTs: end });
    expect(breakout!.price.open).toBe(BREAKOUT_DRILL.bars[37]!.open * 10_000);
    // A minute on, each loop is a bar on: the loops were placed when the simulated Kalshi was made, not at each read.
    clock.now += 60;
    const [next] = await margin.candles('KXSYNPATTERNPERP', { periodMinutes: 1, startTs: end + 60, endTs: end + 60 });
    expect(next!.price.open).toBe(CANDLESTICK_DRILL.bars[10]!.open * 10_000);
  });

  it('serves the candle in progress, its trades so far, only to a read whose end reaches past its end, as production does', async () => {
    const { margin } = setup();
    const hour = Math.floor(NOW / 3600) * 3600; // NOW is 30 s into the hour
    const toNow = await margin.candles(COIN, { periodMinutes: 60, startTs: NOW - DAY, endTs: NOW });
    expect(toNow.at(-1)!.endMs).toBe(hour * 1000);
    const past = await margin.candles(COIN, { periodMinutes: 60, startTs: NOW - DAY, endTs: NOW + 3600 });
    expect(past.slice(0, -1)).toEqual([...toNow]);
    expect([past.at(-1)!.startMs, past.at(-1)!.endMs]).toEqual([hour * 1000, (hour + 3600) * 1000]);
    expect(past.at(-1)!.price.close).toBe((await margin.market(COIN)).settlementMark!.price);
  });

  it("serves the equity perp's hour and day in progress only once it has opened in them (14:30 UTC)", async () => {
    const utc = (h: number, m: number) => Date.UTC(2026, 10, 25, h, m) / 1000; // the Wednesday
    const lastEnds = async (now: number) => {
      const { margin } = setup(now);
      const hours = await margin.candles(SHARE, { periodMinutes: 60, startTs: now - DAY, endTs: now + 3600 });
      const days = await margin.candles(SHARE, { periodMinutes: 1440, startTs: now - 3 * DAY, endTs: now + DAY });
      return [hours.at(-1)!.endMs / 1000, days.at(-1)!.endMs / 1000];
    };
    // Before the open: the hours end at Tuesday's close, the days at Wednesday's Eastern midnight (05:00 UTC).
    expect(await lastEnds(utc(14, 10))).toEqual([utc(21, 0) - DAY, utc(5, 0)]);
    expect(await lastEnds(utc(14, 40))).toEqual([utc(15, 0), utc(5, 0) + DAY]);
  });

  it('lists the perps by status and reads their markets', async () => {
    const { margin } = setup();
    expect((await margin.markets({ status: 'active' })).map((m) => m.ticker)).toEqual([COIN, SHARE, 'KXSYNPATTERNPERP', 'KXSYNSWINGPERP', 'KXSYNDIVPERP', 'KXSYNBREAKPERP']);
    expect((await margin.markets({ status: 'inactive' })).map((m) => m.ticker)).toEqual([FX]);
    const all = await margin.markets();
    expect([all.length, all.skipped]).toEqual([7, 0]);
    const coin = await margin.market(COIN);
    expect([coin.contractSize, coin.underlyingMultiplier, coin.tickSize, coin.schedule, coin.assetClass]).toEqual([1000, 1_000_000, 100, null, 'Crypto']);
    expect(coin.bid! < coin.ask! && coin.settlementMark!.tsMs === NOW * 1000).toBe(true);
    expect(coin.leverageEstimates!.map((l) => l.notionalDollars)).toEqual([1000, 10_000, 100_000, 1_000_000]);
    expect((await margin.market(SHARE)).schedule).toEqual({ isOpen: true, nextCloseMs: Date.UTC(2026, 10, 25, 21), nextOpenMs: null });
    const fx = await margin.market(FX);
    expect([fx.bid, fx.ask, fx.askSize, fx.settlementMark, fx.leverageEstimates, fx.haltSources]).toEqual([null, null, 0, null, null, ['initial_setup']]);
    await expect(margin.market('KXSYNNONEPERP')).rejects.toBeInstanceOf(KalshiHttpError);
  });

  it('serves the book best last, which the client sorts best first; an inactive perp has empty sides', async () => {
    const { margin } = setup();
    const book = await margin.orderbook(COIN);
    expect(book.bids.every((l, i) => i === 0 || l.price < book.bids[i - 1]!.price)).toBe(true);
    expect(book.asks.every((l, i) => i === 0 || l.price > book.asks[i - 1]!.price)).toBe(true);
    expect([book.bids[0]!.price, book.asks[0]!.price]).toEqual([(await margin.market(COIN)).bid, (await margin.market(COIN)).ask]);
    const top = await margin.orderbook(COIN, { depth: 3 });
    expect(top).toEqual({ bids: book.bids.slice(0, 3), asks: book.asks.slice(0, 3) });
    expect(await margin.orderbook(FX)).toEqual({ bids: [], asks: [] });
  });

  it("gives the equity perp's candles gaps when closed, quiet periods without trades and periods without asks", async () => {
    const { margin } = setup();
    const candles = await margin.candles(SHARE, { periodMinutes: 1, startTs: NOW - 3 * DAY, endTs: NOW });
    expect(candles.length).toBeGreaterThan(0);
    expect(candles.length).toBeLessThan(3 * 24 * 60 * 0.5);
    expect(candles.some((c) => c.price.close === null && c.volume === 0)).toBe(true);
    expect(candles.some((c) => c.ask.close === null)).toBe(true);
    expect(candles.every((c) => c.bid.close !== null && (c.price.close === null) === (c.volume === 0))).toBe(true);
    expect((await margin.candles(FX, { periodMinutes: 60, startTs: NOW - DAY, endTs: NOW })).length).toBe(0);
  });

  it('reads the funding estimate and history, and the risk parameters', async () => {
    const { margin } = setup();
    const estimate = await margin.fundingEstimate(COIN);
    expect([estimate.ticker, estimate.nextFundingMs, typeof estimate.rate, estimate.markPrice! > 0]).toEqual([COIN, Date.UTC(2026, 10, 25, 21), 'string', true]);
    expect((await margin.fundingEstimate(FX)).rate).toBeNull();
    const history = await margin.fundingHistory(COIN, { startTs: NOW - 7 * DAY });
    expect(history.length).toBe(21);
    expect(history.every((f, i) => i === 0 || f.fundingMs < history[i - 1]!.fundingMs)).toBe(true);
    const risk = await margin.riskParameters();
    expect([risk.liquidationMarginRatio, risk.initialMarginMultipliers.get(COIN), risk.skipped]).toEqual(['1', '1.5', 0]);
  });
});
