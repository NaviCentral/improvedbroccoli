import type { Bar, ChartInterval } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { dayBreaks, mergeLive, slotTime, toChartPoints, type ChartPoint } from './bar-grid';

const utc = (s: string): number => Date.parse(s) / 1000;
const NONE = { open: null, high: null, low: null, close: null };

/** A bar with trades: prices in $0.0001 units (open, high, low, close); volume in 0.01 contracts; no open interest (its own test gives one). */
function traded(time: number, o: number, h: number, l: number, c: number, volume = 100): Bar {
  return { time, open: o, high: h, low: l, close: c, previous: null, volume, bid: NONE, ask: NONE, openInterest: null };
}
/** A bar with no trade, with whatever the book carried. */
function quiet(time: number, extra: Partial<Bar> = {}): Bar {
  return { time, open: null, high: null, low: null, close: null, previous: null, volume: 0, bid: NONE, ask: NONE, openInterest: null, ...extra };
}
const ascending = (pts: ChartPoint[]): boolean => pts.every((p, i) => Number.isInteger(p.time) && (i === 0 || p.time > pts[i - 1]!.time));

const T0 = utc('2026-06-10T14:00:00Z'); // a 1-minute and 1-hour boundary

describe('the grid: whole seconds, strictly ascending, merged', () => {
  it('times are whole seconds and strictly ascending on every interval, across both clock changes', () => {
    const ranges: [string, string][] = [
      ['2026-03-06T12:00:00Z', '2026-03-11T12:00:00Z'], // spring forward on 03-08
      ['2026-10-30T12:00:00Z', '2026-11-04T12:00:00Z'], // fall back on 11-01
    ];
    for (const [a, b] of ranges)
      for (const interval of [1, 5, 15, 60, 240, 1440] as ChartInterval[]) {
        const pts = toChartPoints([], interval, 'yes', utc(a) + 0.7, utc(b));
        expect(pts.length, `${interval} over ${a}`).toBeGreaterThan(3);
        expect(ascending(pts), `${interval} over ${a}`).toBe(true);
      }
  });

  it('cuts times in milliseconds to whole seconds first, then merges: two bars in one second are one point', () => {
    const a = traded(T0 + 5.2, 4000, 4200, 3900, 4100, 300);
    const b = traded(T0 + 5.9, 4100, 4500, 4000, 4400, 200);
    const pts = toChartPoints([a, b], 1, 'yes', T0, T0 + 60);
    expect(pts).toHaveLength(1);
    expect(pts[0]).toEqual({ time: T0, candle: { open: 40, high: 45, low: 39, close: 44 }, volume: 3 });
  });

  it('merges bars in one slot by their order in time: the open of the first, the close of the last, the range of both, volumes added', () => {
    const pts = toChartPoints([traded(T0 + 30, 4100, 4500, 4000, 4400, 200), traded(T0, 4000, 4200, 3900, 4100, 300)], 1, 'yes', T0, T0 + 60);
    expect(pts[0]).toEqual({ time: T0, candle: { open: 40, high: 45, low: 39, close: 44 }, volume: 5 });
  });

  it('the same bar seen twice (REST then live) is one bar: its volume is not added to itself', () => {
    const pts = toChartPoints([traded(T0, 4000, 4200, 3900, 4100, 300), traded(T0, 4000, 4300, 3900, 4200, 500)], 1, 'yes', T0, T0 + 60);
    expect(pts[0]).toEqual({ time: T0, candle: { open: 40, high: 43, low: 39, close: 42 }, volume: 5 });
  });

  it('leaves out bars outside the range and gives an empty range no points', () => {
    const pts = toChartPoints([traded(T0 - 60, 4000, 4000, 4000, 4000), traded(T0, 4100, 4100, 4100, 4100), traded(T0 + 120, 4200, 4200, 4200, 4200)], 1, 'yes', T0, T0 + 120);
    expect(pts.map((p) => p.time)).toEqual([T0, T0 + 60]);
    expect(pts[0]!.candle?.close).toBe(41);
    expect(toChartPoints([], 1, 'yes', T0 + 60, T0)).toEqual([]);
    expect(toChartPoints([], 1, 'yes', Number.NaN, T0)).toEqual([]);
  });
});

