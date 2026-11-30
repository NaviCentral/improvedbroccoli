import type { EventHistoryMarket } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { applyPush, buildProbabilityChart, liveColumn, seriesColors, slotEnd, type LiveMid, type ProbabilityChartKind } from './probability-history-model';

const hour = 3600;
/** A time in the middle of the slot that ends at 10 * hour. */
const NOW = 9.5 * hour;

const market = (ticker: string, mids: (number | null)[], firstEnd = 7 * hour): EventHistoryMarket => ({
  ticker,
  points: mids.map((mid, i) => ({ ts: firstEnd + i * hour, mid })),
});
const live = (ticker: string, mid: number | null, label = ticker): LiveMid => ({ ticker, label, mid });

const build = (kind: ProbabilityChartKind, history: EventHistoryMarket[], liveMids: LiveMid[], nowSec = NOW, held?: Map<string, number>) =>
  buildProbabilityChart({ kind, history, live: liveMids, periodMinutes: 60, nowSec, held });

const values = (data: ReturnType<typeof build>, ticker: string) => data.series.find((s) => s.ticker === ticker)!.points.map((p) => p.value);

describe('the live point', () => {
  it('is at the end of the current slot', () => {
    expect(slotEnd(NOW, 60)).toBe(10 * hour);
    expect(slotEnd(10 * hour, 60)).toBe(11 * hour); // on the boundary, the next slot has begun
    expect(slotEnd(125, 1)).toBe(180);
  });

  it('is added after history that ends before the current slot', () => {
    const data = build('lines', [market('A', [0.2, 0.3])], [live('A', 0.4)]); // history ends at 8 * hour
    expect(data.times).toEqual([7 * hour, 8 * hour, 10 * hour]);
    expect(values(data, 'A')).toEqual([0.2, 0.3, 0.4]);
  });

  it('replaces the last history point when it is the same slot', () => {
    const data = build('lines', [market('A', [0.2, 0.3, 0.35])], [live('A', 0.4)]); // the last ends at 9 * hour: the slot before
    expect(data.times.at(-1)).toBe(10 * hour);
    const same = build('lines', [market('A', [0.2, 0.3, 0.35, 0.36])], [live('A', 0.4)]); // the last ends at 10 * hour
    expect(same.times).toEqual([7 * hour, 8 * hour, 9 * hour, 10 * hour]);
    expect(values(same, 'A')).toEqual([0.2, 0.3, 0.35, 0.4]);
  });

  it("keeps the bar's mid when the live mid is null in the same slot", () => {
    const data = build('lines', [market('A', [0.2, 0.3, 0.35, 0.36])], [live('A', null)]);
    expect(values(data, 'A').at(-1)).toBe(0.36);
  });

  it("is put on the history's newest point when that is past the local slot, replacing its mid, and never before any series' last", () => {
    const data = build('lines', [market('A', [0.2, 0.3, 0.35, 0.36, 0.5])], [live('A', 0.9)]); // history reaches 11 * hour, the slot ends at 10
    expect(data.liveTime).toBe(11 * hour);
    expect(data.times.at(-1)).toBe(11 * hour);
    expect(values(data, 'A')).toEqual([0.2, 0.3, 0.35, 0.36, 0.9]);
    const nullMid = build('lines', [market('A', [0.2, 0.3, 0.35, 0.36, 0.5])], [live('A', null)]);
    expect(values(nullMid, 'A').at(-1)).toBe(0.5); // no mid at all: the bar's own stays
    // One market ahead pulls the live time past the others, which get their live point there too.
    const mixed = build('lines', [market('A', [0.2, 0.3, 0.35, 0.36, 0.5]), market('B', [0.4, 0.4])], [live('A', 0.9), live('B', 0.6)]);
    expect(mixed.liveTime).toBe(11 * hour);
    expect(values(mixed, 'B').at(-1)).toBe(0.6);
    for (const x of mixed.series) expect(x.points.at(-1)!.time).toBe(mixed.liveTime);
  });

  it("keeps the market's last value when it has no live mid, so a line has no gap there", () => {
    const data = build('lines', [market('A', [0.2, 0.3])], [live('A', null)]);
    expect(values(data, 'A')).toEqual([0.2, 0.3, 0.3]);
    expect(data.series[0]!.points.at(-1)!.missing).toBe(false);
  });

  it("keeps the last live mid in preference to the history's when the live mid is null", () => {
    const data = build('lines', [market('A', [0.2, 0.3])], [live('A', null)], NOW, new Map([['A', 0.45]]));
    expect(values(data, 'A')).toEqual([0.2, 0.3, 0.45]);
  });

  it('is missing only when the market has never had a mid', () => {
    const data = build('lines', [market('A', [0.2, 0.3]), market('B', [null, null])], [live('A', 0.3), live('B', null)]);
    expect(data.series[1]!.points.at(-1)).toMatchObject({ value: null, missing: true });
  });

  it('keeps a stacked chart whole when a live mid is null: the total does not drop', () => {
    const history = [market('A', [0.2, 0.2]), market('B', [0.5, 0.5]), market('C', [0.4, 0.4])];
    const flicker = build('stacked', history, [live('A', 0.2), live('B', null), live('C', 0.4)]);
    expect(values(flicker, 'C').at(-1)).toBe(1.1);
    expect(values(flicker, 'B').at(-1)).toBe(0.7);
  });

  it('uses the last live mid for a null one in a stack', () => {
    const history = [market('A', [0.2, 0.2]), market('B', [0.5, 0.5])];
    const nulls = build('stacked', history, [live('A', 0.3), live('B', null)], NOW, new Map([['B', 0.4]]));
    expect(values(nulls, 'B').at(-1)).toBeCloseTo(0.7);
  });
});

