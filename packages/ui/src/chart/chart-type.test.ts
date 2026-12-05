import { describe, expect, it } from 'vitest';
import type { ChartPoint } from './bar-grid';
import { baselineLevel, candleStyle, CHART_TYPE_MENU, displayData } from './chart-type';

const c = { up: 'U', down: 'D', accent: 'A' };
const bar = (time: number, open: number, high: number, low: number, close: number): ChartPoint => ({ time, candle: { open, high, low, close }, volume: 1 });
const points: ChartPoint[] = [bar(0, 10, 12, 9, 11), { time: 60, volume: 0 }, bar(120, 11, 13, 10, 10), bar(180, 10, 14, 10, 13)];

describe('a chart type draws (decision 59)', () => {
  it("bars from each bar's four prices, a line, an area or a baseline from its close, a slot with no candle nothing; candles none of their own", () => {
    expect(displayData('bars', points, c)).toEqual([{ time: 0, open: 10, high: 12, low: 9, close: 11 }, { time: 60 }, { time: 120, open: 11, high: 13, low: 10, close: 10 }, { time: 180, open: 10, high: 14, low: 10, close: 13 }]);
    for (const t of ['line', 'lineMarkers', 'stepLine', 'area', 'baseline'] as const) expect(displayData(t, points, c)).toEqual([{ time: 0, value: 11 }, { time: 60 }, { time: 120, value: 10 }, { time: 180, value: 13 }]);
    expect(displayData('hlcArea', points, c)).toEqual([{ time: 0, high: 12, low: 9, close: 11 }, { time: 60 }, { time: 120, high: 13, low: 10, close: 10 }, { time: 180, high: 14, low: 10, close: 13 }]);
    expect(displayData('candles', points, c)).toEqual([]);
  });

  it('columns from each close, rising at or above the close before (the first rising), falling below it', () => {
    expect(displayData('columns', points, c)).toEqual([{ time: 0, value: 11, color: 'U' }, { time: 60 }, { time: 120, value: 10, color: 'D' }, { time: 180, value: 13, color: 'U' }]);
  });

  it("the baseline's level midway between the lowest and the highest close; none with no candle", () => {
    expect([baselineLevel(points), baselineLevel([{ time: 0, volume: 0 }])]).toEqual([11.5, null]);
  });

  it('the candles drawn as candles for candles, see-through with no wicks nor last value under any other type', () => {
    expect(candleStyle('candles', c)).toMatchObject({ upColor: 'U', downColor: 'D', wickVisible: true, lastValueVisible: true });
    expect(candleStyle('line', c)).toMatchObject({ upColor: 'transparent', downColor: 'transparent', wickVisible: false, lastValueVisible: false, priceLineVisible: false });
    expect(CHART_TYPE_MENU.map((m) => m.name)).toEqual(['Bars', 'Candles', 'Line', 'Line with markers', 'Step line', 'Area', 'HLC area', 'Baseline', 'Columns']);
  });
});
