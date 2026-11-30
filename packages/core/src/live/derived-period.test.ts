import { DERIVED_PERIODS, PERIODS, type Period } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { LiveBar } from './live-bar';
import { barEnd, barOpen, derivedBucket, easternMidnightAtOrBefore, isDerived, nextEasternMidnight, sourcePeriod } from './period';

const NONE = { open: null, high: null, low: null, close: null };

const utc = (y: number, m: number, d: number, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min) / 1000;
/** Eastern midnights around the two clock changes of 2026. */
const SPRING = { mid: utc(2026, 3, 8, 5), next: utc(2026, 3, 9, 4) }; // a 23-hour day
const FALL = { mid: utc(2026, 11, 1, 4), next: utc(2026, 11, 2, 5) }; // a 25-hour day
const NORMAL = { mid: utc(2026, 11, 10, 5), next: utc(2026, 11, 11, 5) }; // 24 hours (EST)
const H = 3600;

describe('the timeframes', () => {
  it('lists the derived ones, and which native bars each is built from', () => {
    expect([...DERIVED_PERIODS]).toEqual([5, 15, 30, 120, 240, 360, 720]);
    expect(PERIODS).toHaveLength(10);
    for (const p of DERIVED_PERIODS) expect(isDerived(p)).toBe(true);
    for (const p of [1, 60, 1440]) expect(isDerived(p)).toBe(false);
    expect(DERIVED_PERIODS.map(sourcePeriod)).toEqual([1, 1, 1, 60, 60, 60, 60]);
    expect([1, 60, 1440].map((p) => sourcePeriod(p as Period))).toEqual([1, 60, 1440]);
  });
});

describe('where derived bars open', () => {
  it('sub-hour bars sit on the clock; 2-hour and longer bars are cut from Eastern midnight (4-hour bars open at 00, 04, 08 ... Eastern)', () => {
    const t = NORMAL.mid + 9 * H + 37 * 60 + 12; // 09:37:12 Eastern
    expect(barOpen(t, 5)).toBe(NORMAL.mid + 9 * H + 35 * 60);
    expect(barOpen(t, 15)).toBe(NORMAL.mid + 9 * H + 30 * 60);
    expect(barOpen(t, 30)).toBe(NORMAL.mid + 9 * H + 30 * 60);
    expect(barOpen(t, 120)).toBe(NORMAL.mid + 8 * H);
    expect(barOpen(t, 240)).toBe(NORMAL.mid + 8 * H);
    expect(barOpen(t, 360)).toBe(NORMAL.mid + 6 * H);
    expect(barOpen(t, 720)).toBe(NORMAL.mid);
    expect(barOpen(NORMAL.mid + 12 * H, 720)).toBe(NORMAL.mid + 12 * H);
    expect(barOpen(NORMAL.mid - 1, 240)).toBe(NORMAL.mid - 4 * H); // the day before, 20:00 Eastern
  });

  it('a bar ends where the next one opens', () => {
    expect(barEnd(NORMAL.mid + 8 * H, 240)).toBe(NORMAL.mid + 12 * H);
    expect(barEnd(NORMAL.mid + 9 * H + 30 * 60, 15)).toBe(NORMAL.mid + 9 * H + 45 * 60);
    expect(barEnd(NORMAL.mid + 12 * H, 720)).toBe(NORMAL.next);
  });

  it('the native timeframes are as they were (1 minute, 1 hour, and the day that ends at Eastern midnight)', () => {
    const t = NORMAL.mid + 9 * H + 37 * 60 + 12;
    expect(barOpen(t, 1)).toBe(NORMAL.mid + 9 * H + 37 * 60);
    expect(barOpen(t, 60)).toBe(NORMAL.mid + 9 * H);
    expect(barOpen(t, 1440)).toBe(NORMAL.mid);
    expect(barEnd(NORMAL.mid + 9 * H, 60)).toBe(NORMAL.mid + 10 * H);
  });

  it('on the 23-hour day the last bucket is shorter, and ends at the next midnight', () => {
    expect(SPRING.next - SPRING.mid).toBe(23 * H);
    expect(derivedBucket(SPRING.mid + 21 * H, 240)).toEqual({ open: SPRING.mid + 20 * H, end: SPRING.next }); // 3 hours
    expect(derivedBucket(SPRING.mid + 3 * H, 120)).toEqual({ open: SPRING.mid + 2 * H, end: SPRING.mid + 4 * H });
    expect(derivedBucket(SPRING.next - 1, 720)).toEqual({ open: SPRING.mid + 12 * H, end: SPRING.next }); // 11 hours
  });

  it('on the 25-hour day the last bucket absorbs the extra hour, rather than becoming a one-hour sliver of its own', () => {
    expect(FALL.next - FALL.mid).toBe(25 * H);
    expect(derivedBucket(FALL.next - 1, 240)).toEqual({ open: FALL.mid + 20 * H, end: FALL.next }); // 5 hours
    expect(derivedBucket(FALL.mid + 24 * H + 600, 240).open).toBe(FALL.mid + 20 * H);
    expect(derivedBucket(FALL.next - 1, 360)).toEqual({ open: FALL.mid + 18 * H, end: FALL.next }); // 7 hours
  });

  for (const period of DERIVED_PERIODS) {
    for (const [name, day] of [['a normal day', NORMAL], ['the 23-hour day', SPRING], ['the 25-hour day', FALL]] as const) {
      it(`${period} minutes on ${name}: every moment is in exactly one bucket, buckets run on without gaps or overlaps, and every start is a bar's open`, () => {
        let prevEnd = -1;
        let prevOpen = -1;
        let buckets = 0;
        for (let t = day.mid; t < day.next; t += 300) {
          const open = barOpen(t, period);
          const end = barEnd(open, period);
          expect(open <= t && t < end, `t=${t - day.mid}`).toBe(true);
          expect(barOpen(open, period)).toBe(open); // an open is its own bucket's open
          expect(barOpen(end - 1, period)).toBe(open); // the last second of a bucket is in it
          expect(barOpen(end, period)).toBe(end); // the next bucket begins right there
          if (prevEnd !== -1 && open !== prevOpen) expect(open).toBe(prevEnd); // a new bucket begins exactly where the last ended
          if (open !== prevOpen) buckets += 1;
          prevOpen = open;
          prevEnd = end;
        }
        expect(prevEnd).toBeGreaterThanOrEqual(day.next);
        // Day-aligned timeframes (2 hours and longer) never cross midnight.
        if (period >= 120) {
          expect(barEnd(barOpen(day.next - 1, period), period)).toBe(day.next);
          expect(barOpen(day.next, period)).toBe(day.next);
        }
        expect(buckets).toBeGreaterThanOrEqual(1);
      });
    }
  }

  it('the bucket counts of the clock-change days are the length of the day over the period, rounded (a half down)', () => {
    const count = (day: { mid: number; next: number }, p: Period) => {
      const opens = new Set<number>();
      for (let t = day.mid; t < day.next; t += 60) opens.add(barOpen(t, p));
      return opens.size;
    };
    expect([120, 240, 360, 720].map((p) => count(NORMAL, p as Period))).toEqual([12, 6, 4, 2]);
    expect([120, 240, 360, 720].map((p) => count(SPRING, p as Period))).toEqual([11, 6, 4, 2]); // 23 h / 2 h = 11.5: a half rounds down
    expect([120, 240, 360, 720].map((p) => count(FALL, p as Period))).toEqual([12, 6, 4, 2]); // 25 h / 2 h = 12.5: a half rounds down
  });

  it('2-hour bars on a clock-change day have no half-bar sliver: the last bar takes the extra or the missing hour', () => {
    expect(derivedBucket(SPRING.next - 1, 120)).toEqual({ open: SPRING.mid + 20 * H, end: SPRING.next }); // 3 hours, not a lone hour
    expect(derivedBucket(FALL.next - 1, 120)).toEqual({ open: FALL.mid + 22 * H, end: FALL.next }); // 3 hours
    expect(derivedBucket(SPRING.mid + 19 * H, 120)).toEqual({ open: SPRING.mid + 18 * H, end: SPRING.mid + 20 * H });
  });

  it('Eastern midnight helpers agree with the fixtures', () => {
    expect(easternMidnightAtOrBefore(SPRING.mid + 5 * H)).toBe(SPRING.mid);
    expect(nextEasternMidnight(SPRING.mid + 5 * H)).toBe(SPRING.next);
    expect(easternMidnightAtOrBefore(FALL.next - 1)).toBe(FALL.mid);
    expect(nextEasternMidnight(FALL.mid)).toBe(FALL.next);
  });
});