describe('the order of the series', () => {
  it("follows the live markets' order, not the history's, with a market only the history has after them", () => {
    const history = [market('A', [0.2, 0.3]), market('B', [0.3, 0.3]), market('H', [0.1, 0.1])];
    const data = build('lines', history, [live('B', 0.3, 'Bee'), live('A', 0.3, 'Ay')]);
    expect(data.series.map((s) => [s.ticker, s.label])).toEqual([['B', 'Bee'], ['A', 'Ay'], ['H', 'H']]);
  });

  it('puts a market only the live feed has in its place in the live order', () => {
    const data = build('lines', [market('A', [0.2, 0.3])], [live('B', 0.1, 'Bee'), live('A', 0.3, 'Ay')]);
    expect(data.series.map((s) => [s.ticker, s.label])).toEqual([['B', 'Bee'], ['A', 'Ay']]);
    expect(values(data, 'B')).toEqual([null, null, 0.1]);
  });

  it('stacks in the live order', () => {
    const data = build('stacked', [market('A', [0.2]), market('B', [0.5])], [live('B', 0.5), live('A', 0.2)]);
    expect(values(data, 'B')).toEqual([0.5, 0.5]);
    expect(values(data, 'A')).toEqual([0.7, 0.7]);
  });
});

describe('a push', () => {
  const history = [market('A', [0.2, 0.3]), market('B', [0.5, 0.4])];
  const base = [live('A', 0.3), live('B', 0.4)];

  it('is worked out as just the last point of each series, the same as a full build would have it', () => {
    for (const kind of ['stacked', 'lines'] as const) {
      const data = build(kind, history, base);
      const next = [live('A', 0.35), live('B', 0.45)];
      const column = liveColumn(data, next)!;
      const full = build(kind, history, next);
      expect(column.time).toBe(data.liveTime);
      expect(column.points.map((p) => p.value)).toEqual(full.series.map((x) => x.points.at(-1)!.value));
    }
  });

  it('keeps the stack whole through a null mid, using the last one', () => {
    const data = build('stacked', history, base);
    const column = liveColumn(data, [live('A', 0.35), live('B', null)])!;
    expect(column.points.map((p) => p.value)).toEqual([0.35, 0.75]); // B stays at 0.4
    expect(column.points[1]!.missing).toBe(false);
    expect(column.maxValue).toBe(1);
    const held = liveColumn(data, [live('A', 0.35), live('B', null)], new Map([['B', 0.6]]))!;
    expect(held.points.map((p) => p.value)).toEqual([0.35, 0.95]);
  });

  it('keeps a line through a null mid, using the last one', () => {
    const data = build('lines', history, base);
    const column = liveColumn(data, [live('A', null), live('B', 0.5)])!;
    expect(column.points.map((p) => p.value)).toEqual([0.3, 0.5]);
  });

  it('is not possible when a live market is not in the data, or there is no data', () => {
    const data = build('lines', history, base);
    expect(liveColumn(data, [...base, live('Z', 0.1)])).toBeNull();
    expect(liveColumn(build('lines', [], []), [])).toBeNull();
  });

  it('follows the live mid on a history that runs past the local slot, at that latest time', () => {
    const ahead = build('lines', [market('A', [0.2, 0.3, 0.35, 0.36, 0.5])], [live('A', 0.9)]); // history reaches 11 * hour
    const column = liveColumn(ahead, [live('A', 0.7)])!;
    expect(column.time).toBe(11 * hour);
    expect(column.points.map((p) => p.value)).toEqual([0.7]);
    expect(column.time).toBeGreaterThanOrEqual(ahead.series[0]!.points.at(-1)!.time);
  });
});

