import { describe, expect, it } from 'vitest';
import type { ChartPoint } from './bar-grid';
import { createChartSync, crosshairOn, instantOf, instrumentKey, logicalAtTime, pointTimeOf, timeAtLogical, type CrosshairAt, type InstantRange } from './chart-sync';

const at = (iso: string) => Date.parse(iso) / 1000;

describe('the instants a chart point stands for (decision 60, 195a)', () => {
  it('is the point time itself below 1d', () => {
    expect(instantOf(at('2026-12-04T10:37:00Z'), 1)).toBe(at('2026-12-04T10:37:00Z'));
    expect(pointTimeOf(at('2026-12-04T10:37:00Z'), 240)).toBe(at('2026-12-04T10:37:00Z'));
  });

  it("is a daily point's New York midnight, in winter, in summer and across a 23-hour day, and back", () => {
    expect(instantOf(at('2026-12-04T00:00:00Z'), 1440)).toBe(at('2026-12-04T05:00:00Z'));
    expect(instantOf(at('2026-07-04T00:00:00Z'), 1440)).toBe(at('2026-07-04T04:00:00Z'));
    // 8 March 2026, New York's clocks go forward: the day is 23 hours, so half of it is 11.5 hours.
    expect(instantOf(at('2026-03-08T12:00:00Z'), 1440)).toBe(at('2026-03-08T05:00:00Z') + 11.5 * 3600);
    for (const t of [at('2026-12-04T00:00:00Z'), at('2026-07-04T06:00:00Z'), at('2026-03-08T12:00:00Z')]) expect(pointTimeOf(instantOf(t, 1440), 1440)).toBeCloseTo(t, 6);
  });
});

describe('the logical index and the point time, both ways', () => {
  // Minutes 0, 1 and 2, then a jump to minute 4.
  const points = [0, 60, 120, 240].map((time) => ({ time }));

  it('runs along the points in proportion, and at the interval beyond either end', () => {
    expect([1.5, 2.5, 0, 3].map((l) => timeAtLogical(points, l, 1))).toEqual([90, 180, 0, 240]);
    expect(timeAtLogical(points, -2, 1)).toBe(-120);
    expect(timeAtLogical(points, 5, 1)).toBe(360);
    expect(timeAtLogical([], 1, 1)).toBeNull();
  });

  it('comes back to the same logical index', () => {
    for (const l of [-2, 0, 0.25, 1.5, 2.5, 3, 5]) expect(logicalAtTime(points, timeAtLogical(points, l, 1)!, 1)).toBeCloseTo(l, 9);
    expect(logicalAtTime([], 60, 1)).toBeNull();
  });
});

describe("where a chart shows another's crosshair", () => {
  const hour = (h: number, close?: number): ChartPoint => ({ time: at(`2026-12-04T${String(h).padStart(2, '0')}:00:00Z`), volume: 0, ...(close === undefined ? {} : { candle: { open: close, high: close, low: close, close } }) });
  // A 1h chart: 10:00 closed at 101, 11:00 quiet, 12:00 closed at 103.
  const points = [hour(10, 101), hour(11), hour(12, 103)];
  const mine = instrumentKey('KXCOINPERP', 'yes');
  const from = (iso: string, instrument: string): CrosshairAt => ({ instant: at(iso), price: 99.5, instrument });

  it('is on the bar holding the instant, at the same price on the same instrument and view', () => {
    expect(crosshairOn(points, from('2026-12-04T10:37:00Z', mine), 60, mine)).toEqual({ time: at('2026-12-04T10:00:00Z'), price: 99.5 });
  });

  it("is at the bar's close on another instrument or view, a quiet slot's the last close before it", () => {
    expect(crosshairOn(points, from('2026-12-04T12:05:00Z', instrumentKey('KXCOINPERP', 'no')), 60, mine)).toEqual({ time: at('2026-12-04T12:00:00Z'), price: 103 });
    expect(crosshairOn(points, from('2026-12-04T11:37:00Z', 'KXSHAREPERP:yes'), 60, mine)).toEqual({ time: at('2026-12-04T11:00:00Z'), price: 101 });
  });

  it('is at the bar\'s close on the same instrument too when pointed at in an indicator\'s pane (no price)', () => {
    expect(crosshairOn(points, { ...from('2026-12-04T12:05:00Z', mine), price: null }, 60, mine)).toEqual({ time: at('2026-12-04T12:00:00Z'), price: 103 });
  });

  it('is none outside the points, or with no close at or before', () => {
    expect(crosshairOn(points, from('2026-12-04T09:59:00Z', mine), 60, mine)).toBeNull();
    expect(crosshairOn(points, from('2026-12-04T13:30:00Z', mine), 60, mine)).toBeNull();
    expect(crosshairOn([hour(10), hour(11, 102)], from('2026-12-04T10:30:00Z', 'KXSHAREPERP:yes'), 60, mine)).toBeNull();
  });
});

describe('the hub', () => {
  const member = () => {
    const seen: { crosshair: (CrosshairAt | null)[]; range: InstantRange[] } = { crosshair: [], range: [] };
    return { seen, m: { crosshair: (a: CrosshairAt | null) => seen.crosshair.push(a), range: (r: InstantRange) => seen.range.push(r) } };
  };
  const point: CrosshairAt = { instant: 100, price: 1, instrument: 'X:yes' };

  it('tells every other chart only while its switch is on; the crosshair switched off clears them all', () => {
    const hub = createChartSync();
    const [a, b, c] = [member(), member(), member()];
    hub.join('a', a.m);
    hub.join('b', b.m);
    hub.join('c', c.m);
    hub.crosshair('a', point);
    hub.range('a', { from: 1, to: 2 });
    expect([b.seen, c.seen]).toEqual([{ crosshair: [], range: [] }, { crosshair: [], range: [] }]);

    hub.set({ crosshair: true, range: false });
    hub.crosshair('a', point);
    hub.range('a', { from: 1, to: 2 });
    expect([a.seen.crosshair, b.seen.crosshair, c.seen.crosshair, b.seen.range]).toEqual([[], [point], [point], []]);

    hub.set({ crosshair: false, range: true });
    hub.range('b', { from: 1, to: 2 });
    expect([a.seen.crosshair, b.seen.crosshair, a.seen.range, b.seen.range, c.seen.range]).toEqual([[null], [point, null], [{ from: 1, to: 2 }], [], [{ from: 1, to: 2 }]]);
  });

  it('tells a chart no more once it leaves; an old leaving lets no newer join go', () => {
    const hub = createChartSync();
    hub.set({ crosshair: true, range: true });
    const [a, b, b2] = [member(), member(), member()];
    hub.join('a', a.m);
    const leave = hub.join('b', b.m);
    leave();
    hub.crosshair('a', point);
    expect(b.seen.crosshair).toEqual([]);
    const leaveOld = hub.join('b', b.m);
    hub.join('b', b2.m);
    leaveOld();
    hub.crosshair('a', null);
    expect([b.seen.crosshair, b2.seen.crosshair]).toEqual([[], [null]]);
  });
});
