/**
 * A tab's indicators on its chart (decision 55, 170b; docs/plan.md, "The detection phase, in detail", step 1), pure: which of the saved ones
 * draw and where, the bars they read, the lines they give, the legend's words, and the edits the dialogs and the legend make to the tab's
 * list. The math is the detection package's (`@improvedbroccoli/detect`); the chart (`indicator-layer.ts`) draws what this returns.
 *
 * - **What draws:** a saved indicator whose kind the catalog has, its inputs read leniently (`paramsOf`), each output in its colour (the
 *   saved one, else the catalog's). A kind this version doesn't have is kept in the list, so a later version can draw it, and isn't drawn.
 * - **Where:** over the price (pane 0), or in a pane of its own below it, the panes in the list's order (1, 2, ...). A hidden indicator
 *   keeps its pane and its legend line, so it can be shown again; only its lines go.
 * - **The bars:** each point with a candle, in the chart's values (a slot with no trade has none, `bar.ts`), the forming bar included:
 *   the chart shows the indicators on what it shows. The detectors take closed bars only (171a).
 */
import { defaultParams, indicatorDef, INDICATORS, paramsOf, type Bar, type IndicatorContext, type IndicatorDef, type ParamSpec } from '@improvedbroccoli/detect';
import { MAX_TAB_INDICATORS, type WorkspaceIndicator } from '@improvedbroccoli/protocol';
import { slotTime, type ChartPoint } from './bar-grid';

/**
 * The chart's days for the indicators (VWAP's session): New York's, as the chart's 1d bars divide time, a perp's as an event's (Kalshi's
 * perp daily candles end at New York's midnight); `from`, the first time its points cover.
 */
export const chartDays = (from: number): IndicatorContext => ({ dayOf: (time) => slotTime(time, 1440), from });

/** A saved indicator as the chart draws it. */
export interface ShownIndicator {
  id: number;
  def: IndicatorDef;
  params: Record<string, number>;
  hidden: boolean;
  /** Each output's colour, by its key. */
  colors: Record<string, string>;
  /** 0: over the price; 1, 2, ...: its own pane, in the list's order. */
  pane: number;
}

/** A colour an indicator draws in: an output's, or a histogram's below zero (keyed `<output>Below`), with its default. */
export interface ColorSlot {
  key: string;
  label: string;
  color: string;
}

/** Every colour of an indicator, in its outputs' order, each histogram's below-zero colour after its own. */
export function colorSlots(def: IndicatorDef): ColorSlot[] {
  return def.outputs.flatMap((o) => [
    { key: o.key, label: o.label, color: o.color },
    ...(o.belowColor !== undefined ? [{ key: `${o.key}Below`, label: `${o.label} below zero`, color: o.belowColor }] : []),
  ]);
}

/** Whether an indicator's values are written as the chart writes a price: over the price, or a price-valued one in its pane (MACD, ATR). */
export const pricedValues = (ind: Pick<ShownIndicator, 'def' | 'pane'>): boolean => ind.pane === 0 || ind.def.units === 'price';

/** The saved list as the chart draws it: the kinds the catalog has, in order, with their panes. */
export function shownIndicators(list: readonly WorkspaceIndicator[]): ShownIndicator[] {
  const out: ShownIndicator[] = [];
  let panes = 0;
  for (const saved of list) {
    const def = indicatorDef(saved.kind);
    if (!def) continue;
    const colors: Record<string, string> = {};
    for (const c of colorSlots(def)) colors[c.key] = saved.colors !== undefined && Object.hasOwn(saved.colors, c.key) ? saved.colors[c.key]! : c.color;
    out.push({ id: saved.id, def, params: paramsOf(def, saved.params), hidden: saved.hidden === true, colors, pane: def.place === 'price' ? 0 : ++panes });
  }
  return out;
}

