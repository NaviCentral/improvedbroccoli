/**
 * The indicators the chart offers (decision 55; docs/plan.md, "The detection phase, in detail", step 1): each one's kind, its names, where it
 * is drawn (over the price, or in a pane of its own below it), its inputs with their bounds and defaults, its outputs with their default
 * colours, and the function that computes them over a run of bars. Pure: the page draws what `compute` returns, and the core can run the
 * same later (169a).
 *
 * A saved indicator names its kind and its inputs (the workspace's `WorkspaceIndicator`); `paramsOf` reads its inputs leniently, an input
 * missing or out of its bounds taking its default, so an indicator saved by an earlier version still draws.
 */
import { sma } from './average';
import type { Bar, Series } from './bar';

export type IndicatorKind = 'sma';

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
}

export interface IndicatorDef {
  kind: IndicatorKind;
  /** The name in the Indicators dialog, as TradingView names it. */
  name: string;
  /** The legend's name, before the inputs ("SMA 9"). */
  short: string;
  /** Over the price (on its scale), or in a pane of its own below the price. */
  place: 'price' | 'pane';
  params: readonly ParamSpec[];
  outputs: readonly OutputSpec[];
  /** Each output's series over `bars`, by the output's key, given inputs `paramsOf` has read. */
  compute(bars: readonly Bar[], params: Readonly<Record<string, number>>): Readonly<Record<string, Series>>;
}

const closes = (bars: readonly Bar[]): number[] => bars.map((b) => b.close);

/** The longest length an input may take: more bars than a chart reads in one go is a line that never starts. */
const MAX_LENGTH = 1000;

export const INDICATORS: readonly IndicatorDef[] = [
  {
    kind: 'sma',
    name: 'Moving Average Simple',
    short: 'SMA',
    place: 'price',
    params: [{ key: 'length', label: 'Length', min: 1, max: MAX_LENGTH, default: 9, integer: true }],
    outputs: [{ key: 'ma', label: 'MA', style: 'line', color: '#2962ff' }],
    compute: (bars, p) => ({ ma: sma(closes(bars), p.length!) }),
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