describe('quiet slots and candles', () => {
  it('a quiet slot is a whitespace point, so time stays proportional', () => {
    const pts = toChartPoints([traded(T0, 4000, 4100, 3900, 4000), traded(T0 + 300, 4000, 4000, 4000, 4000)], 1, 'yes', T0, T0 + 360);
    expect(pts.map((p) => p.time)).toEqual([0, 60, 120, 180, 240, 300].map((s) => T0 + s));
    expect(pts.map((p) => p.candle !== undefined)).toEqual([true, false, false, false, false, true]);
    expect(pts[1]).toEqual({ time: T0 + 60, volume: 0 });
  });

  it('a bar with no trade draws no candle, though it carries a previous price, a volume or a book', () => {
    const pts = toChartPoints([quiet(T0, { previous: 4200, volume: 200, bid: { open: 4000, high: 4100, low: 3900, close: 4000 }, ask: { open: 4400, high: 4500, low: 4300, close: 4400 } })], 1, 'yes', T0, T0 + 60);
    expect(pts[0]!.candle).toBeUndefined();
    expect(pts[0]!.volume).toBe(2);
  });

  it('a bar with a trade has a candle in percent of the YES price', () => {
    const [p] = toChartPoints([traded(T0, 4567, 5000, 4000, 4800)], 1, 'yes', T0, T0 + 60);
    expect(p!.candle).toEqual({ open: 45.67, high: 50, low: 40, close: 48 });
  });
});

describe('placeholders and the NO view', () => {
  it('a $0 or $1 in the trade prices is never a price: the bar has no candle, in either view', () => {
    for (const bad of [0, 10_000, null, -5, Number.NaN]) {
      for (const view of ['yes', 'no'] as const) {
        const [p] = toChartPoints([traded(T0, 4000, bad as number, 3900, 4100)], 1, view, T0, T0 + 60);
        expect(p!.candle, `${bad} in ${view}`).toBeUndefined();
      }
    }
  });

  it('an empty side ($0 bid, $0 or $1 ask) on a bar with no trade is no price and no candle, and is not mirrored into the NO view', () => {
    const placeholder = quiet(T0, { bid: { open: 0, high: 0, low: 0, close: 0 }, ask: { open: 10_000, high: 10_000, low: 10_000, close: 10_000 } });
    for (const view of ['yes', 'no'] as const) {
      const [p] = toChartPoints([placeholder], 1, view, T0, T0 + 60);
      expect(p).toEqual({ time: T0, volume: 0, bar: true }); // a bar's point, not a quiet slot: the bid and ask lines stop at it
    }
  });

  it('the NO view is 100 minus the YES price for real prices: the high and the low swap', () => {
    const bar = traded(T0, 4000, 5000, 3500, 4500);
    expect(toChartPoints([bar], 1, 'no', T0, T0 + 60)[0]!.candle).toEqual({ open: 60, high: 65, low: 50, close: 55 });
    expect(toChartPoints([bar], 1, 'yes', T0, T0 + 60)[0]!.candle).toEqual({ open: 40, high: 50, low: 35, close: 45 });
  });

  it('the NO view keeps a quiet slot a whitespace point (never a 100 from a missing price)', () => {
    const pts = toChartPoints([quiet(T0)], 1, 'no', T0, T0 + 120);
    expect(pts.every((p) => p.candle === undefined)).toBe(true);
  });
});