describe('live bars of a derived timeframe', () => {
  it('a 15-minute live bar counts trades into its clock bucket, and a trade in the next bucket finishes it', () => {
    const bar = new LiveBar(15);
    const t = NORMAL.mid + 9 * H + 31 * 60;
    bar.add({ ts: t, price: 4000, count: 100 });
    bar.add({ ts: t + 300, price: 4200, count: 50 });
    expect(bar.current()).toMatchObject({ time: NORMAL.mid + 9 * H + 30 * 60, open: 4000, high: 4200, low: 4000, close: 4200, volume: 150 });
    bar.add({ ts: NORMAL.mid + 9 * H + 46 * 60, price: 4100, count: 10 });
    expect(bar.takeFinished()).toMatchObject({ time: NORMAL.mid + 9 * H + 30 * 60, close: 4200, volume: 150 });
    expect(bar.current()).toMatchObject({ time: NORMAL.mid + 9 * H + 45 * 60, previous: 4200 });
  });

  it('a 4-hour bar spans four hours of trades, and a REST reset for the bucket forming when asked is adopted', () => {
    const bar = new LiveBar(240);
    const at = NORMAL.mid + 9 * H;
    bar.reset({ time: NORMAL.mid + 8 * H, open: 4000, high: 4500, low: 3900, close: 4400, previous: 3950, volume: 900, bid: { ...NONE }, ask: { ...NONE }, openInterest: null }, at);
    expect(bar.current()).toMatchObject({ time: NORMAL.mid + 8 * H, volume: 900 });
    bar.add({ ts: NORMAL.mid + 11 * H, price: 4600, count: 100 });
    expect(bar.current()).toMatchObject({ high: 4600, close: 4600, volume: 1000 });
    bar.add({ ts: NORMAL.mid + 12 * H + 1, price: 4700, count: 1 });
    expect(bar.takeFinished()).toMatchObject({ time: NORMAL.mid + 8 * H, volume: 1000 });
  });

  it('a REST bar for an older bucket than the forming one is not adopted: the trade-built bar is kept', () => {
    const bar = new LiveBar(240);
    const at = NORMAL.mid + 9 * H; // the bucket forming when asked opens at +8h
    bar.add({ ts: NORMAL.mid + 9 * H, price: 4100, count: 20 });
    const older = { time: NORMAL.mid + 4 * H, open: 3000, high: 3100, low: 2900, close: 3050, previous: null, volume: 500, bid: { ...NONE }, ask: { ...NONE }, openInterest: null };
    expect(bar.reset(older, at)).toMatchObject({ time: NORMAL.mid + 8 * H, volume: 20, close: 4100 });
    expect(bar.current()).toMatchObject({ time: NORMAL.mid + 8 * H, volume: 20, close: 4100 });
    expect(bar.takeFinished()).toBeNull();
  });
});
