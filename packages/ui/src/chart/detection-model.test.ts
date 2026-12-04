import { describe, expect, it } from 'vitest';
import { CANDLESTICK_RECORDING, LEVEL_RECORDING } from '@improvedbroccoli/detect';
import type { ChartPoint } from './bar-grid';
import { closedBars, detectAll, detectionStep, freshHits, hitKey, hitMarkers, NO_DETECTIONS, runningDetectors, setSwitch, switchesOf, watching, type DetectionInput, type DetectionState } from './detection-model';

const { bars } = CANDLESTICK_RECORDING;
const points: ChartPoint[] = bars.map((b) => ({ time: b.time, candle: { open: b.open, high: b.high, low: b.low, close: b.close }, volume: b.volume }));

describe("a tab's detectors on its chart", () => {
  it("keep each detector's switches, dropping one with none set and keeping each entry's place", () => {
    let list = setSwitch([], 'engulfing', 'on', true);
    expect(list).toEqual([{ kind: 'engulfing', on: true }]);
    list = setSwitch(list, 'doji', 'shown', true);
    list = setSwitch(list, 'engulfing', 'interrupt', true);
    expect(list).toEqual([{ kind: 'engulfing', on: true, interrupt: true }, { kind: 'doji', shown: true }]);
    expect(switchesOf(list, 'engulfing')).toEqual({ on: true, interrupt: true, shown: false });
    expect(switchesOf(list, 'stars')).toEqual({ on: false, interrupt: false, shown: false });
    list = setSwitch(setSwitch(list, 'engulfing', 'on', false), 'engulfing', 'interrupt', false);
    expect(list).toEqual([{ kind: 'doji', shown: true }]);
    expect(setSwitch([], 'doji', 'on', false)).toEqual([]);
  });

  it('run the detectors on or shown, in the catalog order; a tab watches (reads while hidden) only with one on', () => {
    const list = [{ kind: 'stars', shown: true as const }, { kind: 'engulfing', on: true as const }, { kind: 'hammer', interrupt: true as const }, { kind: 'later', on: true as const }];
    expect(runningDetectors(list).map((d) => d.kind)).toEqual(['engulfing', 'stars']);
    expect(watching(list)).toBe(true);
    expect(watching([{ kind: 'stars', shown: true }])).toBe(false);
    expect(watching([{ kind: 'later', on: true }])).toBe(false);
  });

  it("read only the bars whose period has ended: the forming bar isn't judged (171a)", () => {
    const last = bars[bars.length - 1]!.time;
    expect(closedBars(points, 1, last + 60).length).toBe(bars.length);
    expect(closedBars(points, 1, last + 59).length).toBe(bars.length - 1);
    expect(closedBars([...points.slice(0, 2), { time: last + 600, volume: 0 }], 1, last + 1000).length).toBe(2); // a blank slot is no bar
  });

  it('judge a 1d bar closed when its New York day ends, and a 4h bar when its own bucket does, five hours on the fall back', () => {
    const at = (time: number): ChartPoint[] => [{ time, candle: { open: 1, high: 1, low: 1, close: 1 }, volume: 1 }];
    const hour = 3600;
    // Wednesday 2026-11-25's daily point is that date at 00:00 UTC; its day ends at New York's midnight, 05:00 UTC on the 26th.
    const day = Date.UTC(2026, 10, 25) / 1000;
    expect(closedBars(at(day), 1440, day + 29 * hour - 1)).toEqual([]);
    expect(closedBars(at(day), 1440, day + 29 * hour)).toHaveLength(1);
    // 2026-11-01 is 25 hours long in New York: its last 4-hour bucket opens at 19:00 EST (00:00 UTC on the 2nd) and ends at midnight.
    const lastBucket = Date.UTC(2026, 10, 2) / 1000;
    expect(closedBars(at(lastBucket), 240, lastBucket + 5 * hour - 1)).toEqual([]);
    expect(closedBars(at(lastBucket), 240, lastBucket + 5 * hour)).toHaveLength(1);
  });

  it("announce only hits known after the last bar read; the chart's first read is history", () => {
    const list = [{ kind: 'engulfing', on: true as const }];
    const hits = detectAll(bars, list);
    expect(hits.map((h) => h.pattern.name)).toEqual(['Bullish Engulfing', 'Bearish Engulfing']);
    expect(freshHits(hits, null)).toEqual([]);
    expect(freshHits(hits, bars[100]!.time).map((h) => h.pattern.name)).toEqual(['Bearish Engulfing']);
    expect(freshHits(hits, bars[144]!.time)).toEqual([]);
  });

  it('mark every hit of a shown detector, and of one only on those announced, by time, with direction and label', () => {
    const list = [{ kind: 'engulfing', on: true as const }, { kind: 'doji', shown: true as const }];
    const hits = detectAll(bars, list);
    const bearish = hits.find((h) => h.pattern.name === 'Bearish Engulfing')!;
    expect(hitMarkers(hits, list, new Set()).map((m) => m.text)).toEqual(['D', 'DD', 'GD']);
    const marks = hitMarkers(hits, list, new Set([hitKey(bearish)]));
    expect(marks.map((m) => [m.text, m.position, m.shape, m.tone])).toEqual([
      ['BE', 'aboveBar', 'arrowDown', 'down'],
      ['D', 'aboveBar', 'circle', 'neutral'],
      ['DD', 'belowBar', 'arrowUp', 'up'],
      ['GD', 'aboveBar', 'arrowDown', 'down'],
    ]);
    expect(marks.map((m) => m.time)).toEqual([...marks.map((m) => m.time)].sort((a, b) => a - b));
  });

  it("draw a shown detector's lines over the closed bars, and none for one only on or one that draws none (step 5)", () => {
    const level = LEVEL_RECORDING.bars;
    const levelPoints: ChartPoint[] = level.map((b) => ({ time: b.time, candle: { open: b.open, high: b.high, low: b.low, close: b.close }, volume: b.volume }));
    const read = (detectors: DetectionInput['detectors'], last = level.length - 1) =>
      detectionStep(NO_DETECTIONS, { key: 'KX|1|yes', interval: 1, detectors, announce: false, points: levelPoints, readSec: level[last]!.time + 60 }).state.lines;
    const shown = read([{ kind: 'levels', shown: true }, { kind: 'doji', shown: true }]);
    expect(shown.map((l) => l.name)).toEqual(['Support', 'Resistance', 'Support', 'Resistance', 'Support', 'Resistance', 'Support', 'Resistance', 'Support', 'Resistance', 'Support', 'Resistance']);
    expect(shown.at(-1)!.to.time).toBe(level.at(-1)!.time);
    // Read with the last bar forming, the levels reach the bar before it.
    expect(read([{ kind: 'levels', shown: true }], level.length - 2).at(-1)!.to.time).toBe(level.at(-2)!.time);
    expect(read([{ kind: 'levels', on: true }])).toEqual([]);
  });
});

