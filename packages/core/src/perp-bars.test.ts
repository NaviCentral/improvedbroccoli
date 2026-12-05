import { describe, expect, it } from 'vitest';
import type { PerpCandle, PerpOhlc, PerpPeriod } from './kalshi/margin-parse';
import { buildPerpBars, perpBarsIn, perpCandleRange } from './perp-bars';

const MIN = 60_000;
const T = Date.UTC(2026, 10, 25, 14, 0); // a whole UTC hour, ms
const o = (open: number | null, high: number | null, low: number | null, close: number | null): PerpOhlc => ({ open, high, low, close });
const none = o(null, null, null, null);
const candle = (startMs: number, periodMinutes: PerpPeriod, price: PerpOhlc, bid = none, ask = none, volume = 0): PerpCandle => ({
  startMs, endMs: startMs + periodMinutes * MIN, periodMinutes, price: { ...price, mean: null, previous: null }, bid, ask, volume, volumeNotional: null, openInterest: null, openInterestNotional: null,
});

describe("a perp's bars", () => {
  it('builds 5-minute bars from 1-minute candles as the event bars are built, field by field, a side null unless all four came out there', () => {
    const candles = [
      candle(T + 7 * MIN, 1, none, o(null, 8, 6, 8), o(null, 9, 9, 9)),
      candle(T + 3 * MIN, 1, o(11, 15, 8, 14), none, o(13, 16, 12, 15), 250),
      candle(T, 1, o(10, 12, 9, 11), o(9, 9, 9, 9), o(11, 11, 11, 11), 100),
      candle(T + MIN, 1, none, o(8, 10, 7, 10), o(null, 17, 10, 12)),
      candle(T + 5 * MIN, 1, none, o(7, 7, 7, 7)),
    ];
    expect(buildPerpBars(candles, 5)).toEqual([
      { startMs: T, endMs: T + 5 * MIN, price: o(10, 15, 8, 14), bid: o(9, 10, 7, 10), ask: o(11, 17, 10, 15), volume: 350 },
      // Nothing traded in any part: the price stays null.
      { startMs: T + 5 * MIN, endMs: T + 10 * MIN, price: null, bid: o(7, 8, 6, 8), ask: null, volume: 0 },
    ]);
  });

  it('builds 4-hour bars from hourly candles from Eastern midnight, the 25-hour day of the clock change ending on a 5-hour bar', () => {
    const nov2 = Date.UTC(2026, 10, 2); // 19:00 Eastern on the 1st, in that day's last bucket, which ends at Eastern midnight (05:00 UTC)
    const bars = buildPerpBars([candle(nov2 + 240 * MIN, 60, o(5, 6, 4, 6), none, none, 3), candle(nov2, 60, o(4, 4, 3, 3), none, none, 2), candle(nov2 + 300 * MIN, 60, o(7, 7, 7, 7))], 240);
    expect(bars).toEqual([
      { startMs: nov2, endMs: nov2 + 300 * MIN, price: o(4, 6, 3, 6), bid: null, ask: null, volume: 5 },
      { startMs: nov2 + 300 * MIN, endMs: nov2 + 540 * MIN, price: o(7, 7, 7, 7), bid: null, ask: null, volume: 0 },
    ]);
  });

  it("gives a built bar the open interest at its end: its last candle's that has one; none when none does", () => {
    const withOi = (c: PerpCandle, openInterest: number | null): PerpCandle => ({ ...c, openInterest });
    const candles = [withOi(candle(T, 1, o(10, 10, 10, 10)), 500), withOi(candle(T + 3 * MIN, 1, o(11, 11, 11, 11)), 700), withOi(candle(T + 4 * MIN, 1, none), null), candle(T + 5 * MIN, 1, o(12, 12, 12, 12))];
    expect(buildPerpBars(candles, 5).map((b) => b.openInterest)).toEqual([700, undefined]);
    expect(buildPerpBars([withOi(candle(T, 60, o(1, 1, 1, 1)), 900)], 60)[0]).toMatchObject({ openInterest: 900 });
  });

  it("gives Kalshi's 1-minute, hourly and daily candles as they are, ascending", () => {
    const day = Date.UTC(2026, 10, 24, 5); // Kalshi's daily candles end at New York midnight (05:00 UTC in winter), the event bars' grid
    expect(buildPerpBars([candle(day + 1440 * MIN, 1440, none, o(1, 2, 1, 2)), candle(day, 1440, o(3, 4, 2, 4), none, none, 9)], 1440)).toEqual([
      { startMs: day, endMs: day + 1440 * MIN, price: o(3, 4, 2, 4), bid: null, ask: null, volume: 9 },
      { startMs: day + 1440 * MIN, endMs: day + 2880 * MIN, price: null, bid: o(1, 2, 1, 2), ask: null, volume: 0 },
    ]);
  });

  it("reads the candles of the bars that opened in the range: a built timeframe's buckets whole, and the one that opened before the range dropped", () => {
    const s = T / 1000;
    expect(perpCandleRange(s + 420, s + 2220, 15)).toEqual({ periodMinutes: 1, startTs: s + 60, endTs: s + 2700 - 1 + 60 });
    expect(perpCandleRange(s, s + 7200, 60)).toEqual({ periodMinutes: 60, startTs: s + 3600, endTs: s + 7200 - 1 + 3600 });
    expect(perpCandleRange(s, s + 60, 240)).toEqual({ periodMinutes: 60, startTs: Date.UTC(2026, 10, 25, 13) / 1000 + 3600, endTs: Date.UTC(2026, 10, 25, 17) / 1000 - 1 + 3600 });
    const candles = [0, 10, 20, 30, 40].map((m) => candle(T + m * MIN, 1, o(m + 1, m + 1, m + 1, m + 1)));
    expect(perpBarsIn(candles, s + 420, s + 2220, 15).map((b) => [b.startMs, b.price?.close])).toEqual([[T + 15 * MIN, 21], [T + 30 * MIN, 41]]);
  });
});