describe('what a push comes to', () => {
  const history = [market('A', [0.2, 0.3]), market('B', [0.5, 0.4])];
  const input = (live: LiveMid[], h = history) => ({ kind: 'lines' as const, history: h, live, periodMinutes: 60 as const, nowSec: NOW });

  it('keeps the data, and moves it by the column, when the data can take the mids as its last point', () => {
    const data = build('lines', history, [live('A', 0.3), live('B', 0.4)]);
    const pushed = applyPush(data, input([live('A', 0.35), live('B', 0.45)]));
    expect(pushed.data).toBe(data);
    expect(pushed.column?.points.map((p) => p.value)).toEqual([0.35, 0.45]);
  });

  it('builds the data again from the mids when the data cannot take them, rather than leaving the old ones drawn', () => {
    const data = build('lines', history, [live('A', 0.3), live('B', 0.4)]);
    const pushed = applyPush(data, input([live('A', 0.35), live('B', 0.45), live('Z', 0.1)]));
    expect(pushed.column).toBeNull();
    expect(pushed.data).not.toBe(data);
    expect(pushed.data.series.map((x) => x.ticker)).toEqual(['A', 'B', 'Z']);
    expect(pushed.data.series.map((x) => x.points.at(-1)!.value)).toEqual([0.35, 0.45, 0.1]);
  });

  it('does not build again on a history that runs past the local slot: the live mid moves its newest point in place', () => {
    const ahead = [market('A', [0.2, 0.3, 0.35, 0.36, 0.5])]; // reaches 11 * hour, past the slot ending at 10 * hour
    const data = build('lines', ahead, [live('A', 0.9)]);
    const pushed = applyPush(data, input([live('A', 0.8)], ahead));
    expect(pushed.data).toBe(data);
    expect(pushed.column?.time).toBe(11 * hour);
    expect(pushed.column?.points.map((p) => p.value)).toEqual([0.8]);
  });

  it('keeps data with nothing to draw as it is', () => {
    const data = build('lines', [], []);
    expect(applyPush(data, input([live('A', 0.5)], []))).toEqual({ data, column: null });
    expect(applyPush(data, input([live('A', 0.5)], [])).data).toBe(data);
  });
});

describe('the cleaned history', () => {
  it('is worked out once per history array, however many pushes are built on it', () => {
    const points = [{ ts: 8 * hour, mid: 0.3 }, { ts: 7 * hour, mid: 0.2 }];
    let reads = 0;
    const counted = new Proxy(points, { get: (target, key, receiver) => (key === Symbol.iterator && (reads += 1), Reflect.get(target, key, receiver)) });
    const history: EventHistoryMarket[] = [{ ticker: 'A', points: counted }];
    build('lines', history, [live('A', 0.4)]);
    build('lines', history, [live('A', 0.5)]);
    build('lines', history, [live('A', 0.6)]);
    expect(reads).toBe(1);
    build('lines', [...history], [live('A', 0.6)]); // a new read of the history is a new array
    expect(reads).toBe(2);
  });
});

