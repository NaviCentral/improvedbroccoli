/**
 * The indicators the chart offers (decision 55; docs/plan.md, "The detection phase, in detail", step 1): each one's kind, its names, where it
 * is drawn (over the price, or in a pane of its own below it), its inputs with their bounds and defaults, its outputs with their default
 * colours, and the function that computes them over a run of bars. Pure: the page draws what `compute` returns, and the core can run the
 * same later (169a).
 *
 * A saved indicator names its kind and its inputs (the workspace's `WorkspaceIndicator`); `paramsOf` reads its inputs leniently, an input
 * missing or out of its bounds taking its default, so an indicator saved by an earlier version still draws.
 *
 * The defaults are TradingView's built-in indicators': SMA and EMA 9; Bollinger bands 20 and 2; RSI 14 with its 70, 50 and 30 lines; MACD
 * 12, 26 and 9; ATR 14 (the step 1 research of 2026-12-03 found MACD's 12, 26 and 9 stated by StockCharts and not on TradingView's page:
 * unverified there); VWAP over hlc3 from the start of each of the chart's day (decision 58, 182a; its source and anchors from TradingView's
 * help page), with one pair of bands at 1 deviation (TradingView offers three, at multipliers its page doesn't give: one pair, at 1,
 * is the app's, 0 for none). The colours are TradingView's where known (the MA and MACD blue, the signal's orange, RSI's purple), else
 * the app's own.
 *
 * `compute` takes the chart's day for a bar's time (`IndicatorContext`), so an indicator anchored to the session (VWAP) starts afresh
 * where the chart's day does; the others don't read it.
 */
import { ema, sma, vwap } from './average';
import type { Bar, Series } from './bar';
import { macd, rsi } from './momentum';
import { atr, bollinger } from './volatility';

export type IndicatorKind = 'sma' | 'ema' | 'bb' | 'rsi' | 'macd' | 'atr' | 'vwap' | 'oi' | 'funding' | 'premium';

/**
 * What an indicator may read beyond its bars: the day a bar's time falls in (any number naming it), the chart's; and the first time
 * the bars cover (`from`, the chart's first slot: its first bar may come later, after quiet slots), so a day that started before it is
 * known to be cut.
 */
export interface IndicatorContext {
  dayOf(time: number): number;
  from: number;
}

/** An input: a whole number (a length) or a decimal (a multiplier), within its bounds. */
export interface ParamSpec {
  key: string;
  label: string;
  min: number;
  max: number;
  default: number;
  integer: boolean;
}

/** An output: a line or a histogram, with its default colour ('#rrggbb'). */
export interface OutputSpec {
  key: string;
  label: string;
  style: 'line' | 'histogram';
  color: string;
  /** A histogram's colour for its bars below zero (its own colour is for those at zero and above); none for a line. */
  belowColor?: string;
}

export interface IndicatorDef {
  kind: IndicatorKind;
  /** The name in the Indicators dialog, as TradingView names it. */
  name: string;
  /** The legend's name, before the inputs ("SMA 9"). */
  short: string;
  /** Over the price (on its scale), or in a pane of its own below the price. */
  place: 'price' | 'pane';
  /** Its values are prices (written as the chart writes a price: an average, a band, MACD, ATR) or plain numbers (RSI). */
  units: 'price' | 'plain';
  /** Levels drawn across its pane (RSI's 70, 50 and 30); none for most. */
  levels?: readonly number[];
  /** Decimals for its plain values, in the legend and on its pane's axis: 2 unless it says (the funding rate's 4). */
  decimals?: number;
  /** Offered only on a perp's chart: its values are a perp's own (an event market has no funding). */
  perpOnly?: true;
  params: readonly ParamSpec[];
  outputs: readonly OutputSpec[];
  /** Each output's series over `bars`, by the output's key, given inputs `paramsOf` has read and the chart's days. */
  compute(bars: readonly Bar[], params: Readonly<Record<string, number>>, ctx: IndicatorContext): Readonly<Record<string, Series>>;
}

const closes = (bars: readonly Bar[]): number[] => bars.map((b) => b.close);


/** The longest length an input may take: more bars than a chart reads in one go is a line that never starts. */
const MAX_LENGTH = 1000;

/** A whole-number length input. */
const length = (fallback: number, label = 'Length', key = 'length'): ParamSpec => ({ key, label, min: 1, max: MAX_LENGTH, default: fallback, integer: true });

