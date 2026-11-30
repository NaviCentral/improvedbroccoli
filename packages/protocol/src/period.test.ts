/** Where bars open, through the package's own index (the way the core and the page use it): a load-order slip would leave the derived periods empty. */
import { describe, expect, it } from 'vitest';
import { barEnd, barOpen, DERIVED_PERIODS, isDerived, nextEasternMidnight, sourcePeriod } from './index';

const utc = (m: number, d: number, h: number, min = 0) => Date.UTC(2026, m - 1, d, h, min) / 1000;

describe('where bars open (shared by the candle builder and the band chart)', () => {
  it('knows the derived timeframes when imported through the index', () => {
    expect(DERIVED_PERIODS).toEqual([5, 15, 30, 120, 240, 360, 720]);
    expect([5, 15, 30, 120, 240, 360, 720].every((p) => isDerived(p))).toBe(true);
    expect([1, 60, 1440].some((p) => isDerived(p))).toBe(false);
    expect(sourcePeriod(240)).toBe(60);
    expect(sourcePeriod(15)).toBe(1);
  });

  it('cuts 2-hour and longer bars from Eastern midnight, not from UTC midnight', () => {
    // Nov 12 2026 is Eastern Standard Time: Eastern midnight is 05:00 UTC
    expect(barOpen(utc(11, 12, 6), 240)).toBe(utc(11, 12, 5));
    expect(barOpen(utc(11, 12, 8, 30), 240)).toBe(utc(11, 12, 5));
    expect(barOpen(utc(11, 12, 9, 30), 240)).toBe(utc(11, 12, 9));
    expect(barEnd(utc(11, 12, 5), 240)).toBe(utc(11, 12, 9));
    // in summer (Eastern Daylight Time, UTC-4) midnight is 04:00 UTC
    expect(barOpen(utc(7, 15, 5), 240)).toBe(utc(7, 15, 4));
  });

  it('opens a daily bar at the Eastern midnight that starts its trading day, and shorter bars on the clock', () => {
    expect(barOpen(utc(11, 12, 6), 1440)).toBe(utc(11, 12, 5));
    expect(barOpen(utc(11, 12, 4), 1440)).toBe(utc(11, 11, 5));
    expect(nextEasternMidnight(utc(11, 12, 6))).toBe(utc(11, 13, 5));
    expect(barOpen(utc(11, 12, 6, 37), 15)).toBe(utc(11, 12, 6, 30));
    expect(barOpen(utc(11, 12, 6, 37), 60)).toBe(utc(11, 12, 6));
  });
});