describe('lines', () => {
  it("keep each market's own mid at every time", () => {
    const data = build('lines', [market('A', [0.2, 0.3]), market('B', [0.5, null])], [live('A', 0.35), live('B', 0.45)]);
    expect(values(data, 'A')).toEqual([0.2, 0.3, 0.35]);
    expect(values(data, 'B')).toEqual([0.5, null, 0.45]);
    expect(data.series[1]!.points.map((p) => p.missing)).toEqual([false, true, false]);
    expect(data.series[1]!.points.map((p) => p.mid)).toEqual([0.5, null, 0.45]);
    expect(data.maxValue).toBe(0.5);
  });
});

describe('stacked', () => {
  it('gives each series the running total up to and including its market, so the top is the sum of the mids', () => {
    const data = build('stacked', [market('A', [0.2, 0.3]), market('B', [0.5, 0.4]), market('C', [0.4, 0.4])], [live('A', 0.3), live('B', 0.4), live('C', 0.4)]);
    expect(values(data, 'A')).toEqual([0.2, 0.3, 0.3]);
    expect(values(data, 'B')).toEqual([0.7, 0.7, 0.7]);
    expect(values(data, 'C')).toEqual([1.1, 1.1, 1.1]); // an overround of 10 points
    expect(data.maxValue).toBe(1.1);
  });

  it('counts a missing mid as 0 and flags it, without breaking the stack above it', () => {
    const data = build('stacked', [market('A', [0.2, null]), market('B', [0.5, 0.5])], [live('A', 0.2), live('B', 0.5)]);
    expect(values(data, 'A')).toEqual([0.2, 0, 0.2]);
    expect(values(data, 'B')).toEqual([0.7, 0.5, 0.7]);
    expect(data.series[0]!.points.map((p) => p.missing)).toEqual([false, true, false]);
    expect(data.series[1]!.points.some((p) => p.missing)).toBe(false);
  });

  it('keeps the axis to at least 100% when the sum is lower', () => {
    expect(build('stacked', [market('A', [0.2])], [live('A', 0.2)]).maxValue).toBe(1);
  });
});

describe('times', () => {
  it('are ascending with no duplicates, even from unordered or repeated points', () => {
    const messy: EventHistoryMarket = { ticker: 'A', points: [{ ts: 8 * hour, mid: 0.3 }, { ts: 7 * hour, mid: 0.2 }, { ts: 8 * hour, mid: 0.4 }] };
    const data = build('lines', [messy], [live('A', 0.5)]);
    expect(data.times).toEqual([7 * hour, 8 * hour, 10 * hour]);
    expect(values(data, 'A')).toEqual([0.2, 0.4, 0.5]); // the last of a repeated time wins
  });

  it("are the union of the markets', with a market carried forward over a time it lacks", () => {
    const a = market('A', [0.2, 0.3, 0.4], 7 * hour);
    const b = market('B', [0.6], 8 * hour);
    const data = build('lines', [a, b], [live('A', 0.4), live('B', 0.6)]);
    expect(data.times).toEqual([7 * hour, 8 * hour, 9 * hour, 10 * hour]);
    expect(values(data, 'B')).toEqual([null, 0.6, 0.6, 0.6]);
    expect(values(data, 'A')).toEqual([0.2, 0.3, 0.4, 0.4]);
  });
});

describe('no history', () => {
  it('is empty with no market, or no point in any', () => {
    expect(build('stacked', [], [live('A', 0.5)]).empty).toBe(true);
    expect(build('lines', [{ ticker: 'A', points: [] }], [live('A', 0.5)]).empty).toBe(true);
    expect(build('lines', [market('A', [0.2])], [live('A', 0.5)]).empty).toBe(false);
  });
});

describe('the series colours', () => {
  it('are one valid colour each, and differ for neighbours', () => {
    const colors = seriesColors(12);
    expect(colors).toHaveLength(12);
    expect(colors.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
    expect(new Set(colors).size).toBe(12);
  });
});