describe('the daily grid', () => {
  // The core stamps a daily bar at the Eastern midnight that ends it, less 24 hours: an hour off the true midnight on a clock-change day.
  it('sits 24 hours apart across the spring clock change (a 23-hour day)', () => {
    const bars = [traded(utc('2026-03-07T05:00:00Z'), 4000, 4000, 4000, 4000), traded(utc('2026-03-08T04:00:00Z'), 4100, 4100, 4100, 4100), traded(utc('2026-03-09T04:00:00Z'), 4200, 4200, 4200, 4200)];
    const pts = toChartPoints(bars, 1440, 'yes', utc('2026-03-07T05:00:00Z'), utc('2026-03-10T04:00:00Z'));
    expect(pts.map((p) => p.time)).toEqual([Date.UTC(2026, 2, 7) / 1000, Date.UTC(2026, 2, 8) / 1000, Date.UTC(2026, 2, 9) / 1000]);
    expect(pts.map((p) => p.candle?.close)).toEqual([40, 41, 42]);
  });

  it('sits 24 hours apart across the fall clock change (a 25-hour day)', () => {
    const bars = [traded(utc('2026-10-31T04:00:00Z'), 4000, 4000, 4000, 4000), traded(utc('2026-11-01T05:00:00Z'), 4100, 4100, 4100, 4100), traded(utc('2026-11-02T05:00:00Z'), 4200, 4200, 4200, 4200)];
    const pts = toChartPoints(bars, 1440, 'yes', utc('2026-10-31T04:00:00Z'), utc('2026-11-03T05:00:00Z'));
    expect(pts.map((p) => p.time)).toEqual([Date.UTC(2026, 9, 31) / 1000, Date.UTC(2026, 10, 1) / 1000, Date.UTC(2026, 10, 2) / 1000]);
    expect(pts.map((p) => p.candle?.close)).toEqual([40, 41, 42]);
  });

  it('slotTime puts an instant (a fill, the close time) on its own slot, daily included', () => {
    expect(slotTime(utc('2026-03-08T15:30:00Z') + 0.4, 1440)).toBe(Date.UTC(2026, 2, 8) / 1000);
    expect(slotTime(utc('2026-03-09T03:59:59Z'), 1440)).toBe(Date.UTC(2026, 2, 8) / 1000); // 23:59:59 on the 8th, New York
    expect(slotTime(utc('2026-03-09T04:00:00Z'), 1440)).toBe(Date.UTC(2026, 2, 9) / 1000);
    expect(slotTime(T0 + 59, 1)).toBe(T0);
    expect(slotTime(T0 + 3599, 60)).toBe(T0);
    expect(slotTime(T0 + 899, 15)).toBe(T0);
  });
});

describe('mergeLive', () => {
  const base = (): ChartPoint[] => toChartPoints([traded(T0, 4000, 4200, 3900, 4100, 300)], 1, 'yes', T0, T0 + 60);

  it('updates the forming bar: the same slot keeps the open, takes the new close, spans the range and keeps the larger volume', () => {
    const before = base();
    const after = mergeLive(before, traded(T0, 4000, 4500, 3900, 4400, 500), 1, 'yes');
    expect(after).toEqual([{ time: T0, candle: { open: 40, high: 45, low: 39, close: 44 }, volume: 5 }]);
    expect(before[0]!.candle!.close).toBe(41); // the points given are not changed
  });

  it('a live bar with no trade leaves the forming bar its candle', () => {
    const after = mergeLive(base(), quiet(T0, { volume: 300 }), 1, 'yes');
    expect(after[0]!.candle).toEqual({ open: 40, high: 42, low: 39, close: 41 });
  });

  it('appends a later bar, with whitespace points for the quiet slots between', () => {
    const after = mergeLive(base(), traded(T0 + 180, 4300, 4300, 4300, 4300, 100), 1, 'yes');
    expect(after.map((p) => p.time)).toEqual([0, 60, 120, 180].map((s) => T0 + s));
    expect(after.map((p) => p.candle !== undefined)).toEqual([true, false, false, true]);
    expect(ascending(after)).toBe(true);
  });

  it('starts a series when there are no points', () => {
    expect(mergeLive([], traded(T0, 4000, 4000, 4000, 4000), 1, 'yes')).toEqual([{ time: T0, candle: { open: 40, high: 40, low: 40, close: 40 }, volume: 1 }]);
  });

  it('never goes back in time: a bar older than the last point changes nothing', () => {
    const before = mergeLive(base(), traded(T0 + 60, 4300, 4300, 4300, 4300), 1, 'yes');
    expect(mergeLive(before, traded(T0, 1000, 1000, 1000, 1000), 1, 'yes')).toBe(before);
  });

  it('two ticks in one second land in one slot, in whole seconds', () => {
    let pts = mergeLive(base(), traded(T0 + 60.2, 4300, 4300, 4300, 4300, 100), 1, 'yes');
    pts = mergeLive(pts, traded(T0 + 60.8, 4300, 4600, 4300, 4600, 200), 1, 'yes');
    expect(pts.map((p) => p.time)).toEqual([T0, T0 + 60]);
    expect(pts[1]!.candle).toEqual({ open: 43, high: 46, low: 43, close: 46 });
  });

  it('puts the live bar in the view given, a placeholder never a price, and the daily bar on its date', () => {
    const no = mergeLive([], traded(T0, 4000, 5000, 3500, 4500), 1, 'no');
    expect(no[0]!.candle).toEqual({ open: 60, high: 65, low: 50, close: 55 });
    expect(mergeLive([], traded(T0, 0, 4000, 3900, 4000), 1, 'no')[0]!.candle).toBeUndefined();
    const daily = mergeLive([], traded(utc('2026-03-08T04:00:00Z'), 4000, 4000, 4000, 4000), 1440, 'yes'); // the 23-hour day's bar
    expect(daily[0]!.time).toBe(Date.UTC(2026, 2, 8) / 1000);
  });
});

