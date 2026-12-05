import { describe, expect, it } from 'vitest';
import { dayStartOf, fitRange, fitWindow, formatScalePercent, formatScaleTicks, lookback, LOOKBACK_BARS } from './candle-model';

describe("the first read's window and the first view (the owner's 188b)", () => {
  it("is 400 bars back, an intraday chart's reaching back at least to New York's midnight; the view the newest 400", () => {
    const now = Date.parse('2026-12-04T15:00:00Z') / 1000; // 10:00 in New York, whose day began at 05:00 UTC
    expect(lookback(1, now)).toEqual({ fromTs: Date.parse('2026-12-04T05:00:00Z') / 1000, toTs: now });
    expect(lookback(5, now)).toEqual({ fromTs: now - LOOKBACK_BARS * 300, toTs: now });
    expect(lookback(1440, now)).toEqual({ fromTs: now - LOOKBACK_BARS * 86_400, toTs: now });
    // Early in the day, 400 one-minute bars already reach past midnight.
    const early = Date.parse('2026-12-04T07:00:00Z') / 1000;
    expect(lookback(1, early).fromTs).toBe(early - LOOKBACK_BARS * 60);
    // The view: all of up to 400 points, the newest 400 of more, each with the room to the right.
    expect([fitWindow(100, 4), fitWindow(600, 4)]).toEqual([{ from: 0, to: 103 }, { from: 200, to: 603 }]);
  });
});

describe("New York's day's start (VWAP's session, decision 58)", () => {
  it('is the midnight in New York that began the day: 05:00 UTC in winter, 04:00 in summer', () => {
    const utc = (iso: string) => Date.parse(iso) / 1000;
    expect([dayStartOf(utc('2026-12-04T15:00:00Z')), dayStartOf(utc('2026-12-05T04:59:59Z')), dayStartOf(utc('2026-12-05T05:00:00Z'))]).toEqual([utc('2026-12-04T05:00:00Z'), utc('2026-12-04T05:00:00Z'), utc('2026-12-05T05:00:00Z')]);
    expect(dayStartOf(utc('2026-07-04T12:00:00Z'))).toBe(utc('2026-07-04T04:00:00Z'));
  });
});

describe('the price scale labels', () => {
  it('leaves a tick below 0% or above 100% blank and labels the rest in percent', () => {
    expect(formatScaleTicks([-25, -0.001, 0, 12.5, 42, 100, 100.001, 101])).toEqual(['', '0%', '0%', '12.5%', '42%', '100%', '100%', '']);
    expect(formatScaleTicks([-25, 101])).toEqual(['', '']);
  });

  it('keeps the crosshair and last-price label as they were', () => {
    expect(formatScalePercent(42)).toBe('42%');
    expect(formatScalePercent(-25)).toBe('−25%');
  });
});

/** A range to two decimals, so float noise does not matter. */
const to2 = (r: { min: number; max: number } | null) => r && { min: +r.min.toFixed(2), max: +r.max.toFixed(2) };

describe('the fitted price axis', () => {
  it('covers the bars and the live price with room, and not less than the least span', () => {
    expect(to2(fitRange({ min: 20, max: 40 }, 45))).toEqual({ min: 17.5, max: 47.5 });
    expect(to2(fitRange({ min: 30, max: 30 }, 30))).toEqual({ min: 27.6, max: 32.4 });
    expect(to2(fitRange(null, 12))).toEqual({ min: 9.6, max: 14.4 });
    expect(fitRange(null, null)).toBeNull();
    expect(to2(fitRange({ min: 20, max: 40 }, 30, [45]))).toEqual({ min: 17.5, max: 47.5 }); // a fill off the bars is kept in view
  });

  it('slides along 0% and 100% instead of crossing them', () => {
    expect(to2(fitRange({ min: 1, max: 2 }, 1.5))).toEqual({ min: 0, max: 4.8 });
    expect(to2(fitRange({ min: 97, max: 99 }, 98))).toEqual({ min: 95.2, max: 100 });
  });
});
