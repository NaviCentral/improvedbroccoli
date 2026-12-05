import { describe, expect, it } from 'vitest';
import type { ChartPoint } from './bar-grid';
import { baselineLevel, candleStyle, CHART_TYPE_MENU, displayData, heikinAshi } from './chart-type';
import { volumeShare } from './volume-candle-series';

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
    expect(CHART_TYPE_MENU.map((m) => m.name)).toEqual(['Bars', 'Candles', 'Hollow candles', 'Volume candles', 'Line', 'Line with markers', 'Step line', 'Area', 'HLC area', 'Baseline', 'Columns', 'High-low', 'Heikin Ashi']);
  });
});

describe('the candle and bar families (decision 59, step 3)', () => {
  it("Heikin Ashi, worked by hand: each close the four prices' mean, each open the candle before's mean, the extremes widened to them", () => {
    // 1: (10+12+9+11)/4 = 10.5, open (10+11)/2 = 10.5; 2: (11+13+10+10)/4 = 11, open (10.5+10.5)/2 = 10.5; 3 (after a blank slot): 47/4 = 11.75, open (10.5+11)/2 = 10.75.
    expect([...heikinAshi(points)]).toEqual([
      [0, { open: 10.5, high: 12, low: 9, close: 10.5 }],
      [120, { open: 10.5, high: 13, low: 10, close: 11 }],
      [180, { open: 10.75, high: 14, low: 10, close: 11.75 }],
    ]);
    expect(displayData('heikinAshi', points, c)[3]).toEqual({ time: 180, open: 10.75, high: 14, low: 10, close: 11.75 });
  });

  it('hollow candles: hollow when it closed above its open, filled at or below; coloured by the close before', () => {
    // 11 over 10 (the first: rising), hollow; 10 under 11, filled, falling; 13 over 10, hollow, rising.
    expect(displayData('hollowCandles', points, c).filter((d) => 'open' in d)).toEqual([
      { time: 0, open: 10, high: 12, low: 9, close: 11, color: 'transparent', borderColor: 'U', wickColor: 'U' },
      { time: 120, open: 11, high: 13, low: 10, close: 10, color: 'D', borderColor: 'D', wickColor: 'D' },
      { time: 180, open: 10, high: 14, low: 10, close: 13, color: 'transparent', borderColor: 'U', wickColor: 'U' },
    ]);
  });

  it("high-low from each bar's high to its low in the accent; volume candles with their volume, as wide as it among those in view", () => {
    expect(displayData('highLow', points, c)[0]).toEqual({ time: 0, open: 12, high: 12, low: 9, close: 9, color: 'A', borderColor: 'A', wickColor: 'A' });
    expect(displayData('volumeCandles', points, c)[0]).toEqual({ time: 0, open: 10, high: 12, low: 9, close: 11, volume: 1 });
    expect([volumeShare(10, 10), volumeShare(5, 10), volumeShare(0, 10), volumeShare(5, 0)]).toEqual([1, 0.575, 0.15, 0.15]);
  });
});