export const INDICATORS: readonly IndicatorDef[] = [
  {
    kind: 'sma',
    name: 'Moving Average Simple',
    short: 'SMA',
    place: 'price',
    units: 'price',
    params: [length(9)],
    outputs: [{ key: 'ma', label: 'MA', style: 'line', color: '#2962ff' }],
    compute: (bars, p) => ({ ma: sma(closes(bars), p.length!) }),
  },
  {
    kind: 'ema',
    name: 'Moving Average Exponential',
    short: 'EMA',
    place: 'price',
    units: 'price',
    params: [length(9)],
    outputs: [{ key: 'ma', label: 'EMA', style: 'line', color: '#2962ff' }],
    compute: (bars, p) => ({ ma: ema(closes(bars), p.length!) }),
  },
  {
    kind: 'bb',
    name: 'Bollinger Bands',
    short: 'BB',
    place: 'price',
    units: 'price',
    params: [length(20), { key: 'mult', label: 'StdDev', min: 0.001, max: 50, default: 2, integer: false }],
    outputs: [
      { key: 'basis', label: 'Basis', style: 'line', color: '#ff6d00' },
      { key: 'upper', label: 'Upper', style: 'line', color: '#2962ff' },
      { key: 'lower', label: 'Lower', style: 'line', color: '#2962ff' },
    ],
    compute: (bars, p) => bollinger(closes(bars), p.length!, p.mult!),
  },
  {
    kind: 'rsi',
    name: 'Relative Strength Index',
    short: 'RSI',
    place: 'pane',
    units: 'plain',
    levels: [70, 50, 30],
    params: [length(14)],
    outputs: [{ key: 'rsi', label: 'RSI', style: 'line', color: '#7e57c2' }],
    compute: (bars, p) => ({ rsi: rsi(closes(bars), p.length!) }),
  },
  {
    kind: 'macd',
    name: 'MACD',
    short: 'MACD',
    place: 'pane',
    units: 'price',
    params: [length(12, 'Fast length', 'fast'), length(26, 'Slow length', 'slow'), length(9, 'Signal smoothing', 'signal')],
    // The histogram first, so the lines are drawn over it.
    outputs: [
      { key: 'histogram', label: 'Histogram', style: 'histogram', color: '#26a69a', belowColor: '#ff5252' },
      { key: 'macd', label: 'MACD', style: 'line', color: '#2962ff' },
      { key: 'signal', label: 'Signal', style: 'line', color: '#ff6d00' },
    ],
    compute: (bars, p) => macd(closes(bars), p.fast!, p.slow!, p.signal!),
  },
  {
    kind: 'atr',
    name: 'Average True Range',
    short: 'ATR',
    place: 'pane',
    units: 'price',
    params: [length(14)],
    outputs: [{ key: 'atr', label: 'ATR', style: 'line', color: '#b71c1c' }],
    compute: (bars, p) => ({ atr: atr(bars, p.length!) }),
  },
  {
    kind: 'vwap',
    name: 'Volume Weighted Average Price',
    short: 'VWAP',
    place: 'price',
    units: 'price',
    params: [{ key: 'mult', label: 'Bands multiplier (0: none)', min: 0, max: 50, default: 1, integer: false }],
    outputs: [
      { key: 'vwap', label: 'VWAP', style: 'line', color: '#2962ff' },
      { key: 'upper', label: 'Upper', style: 'line', color: '#4caf50' },
      { key: 'lower', label: 'Lower', style: 'line', color: '#4caf50' },
    ],
    compute: (bars, p, ctx) => vwap(bars, ctx, p.mult!),
  },
  {
    // Open interest at each bar's end, as Kalshi gives it (decision 58; slice 2, step 4), in a pane of its own; none where a bar has none.
    kind: 'oi',
    name: 'Open Interest',
    short: 'OI',
    place: 'pane',
    units: 'plain',
    params: [],
    outputs: [{ key: 'oi', label: 'OI', style: 'line', color: '#ff9800' }],
    compute: (bars) => ({ oi: bars.map((b) => b.openInterest ?? null) }),
  },
  {
    // A perp's funding rate (decision 58; slice 2, step 5), in percent: each bar's the last funding's at or before its open, held
    // until the next (Kalshi pays every 8 hours), in a pane of its own; none before the first funding held.
    kind: 'funding',
    name: 'Funding Rate',
    short: 'Funding',
    place: 'pane',
    units: 'plain',
    decimals: 4,
    perpOnly: true,
    params: [],
    outputs: [{ key: 'funding', label: 'Funding', style: 'line', color: '#e91e63' }],
    compute: (bars) => ({ funding: bars.map((b) => b.funding ?? null) }),
  },
  {
    // A perp's premium index (decision 58, 184a; slice 2, step 6), in percent: each bar's last minute's, over its last 6 hours on the 1m
    // and 5m charts only (Kalshi serves it an hour a read), in a pane of its own.
    kind: 'premium',
    name: 'Premium Index',
    short: 'Premium',
    place: 'pane',
    units: 'plain',
    decimals: 4,
    perpOnly: true,
    params: [],
    outputs: [{ key: 'premium', label: 'Premium', style: 'line', color: '#00897b' }],
    compute: (bars) => ({ premium: bars.map((b) => b.premium ?? null) }),
  },
];

/** The indicator of that kind, or undefined for a kind this version doesn't have. */
export const indicatorDef = (kind: string): IndicatorDef | undefined => INDICATORS.find((d) => d.kind === kind);

/** An input's value as `def` takes it: the saved one when it is a number within the bounds (and whole, for a whole input), else the default. */
export function paramsOf(def: IndicatorDef, saved: Readonly<Record<string, unknown>> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of def.params) {
    const v = saved !== undefined && Object.hasOwn(saved, p.key) ? saved[p.key] : undefined;
    const ok = typeof v === 'number' && Number.isFinite(v) && v >= p.min && v <= p.max && (!p.integer || Number.isInteger(v));
    out[p.key] = ok ? v : p.default;
  }
  return out;
}

/** The inputs at their defaults. */
export const defaultParams = (def: IndicatorDef): Record<string, number> => paramsOf(def, undefined);
