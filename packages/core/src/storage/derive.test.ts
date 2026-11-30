import { describe, expect, it } from 'vitest';
import type { Candle } from '../kalshi/types';
import { barEnd, barOpen } from '../live/period';
import { combine, derive } from './derive';

const utc = (y: number, m: number, d: number, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min) / 1000;
const MID = utc(2026, 11, 10, 5); // Eastern midnight, EST
const H = 3600;

const ohlc = (open: number | null, high: number | null, low: number | null, close: number | null) => ({ open, high, low, close });
const none = ohlc(null, null, null, null);

/** A 1-minute (or 1-hour) source bar opening at `openTs`. */
function bar(openTs: number, over: Partial<Candle> = {}, periodMinutes = 1): Candle {
  return {
    openTs,
    endTs: openTs + periodMinutes * 60,
    periodMinutes,
    price: { ...ohlc(4000, 4100, 3900, 4050), mean: 4000, previous: 3950 },
    yesBid: ohlc(3990, 4000, 3980, 3995),
    yesAsk: ohlc(4010, 4020, 4000, 4015),
    volume: 100,
    openInterest: 5000,
    ...over,
  };
}
const quiet = (openTs: number, previous: number, periodMinutes = 1): Candle =>
  bar(openTs, { price: { ...none, mean: null, previous }, volume: 0 }, periodMinutes);

describe('combining the bars of one bucket', () => {
  it('takes the first open, the last close, the extremes, the first previous, the sum of the volume and the last open interest', () => {
    const a = bar(MID, { price: { ...ohlc(4000, 4100, 3900, 4050), mean: 4000, previous: 3950 }, volume: 100, openInterest: 5000 });
    const b = bar(MID + 60, { price: { ...ohlc(4050, 4300, 4040, 4250), mean: 4200, previous: 4050 }, volume: 300, openInterest: 5100 });
    const c = bar(MID + 120, { price: { ...ohlc(4250, 4260, 3800, 3850), mean: 4000, previous: 4250 }, volume: 100, openInterest: 5200 });
    const d = combine([a, b, c], 5, MID, MID + 300);
    expect(d.price).toEqual({ open: 4000, high: 4300, low: 3800, close: 3850, mean: 4120, previous: 3950 });
    expect(d).toMatchObject({ openTs: MID, endTs: MID + 300, periodMinutes: 5, volume: 500, openInterest: 5200 });
  });

  it('the mean is the volume-weighted mean, rounded half up to a whole unit', () => {
    const a = bar(MID, { price: { ...ohlc(1, 1, 1, 1), mean: 4001, previous: null }, volume: 1 });
    const b = bar(MID + 60, { price: { ...ohlc(1, 1, 1, 1), mean: 4002, previous: null }, volume: 1 });
    expect(combine([a, b], 5, MID, MID + 300).price.mean).toBe(4002); // 4001.5 -> 4002
    const c = bar(MID + 120, { price: { ...ohlc(1, 1, 1, 1), mean: 4000, previous: null }, volume: 3 });
    expect(combine([a, c], 5, MID, MID + 300).price.mean).toBe(4000); // (4001 + 12000) / 4 = 4000.25
  });

  it('bars with no trade add nothing to the price, but the previous price of the first bar is kept', () => {
    const q = quiet(MID, 3950);
    const t = bar(MID + 60, { price: { ...ohlc(4000, 4100, 3900, 4050), mean: 4010, previous: 3950 }, volume: 20 });
    const q2 = quiet(MID + 120, 4050);
    const d = combine([q, t, q2], 5, MID, MID + 300);
    expect(d.price).toEqual({ open: 4000, high: 4100, low: 3900, close: 4050, mean: 4010, previous: 3950 });
    expect(d.volume).toBe(20);
  });

  it('a bucket where nothing traded has no price, only the previous one, and zero volume', () => {
    const d = combine([quiet(MID, 3950), quiet(MID + 60, 3950)], 5, MID, MID + 300);
    expect(d.price).toEqual({ open: null, high: null, low: null, close: null, mean: null, previous: 3950 });
    expect(d.volume).toBe(0);
  });

  it('the best bid and the best ask are combined the same way', () => {
    const a = bar(MID, { yesBid: ohlc(3990, 4000, 3980, 3995), yesAsk: ohlc(4010, 4020, 4000, 4015) });
    const b = bar(MID + 60, { yesBid: ohlc(3995, 4050, 3990, 4040), yesAsk: ohlc(4015, 4060, 4010, 4050) });
    const d = combine([a, b], 5, MID, MID + 300);
    expect(d.yesBid).toEqual({ open: 3990, high: 4050, low: 3980, close: 4040 });
    expect(d.yesAsk).toEqual({ open: 4010, high: 4060, low: 4000, close: 4050 });
  });

  it('a side with no quotes in some bars skips them: first and last are the first and last that exist', () => {
    const a = bar(MID, { yesBid: none });
    const b = bar(MID + 60, { yesBid: ohlc(3000, 3100, 2900, 3050) });
    const c = bar(MID + 120, { yesBid: none });
    expect(combine([a, b, c], 5, MID, MID + 300).yesBid).toEqual({ open: 3000, high: 3100, low: 2900, close: 3050 });
  });
});