describe("a chart's detection, step by step (step 3's review)", () => {
  const on = [{ kind: 'engulfing', on: true as const }];
  const t = (i: number) => bars[i]!.time;
  /** The points through bar `last`, read just after it closed (`late` seconds after). */
  const readThrough = (last: number, late = 5) => ({ points: points.slice(0, last + 1), readSec: t(last) + 60 + late });
  const step = (s: DetectionState, last: number, more: Partial<DetectionInput> = {}) =>
    detectionStep(s, { key: 'KX|1|yes', interval: 1, detectors: on, announce: true, ...readThrough(last), ...more });

  it("finds nothing fresh in the chart's first read, then the hit whose bar closed since, once", () => {
    const first = step(NO_DETECTIONS, 143);
    expect(first.fresh).toEqual([]);
    expect(first.state.hits.map((h) => h.pattern.name)).toEqual(['Bullish Engulfing']);
    const next = step(first.state, 144);
    expect(next.fresh.map((h) => h.pattern.name)).toEqual(['Bearish Engulfing']);
    // The same bars read again, or the forming bar's update, announce nothing more.
    expect(step(next.state, 144, { readSec: t(144) + 80 }).fresh).toEqual([]);
    expect(step(next.state, 145).fresh).toEqual([]);
  });

  it('starts a new history for a new market, interval or view, and treats bars loaded on scroll as history', () => {
    const s = step(NO_DETECTIONS, 143).state;
    expect(step(s, 144, { key: 'KX|1|no' }).fresh).toEqual([]);
    // Older bars put in front, the newest the same: nothing fresh.
    const later = step(NO_DETECTIONS, 150).state;
    expect(detectionStep(later, { key: 'KX|1|yes', interval: 1, detectors: on, announce: true, points: points.slice(0, 151), readSec: t(150) + 65 }).fresh).toEqual([]);
  });

  it('announces nothing for a bar that closed more than a period before its read: bars read after a gap are history', () => {
    const s = step(NO_DETECTIONS, 100).state;
    // Bars 101 to 150 read at once, ten minutes after 150 closed: the bearish engulfing at 144 is older than a period, not announced.
    expect(step(s, 150, { readSec: t(150) + 600 }).fresh).toEqual([]);
    // Read in time, the same bars announce it.
    expect(step(s, 144).fresh.map((h) => h.pattern.name)).toEqual(['Bearish Engulfing']);
  });

  it("judges a change of switches as of the last read, so a bar that closed since is announced by the next read, not swallowed", () => {
    const s = step(NO_DETECTIONS, 143).state;
    // Bar 144 is in the points (forming at the read), and closes; a switch flips before the next read: judged as of the read, 144 isn't closed.
    const points144 = points.slice(0, 145);
    const toggled = detectionStep(s, { key: 'KX|1|yes', interval: 1, detectors: [...on, { kind: 'doji', shown: true }], announce: false, points: points144, readSec: t(144) + 30 });
    expect(toggled.fresh).toEqual([]);
    expect(toggled.state.after).toBe(t(143));
    const next = detectionStep(toggled.state, { key: 'KX|1|yes', interval: 1, detectors: [...on, { kind: 'doji', shown: true }], announce: true, points: points144, readSec: t(144) + 65 });
    expect(next.fresh.map((h) => h.pattern.name)).toEqual(['Bearish Engulfing']);
  });

  it('announces only for a detector on Auto', () => {
    const s = detectionStep(NO_DETECTIONS, { key: 'KX|1|yes', interval: 1, detectors: [{ kind: 'engulfing', shown: true }], announce: true, ...readThrough(143) }).state;
    expect(detectionStep(s, { key: 'KX|1|yes', interval: 1, detectors: [{ kind: 'engulfing', shown: true }], announce: true, ...readThrough(144) }).fresh).toEqual([]);
  });
});
