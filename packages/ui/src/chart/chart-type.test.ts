import { describe, expect, it } from 'vitest';
import type { ChartPoint } from './bar-grid';
import { baselineLevel, candleStyle, CHART_TYPE_MENU, displayData, heikinAshi } from './chart-type';
import { runsOf } from './hlc-area-series';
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

describe("the rules told apart (the batched review of slice 3's steps 1 to 3)", () => {
  // 1: 10 to 11; 2: 13 down to 12, above the close before (11); 3: 11 up to 11.5, under the close before (12); 4: a doji at 11.5, the close before's.
  const told: ChartPoint[] = [bar(0, 10, 11, 10, 11), bar(60, 13, 13, 12, 12), bar(120, 11, 11.5, 11, 11.5), bar(180, 11.5, 11.5, 11.5, 11.5)];

  it("hollow candles: hollow only when it closed above its own open, a doji filled; coloured by the close before, not its own open", () => {
    const fills = displayData('hollowCandles', told, c).map((d) => ('color' in d ? [d.color, (d as { borderColor?: string }).borderColor] : null));
    expect(fills).toEqual([['transparent', 'U'], ['U', 'U'], ['transparent', 'D'], ['U', 'U']]);
  });

  it('columns: rising at or above the close before, falling below it, whatever its own open', () => {
    expect(displayData('columns', told, c).map((d) => ('color' in d ? d.color : null))).toEqual(['U', 'U', 'D', 'U']);
  });

  it("Heikin Ashi's extremes widened past the bar's: a gap up leaves its open, the candle before's mean, under the bar's low", () => {
    const gap = heikinAshi([bar(0, 10, 12, 9, 11), bar(60, 20, 21, 19.5, 20.5)]);
    // 1: 10.5 both; 2: close (20+21+19.5+20.5)/4 = 20.25, open (10.5+10.5)/2 = 10.5, under the low of 19.5: the low is the open.
    expect(gap.get(60)).toEqual({ open: 10.5, high: 21, low: 10.5, close: 20.25 });
  });

  it("the HLC area's runs break where the bars' logical indexes skip (a slot with no candle, which the library leaves out)", () => {
    expect(runsOf([{ time: 3 }, { time: 4 }, { time: 6 }, { time: 7 }, { time: 9 }]).map((r) => r.map((b) => b.time))).toEqual([[3, 4], [6, 7], [9]]);
    expect(runsOf([])).toEqual([]);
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
    expect(displayData('highLow', points, c)[0]).toEqual({ time: 0, high: 12, low: 9, close: 11 }); // its last value the real close
    expect(displayData('volumeCandles', points, c)[0]).toEqual({ time: 0, open: 10, high: 12, low: 9, close: 11, volume: 1 });
    expect([volumeShare(10, 10), volumeShare(5, 10), volumeShare(0, 10), volumeShare(5, 0)]).toEqual([1, 0.575, 0.15, 0.15]);
  });
});