/** The bars the indicators read: the points with a candle, in order. */
export function barsOf(points: readonly ChartPoint[]): Bar[] {
  const out: Bar[] = [];
  for (const p of points) if (p.candle) out.push({ time: p.time, ...p.candle, volume: p.volume, ...(p.openInterest === undefined ? {} : { openInterest: p.openInterest }), ...(p.funding === undefined ? {} : { funding: p.funding }), ...(p.premium === undefined ? {} : { premium: p.premium }) });
  return out;
}

export interface LinePoint {
  time: number;
  value: number;
}

/** Each output's line over `bars` (the chart's points' from `from`), by its key: a point at each bar where the output has a value. */
export function outputLines(ind: ShownIndicator, bars: readonly Bar[], from: number): Record<string, LinePoint[]> {
  const series = ind.def.compute(bars, ind.params, chartDays(from));
  const out: Record<string, LinePoint[]> = {};
  for (const o of ind.def.outputs) {
    const values = series[o.key] ?? [];
    const line: LinePoint[] = [];
    for (let i = 0; i < bars.length; i++) {
      const v = values[i];
      if (v !== null && v !== undefined && Number.isFinite(v)) line.push({ time: bars[i]!.time, value: v });
    }
    out[o.key] = line;
  }
  return out;
}

/** The value at `time` (the crosshair's bar), else the last one when `time` is null; null when the line has none there. */
export function valueAt(line: readonly LinePoint[], time: number | null): number | null {
  if (line.length === 0) return null;
  if (time === null) return line[line.length - 1]!.value;
  let lo = 0;
  let hi = line.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = line[mid]!.time;
    if (t === time) return line[mid]!.value;
    if (t < time) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

/** The legend's name: the short name and the inputs in order, as TradingView writes it ("SMA 20"). */
export const legendName = (ind: Pick<ShownIndicator, 'def' | 'params'>): string => [ind.def.short, ...ind.def.params.map((p) => String(ind.params[p.key]))].join(' ');

// ---- The list's edits ------------------------------------------------------------------------------------------------------------

/** Whether another indicator fits on the tab. */
export const canAdd = (list: readonly WorkspaceIndicator[]): boolean => list.length < MAX_TAB_INDICATORS;

/** The list with a new indicator of `kind` at its defaults, last, its id one more than the highest; the same list at the cap or for a kind the catalog hasn't. */
export function addIndicator(list: readonly WorkspaceIndicator[], kind: string): readonly WorkspaceIndicator[] {
  const def = indicatorDef(kind);
  if (!def || !canAdd(list)) return list;
  const id = list.reduce((m, i) => Math.max(m, i.id), 0) + 1;
  return [...list, { id, kind: def.kind, params: defaultParams(def) }];
}

export const removeIndicator = (list: readonly WorkspaceIndicator[], id: number): readonly WorkspaceIndicator[] => list.filter((i) => i.id !== id);

/**
 * A template's indicators as a tab's (decision 60, 197a), to replace its list, as TradingView's templates do: each with its settings and
 * an id of its own from 1; on an event market's chart, a perp's own (`perpOnly`) left out, as the Indicators dialog leaves them out.
 */
export function fromTemplate(template: readonly WorkspaceIndicator[], perp: boolean): WorkspaceIndicator[] {
  return template
    .filter((i) => perp || indicatorDef(i.kind)?.perpOnly !== true)
    .map((i, n) => ({ ...i, id: n + 1, params: { ...i.params }, ...(i.colors ? { colors: { ...i.colors } } : {}) }));
}

/** Hidden, or shown again. */
export function setHidden(list: readonly WorkspaceIndicator[], id: number, hidden: boolean): readonly WorkspaceIndicator[] {
  return list.map((i) => {
    if (i.id !== id) return i;
    const { hidden: _was, ...rest } = i;
    return hidden ? { ...rest, hidden: true } : rest;
  });
}

/**
 * The indicator's inputs and colours from its settings: the inputs as its kind reads them (`paramsOf`), and only the colours that differ
 * from the catalog's, so one left at its default follows the catalog.
 */
export function setSettings(list: readonly WorkspaceIndicator[], id: number, params: Readonly<Record<string, number>>, colors: Readonly<Record<string, string>>): readonly WorkspaceIndicator[] {
  return list.map((i) => {
    if (i.id !== id) return i;
    const def = indicatorDef(i.kind);
    if (!def) return i;
    const own = Object.fromEntries(colorSlots(def).filter((c) => Object.hasOwn(colors, c.key) && colors[c.key] !== c.color).map((c) => [c.key, colors[c.key]!]));
    const { colors: _was, ...rest } = i;
    return { ...rest, params: paramsOf(def, params), ...(Object.keys(own).length > 0 ? { colors: own } : {}) };
  });
}

/** An input typed in the settings: its number when it is one within the input's bounds (whole, for a whole input), else null. */
export function paramFromText(p: ParamSpec, text: string): number | null {
  const t = text.trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const v = Number(t);
  return Number.isFinite(v) && v >= p.min && v <= p.max && (!p.integer || Number.isInteger(v)) ? v : null;
}

/** Whether a `/` pressed with this target opens Indicators (TradingView's key): no modifier, and not typed into a field. */
export function slashOpens(e: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean }, target: unknown): boolean {
  if (e.key !== '/' || e.ctrlKey || e.altKey || e.metaKey) return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  const tag = typeof el?.tagName === 'string' ? el.tagName.toLowerCase() : '';
  return !(tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable === true);
}

