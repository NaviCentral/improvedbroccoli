import type { Bar, ChartInterval } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { mergeLive, toChartPoints } from './bar-grid';
import { quoteLine, quotePointAt } from './quote-lines';

const utc = (s: string): number => Date.parse(s) / 1000;
const T0 = utc('2026-06-10T14:00:00Z');

/** A bar with the closing YES bid and ask given ($0.0001 units; null is a side that is none in the bar) and a trade at 50¢. */
function quoted(time: number, bid: number | null, ask: number | null): Bar {
  const side = (close: number | null) => ({ open: close, high: close, low: close, close });
  return { time, open: 5000, high: 5000, low: 5000, close: 5000, previous: null, volume: 100, bid: side(bid), ask: side(ask), openInterest: 0 };
}

/** 1-minute bars from T0: a $0 bid, an ask of $1 and of $0 and an absent side are empty sides; T0 + 120 is a quiet slot (no bar). */
const BARS = [quoted(T0, 4000, 4400), quoted(T0 + 60, 0, 4500), quoted(T0 + 180, 4100, 10_000), quoted(T0 + 240, 4200, null), quoted(T0 + 300, null, 0)];
const TIMES = [0, 60, 120, 180, 240, 300].map((s) => T0 + s);
const lines = (view: 'yes' | 'no', bars: Bar[] = BARS, interval: ChartInterval = 1, from = T0, to = T0 + 360) => {
  const points = toChartPoints(bars, interval, view, from, to);
  return { points, bid: quoteLine(points, 'bid'), ask: quoteLine(points, 'ask') };
};

describe('the bid and the ask as two lines on the candles\' grid', () => {
  it('YES: each bar\'s closing bid and ask in percent; a quiet slot carries the bar\'s before it, an empty side is whitespace and the line stops before it', () => {
    const { bid, ask } = lines('yes');
    // The quiet slot (TIMES[2]) follows a bar with no bid, so the bid is a gap there too; the ask carries 45% across it.
    expect(bid).toEqual([{ time: TIMES[0], value: 40, gapAfter: true }, { time: TIMES[1] }, { time: TIMES[2] }, { time: TIMES[3], value: 41 }, { time: TIMES[4], value: 42, gapAfter: true }, { time: TIMES[5] }]);
    expect(ask).toEqual([{ time: TIMES[0], value: 44 }, { time: TIMES[1], value: 45 }, { time: TIMES[2], value: 45, gapAfter: true }, { time: TIMES[3] }, { time: TIMES[4] }, { time: TIMES[5] }]);
  });

  it('NO: the bid is 100% less YES\'s ask and the ask 100% less YES\'s bid; an empty side is never mirrored into a price', () => {
    const { bid, ask } = lines('no');
    expect(bid).toEqual([{ time: TIMES[0], value: 56 }, { time: TIMES[1], value: 55 }, { time: TIMES[2], value: 55, gapAfter: true }, { time: TIMES[3] }, { time: TIMES[4] }, { time: TIMES[5] }]);
    expect(ask).toEqual([{ time: TIMES[0], value: 60, gapAfter: true }, { time: TIMES[1] }, { time: TIMES[2] }, { time: TIMES[3], value: 59 }, { time: TIMES[4], value: 58, gapAfter: true }, { time: TIMES[5] }]);
    for (const p of [...bid, ...ask]) expect(p.value === undefined || (p.value > 0 && p.value < 100)).toBe(true);
  });

  it('has the candles\' times on every interval, and a bar with quotes but no trade has its lines and no candle', () => {
    for (const interval of [1, 5, 15, 60, 240, 1440] as ChartInterval[]) {
      const { points, bid, ask } = lines('yes', BARS, interval, T0 - 3 * 86_400, T0 + 86_400);
      expect(bid.map((p) => p.time)).toEqual(points.map((p) => p.time));
      expect(ask.map((p) => p.time)).toEqual(points.map((p) => p.time));
    }
    const untraded: Bar = { ...quoted(T0, 4000, 4400), open: null, high: null, low: null, close: null };
    const { points, bid } = lines('yes', [untraded], 1, T0, T0 + 60);
    expect(points[0]!.candle).toBeUndefined();
    expect(bid).toEqual([{ time: T0, value: 40 }]);
  });

  it('on the daily grid sits at the New York date, 24 hours apart across the spring clock change', () => {
    const bars = [quoted(utc('2026-03-07T05:00:00Z'), 4000, 4400), quoted(utc('2026-03-08T04:00:00Z'), 4100, 4500), quoted(utc('2026-03-09T04:00:00Z'), 4200, 4600)];
    const { bid, ask } = lines('yes', bars, 1440, utc('2026-03-07T05:00:00Z'), utc('2026-03-10T04:00:00Z'));
    const days = [7, 8, 9].map((d) => Date.UTC(2026, 2, d) / 1000);
    expect(bid).toEqual(days.map((time, i) => ({ time, value: 40 + i })));
    expect(ask).toEqual(days.map((time, i) => ({ time, value: 44 + i })));
  });

  it('a live bar\'s quotes replace its slot\'s, an emptied side included, and a new slot after a quiet one carries the line across it', () => {
    const held = toChartPoints([quoted(T0, 4000, 4400)], 1, 'yes', T0, T0 + 60);
    const emptied = mergeLive(held, quoted(T0, 4100, 10_000), 1, 'yes');
    expect(quoteLine(emptied, 'bid')).toEqual([{ time: T0, value: 41 }]);
    expect(quoteLine(emptied, 'ask')).toEqual([{ time: T0 }]);
    const later = mergeLive(emptied, quoted(T0 + 120, 4300, 4700), 1, 'yes');
    expect(quoteLine(later, 'bid')).toEqual([{ time: T0, value: 41 }, { time: T0 + 60, value: 41 }, { time: T0 + 120, value: 43 }]);
    expect(quoteLine(later, 'ask')).toEqual([{ time: T0 }, { time: T0 + 60 }, { time: T0 + 120, value: 47 }]);
  });

  it('carries each side across quiet slots from the first bar on, and stops at a bar with the side empty, one with nothing to show included', () => {
    // T0 quiet (before any bar), a bar, two quiet slots, a bar with no ask, a quiet slot, a bar with no trade and an empty book, a quiet slot.
    const emptyBook: Bar = { ...quoted(T0 + 360, 0, 0), open: null, high: null, low: null, close: null, volume: 0 };
    const { points, bid, ask } = lines('yes', [quoted(T0 + 60, 4000, 4400), quoted(T0 + 240, 4100, 10_000), emptyBook], 1, T0, T0 + 480);
    expect(bid.map((q) => q.value ?? null)).toEqual([null, 40, 40, 40, 41, 41, null, null]);
    expect(ask.map((q) => q.value ?? null)).toEqual([null, 44, 44, 44, null, null, null, null]);
    expect(ask[3]).toEqual({ time: T0 + 180, value: 44, gapAfter: true });
    expect(bid[5]).toEqual({ time: T0 + 300, value: 41, gapAfter: true });
    // One point at a time (as the views' tail updates read them), in any order, is the same line.
    for (const side of ['bid', 'ask'] as const) {
      const line = quoteLine(points, side);
      for (const i of [7, 2, 3, 4, 0, 5, 6, 1]) expect(quotePointAt(points, i, side), `${side} ${i}`).toEqual(line[i]);
    }
  });
});