describe('deriving a timeframe from source bars', () => {
  it('builds 5-minute bars from 1-minute bars, one bar per bucket that has any', () => {
    const bars = [0, 1, 2, 3, 4, 5, 6].map((i) => bar(MID + 600 + i * 60, { volume: 10 + i }));
    const out = derive(bars, 5);
    expect(out.map((c) => [c.openTs - MID, c.endTs - MID, c.volume])).toEqual([
      [600, 900, 10 + 11 + 12 + 13 + 14],
      [900, 1200, 15 + 16],
    ]);
    expect(out.every((c) => c.periodMinutes === 5)).toBe(true);
  });

  it('a missing source bar (a quiet minute) just adds nothing, and a bucket with no bar at all is absent', () => {
    const out = derive([bar(MID + 600), bar(MID + 660), bar(MID + 1500)], 5);
    expect(out.map((c) => c.openTs - MID)).toEqual([600, 1500]);
    expect(out[0]!.volume).toBe(200);
  });

  it('takes the source bars in any order', () => {
    const a = bar(MID, { price: { ...ohlc(1000, 1000, 1000, 1000), mean: 1000, previous: 900 }, volume: 1 });
    const b = bar(MID + 60, { price: { ...ohlc(2000, 2000, 2000, 2000), mean: 2000, previous: 1000 }, volume: 1 });
    expect(derive([b, a], 5)[0]!.price).toMatchObject({ open: 1000, close: 2000, previous: 900 });
  });

  it('builds 4-hour bars from 1-hour bars on the Eastern day: 00, 04, 08 ...', () => {
    const bars = Array.from({ length: 24 }, (_, h) => bar(MID + h * H, { volume: 1 }, 60));
    const out = derive(bars, 240);
    expect(out.map((c) => [(c.openTs - MID) / H, (c.endTs - MID) / H, c.volume])).toEqual([
      [0, 4, 4], [4, 8, 4], [8, 12, 4], [12, 16, 4], [16, 20, 4], [20, 24, 4],
    ]);
    // each derived bar opens exactly where the live bar logic says a bar of that timeframe opens
    for (const c of out) {
      expect(barOpen(c.openTs, 240)).toBe(c.openTs);
      expect(barEnd(c.openTs, 240)).toBe(c.endTs);
    }
  });

  it('on the 25-hour day the 4-hour day has the extra hour in its last bar; on the 23-hour day that bar is 3 hours', () => {
    const fall = utc(2026, 11, 1, 4);
    const fallBars = Array.from({ length: 25 }, (_, h) => bar(fall + h * H, { volume: 1 }, 60));
    const f = derive(fallBars, 240);
    expect(f.map((c) => c.volume)).toEqual([4, 4, 4, 4, 4, 5]);
    expect(f[5]!.endTs - f[5]!.openTs).toBe(5 * H);
    const spring = utc(2026, 3, 8, 5);
    const springBars = Array.from({ length: 23 }, (_, h) => bar(spring + h * H, { volume: 1 }, 60));
    const s = derive(springBars, 240);
    expect(s.map((c) => c.volume)).toEqual([4, 4, 4, 4, 4, 3]);
    expect(s[5]!.endTs - s[5]!.openTs).toBe(3 * H);
  });

  it('an hour bar and the next day never share a bucket', () => {
    const out = derive([bar(MID + 23 * H, { volume: 1 }, 60), bar(MID + 24 * H, { volume: 1 }, 60)], 240);
    expect(out.map((c) => c.openTs - MID)).toEqual([20 * H, 24 * H]);
  });

  it('does not change its input, and an empty input gives nothing', () => {
    const bars = [bar(MID + 60), bar(MID)];
    const copy = JSON.parse(JSON.stringify(bars));
    derive(bars, 5);
    expect(bars).toEqual(copy);
    expect(derive([], 5)).toEqual([]);
  });

  it('keeps integers: nothing is a fraction', () => {
    const bars = Array.from({ length: 5 }, (_, i) => bar(MID + i * 60, { price: { ...ohlc(4000 + i, 4010 + i, 3990 + i, 4005 + i), mean: 4001 + i * 7, previous: 3990 }, volume: 13 + i * 5 }));
    const d = derive(bars, 5)[0]!;
    for (const v of [d.price.mean, d.price.open, d.price.high, d.price.low, d.price.close, d.volume, d.openInterest]) expect(Number.isInteger(v)).toBe(true);
  });
});