/**
 * The kinds the Indicators dialog offers for `query` on a chart: every one when nothing is typed, else those whose name or short name has
 * it; on a perp's chart all of them, on an event market's those not a perp's own (`perpOnly`).
 */
export function matchingKinds(query: string, perp: boolean): IndicatorDef[] {
  const q = query.trim().toLowerCase();
  return INDICATORS.filter((d) => (perp || !d.perpOnly) && (q === '' || d.name.toLowerCase().includes(q) || d.short.toLowerCase().includes(q)));
}

// ---- The legend ------------------------------------------------------------------------------------------------------------------

/** A legend line: the indicator's name, its pane, whether it is hidden, and each output's value at the crosshair (or the last bar). */
export interface LegendRow {
  id: number;
  name: string;
  pane: number;
  hidden: boolean;
  /** Each output's value in its colour, '' where it has none there; none while hidden. */
  values: { key: string; text: string; color: string }[];
}

/** A plain value (RSI's): two decimals, as TradingView shows an oscillator's, or its indicator's own (the funding rate's 4). */
const plainText = (decimals: number) => (v: number): string => v.toFixed(decimals);

/** The colour a value is drawn in: its output's, or for a histogram's bar below zero its below-zero colour. */
export function valueColor(ind: Pick<ShownIndicator, 'colors'>, output: { key: string; belowColor?: string }, v: number): string {
  return output.belowColor !== undefined && v < 0 ? ind.colors[`${output.key}Below`]! : ind.colors[output.key]!;
}

/**
 * The legend's lines, in the indicators' order: each output's value at `time` (the crosshair's bar; the last bar when null) in its colour
 * (a histogram's below zero in its below-zero colour), written as a price where the values are prices (`priceText`) and with two decimals
 * where they are plain (RSI).
 */
export function legendRows(shown: readonly ShownIndicator[], linesOf: (id: number) => Record<string, readonly LinePoint[]>, time: number | null, priceText: (v: number) => string): LegendRow[] {
  return shown.map((ind) => {
    const lines = linesOf(ind.id);
    const text = pricedValues(ind) ? priceText : plainText(ind.def.decimals ?? 2);
    const values = ind.hidden
      ? []
      : ind.def.outputs.map((o) => {
          const v = valueAt(lines[o.key] ?? [], time);
          return { key: o.key, text: v === null ? '' : text(v), color: valueColor(ind, o, v ?? 0) };
        });
    return { id: ind.id, name: legendName(ind), pane: ind.pane, hidden: ind.hidden, values };
  });
}
