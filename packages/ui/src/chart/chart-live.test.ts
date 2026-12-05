import type { Bar, OwnerFill } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { appliedRangeOff, fillMarkers, fitStep, logicalOf, NOT_FITTED, tailFrom } from './candle-model';
import { barsOfPush, barsSpec, watchBars } from './chart-live';
import type { LiveListener, LiveSpec } from '../request-client';

const bar = (time: number) => ({ time }) as Bar;

describe('the live bars', () => {
  it('subscribes with bars and the interval, hands finished bars before the forming one, and stops', () => {
    let spec: LiveSpec | undefined;
    let listener: LiveListener | undefined;
    let ended = 0;
    const got: number[][] = [];
    let resets = 0;
    const stop = watchBars({ live: (s, l) => ((spec = s), (listener = l), () => void ended++) }, 'KX-1', 15, { onBars: (b) => got.push(b.map((x) => x.time)), onReset: () => void resets++ });
    expect(spec).toEqual(barsSpec('KX-1', 15));
    expect(spec).toMatchObject({ bars: true, periodMinutes: 15, book: false });
    listener!({ kind: 'push', message: { type: 'live', id: 1, ticker: 'KX-1', finished: [bar(1), bar(2)], bar: bar(3) } });
    listener!({ kind: 'push', message: { type: 'live', id: 1, ticker: 'KX-1' } });
    listener!({ kind: 'reset' });
    expect(got).toEqual([[1, 2, 3]]);
    expect(resets).toBe(1);
    stop();
    stop();
    listener!({ kind: 'push', message: { type: 'live', id: 1, ticker: 'KX-1', bar: bar(9) } });
    expect(got).toHaveLength(1);
    expect(ended).toBe(1);
    expect(barsOfPush({ type: 'live', id: 1, ticker: 'KX-1', bar: null })).toEqual([]);
  });
});

describe('the fit', () => {
  it('fits once when the REST bars land, never on an empty series, and not again for live bars', () => {
    expect(fitStep(NOT_FITTED, 'rest', 0).fit).toBe(false);
    const landed = fitStep(NOT_FITTED, 'rest', 5);
    expect(landed.fit).toBe(true);
    expect(fitStep(landed.state, 'live', 6).fit).toBe(false);
    expect(fitStep(landed.state, 'timeout', 6).fit).toBe(false);
  });

  it('fits what it holds after a timeout or a failure, or on the first live bar when it holds nothing', () => {
    expect(fitStep(NOT_FITTED, 'live', 1).fit).toBe(false);
    expect(fitStep(NOT_FITTED, 'timeout', 1).fit).toBe(true);
    const failed = fitStep(NOT_FITTED, 'rest-failed', 0);
    expect(failed.fit).toBe(false);
    expect(fitStep(failed.state, 'live', 1).fit).toBe(true);
  });

  it('calls the applied range off when it is more than a bar from the data', () => {
    expect(appliedRangeOff({ from: 0, to: 103 }, 100, 4)).toBe(false);
    expect(appliedRangeOff({ from: 0.5, to: 99 }, 100, 4)).toBe(false);
    expect(appliedRangeOff({ from: 40, to: 103 }, 100, 4)).toBe(true);
    expect(appliedRangeOff({ from: 0, to: 60 }, 100, 4)).toBe(true);
    // More points than a first view shows: its first is the 400th from the newest.
    expect([appliedRangeOff({ from: 200, to: 603 }, 600, 4), appliedRangeOff({ from: 0, to: 603 }, 600, 4)]).toEqual([false, true]);
    expect(appliedRangeOff(null, 100, 4)).toBe(false);
  });
});

describe('points and fills', () => {
  const pts = (...times: number[]) => times.map((time) => ({ time, volume: 0 }));
  it('updates only the tail when only the tail changed', () => {
    expect(tailFrom(pts(60, 120), pts(60, 120, 180), 'yes', 'yes')).toBe(1);
    expect(tailFrom(pts(60, 120, 180), pts(60, 180, 240), 'yes', 'yes')).toBeNull();
    expect(tailFrom(pts(60, 120), pts(60), 'yes', 'yes')).toBeNull();
  });

  it('sets everything again when the view changed, even with the same times', () => {
    expect(tailFrom(pts(60, 120, 180), pts(60, 120, 180), 'yes', 'yes')).toBe(2);
    expect(tailFrom(pts(60, 120, 180), pts(60, 120, 180), 'yes', 'no')).toBeNull();
    expect(tailFrom(pts(60, 120), pts(60, 120, 180), 'no', 'yes')).toBeNull();
  });

  it('puts a time on the grid, past the newest point too', () => {
    expect(logicalOf(pts(0, 60, 120), 90, 60)).toBe(1.5);
    expect(logicalOf(pts(0, 60, 120), 300, 60)).toBe(5);
    expect(logicalOf([], 5, 60)).toBeNull();
  });

  it('marks a fill on its slot at its price in the viewed side, and drops one outside the points', () => {
    const fill = (ts: number, side: 'yes' | 'no', action: 'buy' | 'sell'): OwnerFill => ({ ts, side, action, price: 4000, count: 250 });
    const points = pts(0, 60, 120);
    const marks = fillMarkers([fill(-90, 'yes', 'buy'), fill(70, 'yes', 'buy'), fill(100, 'no', 'buy'), fill(500, 'yes', 'sell')], 'yes', points, 1);
    expect(marks).toEqual([
      { time: 60, position: 'atPriceMiddle', price: 40, shape: 'arrowUp', tone: 'up', text: '2.5 @ 40' },
      { time: 60, position: 'atPriceMiddle', price: 60, shape: 'arrowDown', tone: 'down', text: '2.5 @ 60' },
    ]);
    // the NO view turns the same fills round: the price is 100 minus, and buying NO is the up arrow
    expect(fillMarkers([fill(100, 'no', 'buy')], 'no', points, 1)).toEqual([{ time: 60, position: 'atPriceMiddle', price: 40, shape: 'arrowUp', tone: 'up', text: '2.5 @ 40' }]);
  });
});
