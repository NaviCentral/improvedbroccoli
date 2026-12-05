/**
 * A chart's type (decision 59; the parity phase's slice 3), pure: TradingView's names and menu order, and what each type draws from the
 * chart's points. The candle series is always there under them (the drawings, the detections' marks, the price lines and the axis's
 * range rest on it, on the real bars: 191a); for any type but candles it is drawn see-through (`candleStyle`) and a series of the type
 * draws the points over it (`displayData`). Indicators, detectors and alerts read the real bars whatever the type.
 *
 * - **Bars:** each bar's open, high, low and close, its colour its direction's, as the candles'.
 * - **Hollow candles** (TradingView's): a candle that closed above its open drawn hollow (its outline only), one that closed at or below
 *   it filled; its colour the rising one when it closed at or above the bar before's close, else the falling one.
 * - **Volume candles:** the candles, each as wide as its volume among the bars in view (`volume-candle-series.ts`).
 * - **High-low:** a body from each bar's high to its low, in the accent (TradingView's look unverified).
 * - **Heikin Ashi:** the averaged candles (`heikinAshi`), drawn as candles; the real bars stay under them for everything else (191a).
 * - **Line, line with markers, step line, area, baseline:** each bar's close (with a dot at each, or as steps, held until the next).
 *   The baseline's level is midway between the lowest and the highest close held
 *   (TradingView's starts at 50% of the scale: unverified that its level is the closes'), above it in the rising colour, below in the
 *   falling one.
 * - **HLC area:** each bar's high, low and close (`hlc-area-series.ts` draws them: the area between the highs and the closes in the rising
 *   colour, the closes and the lows in the falling one, the closes a line).
 * - **Columns:** each bar's close as a column from the axis's foot, in the rising colour when it closed at or above the bar before's
 *   close, else the falling one (TradingView's columns colour by the close before: unverified).
 * A slot with no candle draws nothing (a whitespace item, so the times stay as the candles').
 */
import type { ChartType } from '@improvedbroccoli/protocol';
import type { ChartPoint } from './bar-grid';

/** The types in TradingView's menu order, with its names. */
export const CHART_TYPE_MENU: readonly { type: ChartType; name: string }[] = [
  { type: 'bars', name: 'Bars' },
  { type: 'candles', name: 'Candles' },
  { type: 'hollowCandles', name: 'Hollow candles' },
  { type: 'volumeCandles', name: 'Volume candles' },
  { type: 'line', name: 'Line' },
  { type: 'lineMarkers', name: 'Line with markers' },
  { type: 'stepLine', name: 'Step line' },
  { type: 'area', name: 'Area' },
  { type: 'hlcArea', name: 'HLC area' },
  { type: 'baseline', name: 'Baseline' },
  { type: 'columns', name: 'Columns' },
  { type: 'highLow', name: 'High-low' },
  { type: 'heikinAshi', name: 'Heikin Ashi' },
];

export const chartTypeName = (t: ChartType): string => CHART_TYPE_MENU.find((m) => m.type === t)?.name ?? t;

/** The colours a type draws in: the theme's rising and falling ones, and its accent (a line's). */
export interface TypeColours {
  up: string;
  down: string;
  accent: string;
}

/** A display series' data item: a bar's prices (with its own colours, or its volume), a value (a close, a column's coloured), or nothing (a slot with no candle). */
export type DisplayItem =
  | { time: number }
  | { time: number; open: number; high: number; low: number; close: number; color?: string; borderColor?: string; wickColor?: string; volume?: number }
  | { time: number; high: number; low: number; close: number }
  | { time: number; value: number; color?: string };

/**
 * Heikin Ashi's candles from the real ones (a slot with no candle passed over, the averages going on across it): each close the mean of
 * the bar's four prices; each open the mean of the candle before's open and close (the first's, the mean of its own open and close);
 * each high and low the bar's, or the candle's open or close where they lie beyond.
 */
export function heikinAshi(points: readonly ChartPoint[]): Map<number, { open: number; high: number; low: number; close: number }> {
  const out = new Map<number, { open: number; high: number; low: number; close: number }>();
  let before: { open: number; close: number } | null = null;
  for (const p of points) {
    if (!p.candle) continue;
    const { open, high, low, close } = p.candle;
    const haClose = (open + high + low + close) / 4;
    const haOpen: number = before === null ? (open + close) / 2 : (before.open + before.close) / 2;
    out.set(p.time, { open: haOpen, high: Math.max(high, haOpen, haClose), low: Math.min(low, haOpen, haClose), close: haClose });
    before = { open: haOpen, close: haClose };
  }
  return out;
}

/** What the display series draws for `type` from the chart's points; none for candles (the candle series draws them). */
export function displayData(type: ChartType, points: readonly ChartPoint[], c: TypeColours): DisplayItem[] {
  if (type === 'candles') return [];
  const ha = type === 'heikinAshi' ? heikinAshi(points) : null;
  let previous: number | null = null;
  return points.map((p): DisplayItem => {
    if (!p.candle) return { time: p.time };
    const { open, high, low, close } = p.candle;
    if (type === 'bars') return { time: p.time, open, high, low, close };
    if (ha) return { time: p.time, ...ha.get(p.time)! };
    if (type === 'volumeCandles') return { time: p.time, open, high, low, close, volume: p.volume };
    if (type === 'highLow') return { time: p.time, open: high, high, low, close: low, color: c.accent, borderColor: c.accent, wickColor: c.accent };
    if (type === 'hollowCandles') {
      const colour = previous === null || close >= previous ? c.up : c.down;
      previous = close;
      return { time: p.time, open, high, low, close, color: close > open ? 'transparent' : colour, borderColor: colour, wickColor: colour };
    }
    if (type === 'hlcArea') return { time: p.time, high, low, close };
    if (type === 'columns') {
      const up = previous === null || close >= previous;
      previous = close;
      return { time: p.time, value: close, color: up ? c.up : c.down };
    }
    return { time: p.time, value: close };
  });
}

/** The baseline's level: midway between the lowest and the highest close held; null with none. */
export function baselineLevel(points: readonly ChartPoint[]): number | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    if (!p.candle) continue;
    lo = Math.min(lo, p.candle.close);
    hi = Math.max(hi, p.candle.close);
  }
  return lo === Infinity ? null : (lo + hi) / 2;
}

/** The candle series' look: drawn as candles for the candles type; see-through, with no wicks nor last-value label, under any other. */
export function candleStyle(type: ChartType, c: TypeColours): { upColor: string; downColor: string; wickUpColor: string; wickDownColor: string; wickVisible: boolean; lastValueVisible: boolean; priceLineVisible: boolean } {
  const shown = type === 'candles';
  return {
    upColor: shown ? c.up : 'transparent',
    downColor: shown ? c.down : 'transparent',
    wickUpColor: shown ? c.up : 'transparent',
    wickDownColor: shown ? c.down : 'transparent',
    wickVisible: shown,
    lastValueVisible: shown,
    priceLineVisible: shown,
  };
}