describe('dayBreaks', () => {
  const grid = (from: string, to: string, interval: ChartInterval = 60): ChartPoint[] => toChartPoints([], interval, 'yes', utc(from), utc(to));
  const iso = (ts: number[]): string[] => ts.map((t) => new Date(t * 1000).toISOString().slice(0, 16) + 'Z');

  it('is none for the 1d interval', () => {
    expect(dayBreaks(toChartPoints([], 1440, 'yes', utc('2026-06-01T12:00:00Z'), utc('2026-06-10T12:00:00Z')), 1440, 'America/New_York')).toEqual([]);
    expect(dayBreaks([], 60, 'America/New_York')).toEqual([]);
  });

  it('puts a break at each New York midnight, in summer time', () => {
    const b = dayBreaks(grid('2026-06-10T12:00:00Z', '2026-06-13T12:00:00Z'), 60, 'America/New_York');
    expect(iso(b)).toEqual(['2026-06-11T04:00Z', '2026-06-12T04:00Z', '2026-06-13T04:00Z']);
  });

  it('keeps one break a calendar day apart across the spring change: no break at the skipped hour', () => {
    const b = dayBreaks(grid('2026-03-07T12:00:00Z', '2026-03-10T12:00:00Z'), 60, 'America/New_York');
    expect(iso(b)).toEqual(['2026-03-08T05:00Z', '2026-03-09T04:00Z', '2026-03-10T04:00Z']);
    expect(b[1]! - b[0]!).toBe(23 * 3600);
  });

  it('keeps one break a calendar day apart across the fall change: no break at the repeated hour', () => {
    const b = dayBreaks(grid('2026-10-31T12:00:00Z', '2026-11-03T12:00:00Z'), 60, 'America/New_York');
    expect(iso(b)).toEqual(['2026-11-01T04:00Z', '2026-11-02T05:00Z', '2026-11-03T05:00Z']);
    expect(b[1]! - b[0]!).toBe(25 * 3600);
  });

  it('works on the 4h and 5m grids, including a series that starts at midnight itself (a break) or after it (none)', () => {
    expect(iso(dayBreaks(grid('2026-11-01T04:00:00Z', '2026-11-03T04:00:00Z', 240), 240, 'America/New_York'))).toEqual(['2026-11-01T04:00Z', '2026-11-02T05:00Z']);
    expect(iso(dayBreaks(grid('2026-06-10T12:00:00Z', '2026-06-11T12:00:00Z', 5), 5, 'America/New_York'))).toEqual(['2026-06-11T04:00Z']);
  });

  it("puts a break on the first point it holds when the day's midnight point is missing", () => {
    const pts = grid('2026-06-10T12:00:00Z', '2026-06-11T12:00:00Z').filter((p) => p.time !== utc('2026-06-11T04:00:00Z'));
    expect(iso(dayBreaks(pts, 60, 'America/New_York'))).toEqual(['2026-06-11T05:00Z']);
  });
});

describe('open interest on the points (decision 58; the Open Interest indicator)', () => {
  it("each bar's at its end, in whole contracts; a bar seen again (REST then live) takes the later's, or keeps the earlier's when the later has none", () => {
    const pts = toChartPoints([{ ...traded(T0, 4000, 4200, 3900, 4100), openInterest: 527_250 }, quiet(T0 + 60, { openInterest: 0 })], 1, 'no', T0, T0 + 180);
    expect(pts.map((p) => p.openInterest)).toEqual([5272.5, 0, undefined]);
    const live = mergeLive(pts.slice(0, 1), { ...traded(T0, 4100, 4300, 4100, 4200), openInterest: 530_000 }, 1, 'yes');
    expect(live[0]!.openInterest).toBe(5300);
    expect(mergeLive(pts.slice(0, 1), traded(T0, 4100, 4300, 4100, 4200), 1, 'yes')[0]!.openInterest).toBe(5272.5);
  });
});

