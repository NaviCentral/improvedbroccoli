/**
 * The indicators drawn on a chart (decision 55; docs/plan.md, "The detection phase, in detail", step 1), one layer for the event chart and
 * the perp chart: a Lightweight Charts series per output of each shown indicator, over the price on its scale or in a pane of its own
 * below it (the library adds a pane when a series names the next index, and drops one when its last series goes). What is drawn is
 * `indicator-model.ts`'s; this only keeps the library's series in step with it.
 *
 * `set` takes the tab's indicators as the model shows them: an indicator gone, or moved to another pane, loses its series; a new one gets
 * them; one kept has its colours and visibility applied. `draw` computes every indicator over the chart's points and gives each series its
 * whole line (a few thousand points at most, at each update: the chart's own data rate). The lines last drawn answer the legend
 * (`lines`).
 */
import { HistogramSeries, LineSeries, type IChartApi, type ISeriesApi, type PriceFormat, type UTCTimestamp } from 'lightweight-charts';
import type { ChartPoint } from './bar-grid';
import { barsOf, outputLines, type LinePoint, type ShownIndicator } from './indicator-model';

/** A pane of its own is this share of the price pane's height (the library weighs the price pane 2 by default, so it is a share of that). */
const PANE_SHARE = 1 / 3;

type IndicatorSeries = ISeriesApi<'Line'> | ISeriesApi<'Histogram'>;

interface Held {
  ind: ShownIndicator;
  series: Map<string, IndicatorSeries>;
}

export class IndicatorLayer {
  private held = new Map<number, Held>();
  private drawn = new Map<number, Record<string, LinePoint[]>>();
  private points: readonly ChartPoint[] = [];

  /** `priceFormat`: the price scale's format, for an indicator over the price (its axis label reads as the candles'). */
  constructor(
    private readonly chart: IChartApi,
    private readonly priceFormat: () => PriceFormat,
  ) {}

  /** The tab's indicators now, in the model's order; their lines are drawn again over the points last given. */
  set(list: readonly ShownIndicator[]): void {
    const wanted = new Map(list.map((i) => [i.id, i]));
    // Gone, or in another place (a kind's pane is fixed, but an earlier pane's removal renumbers the later ones): its series go.
    for (const [id, h] of this.held) {
      const next = wanted.get(id);
      if (next && next.def === h.ind.def && next.pane === h.ind.pane) continue;
      for (const s of h.series.values()) this.chart.removeSeries(s);
      this.held.delete(id);
    }
    for (const ind of list) {
      const h = this.held.get(ind.id);
      if (h) {
        h.ind = ind;
        for (const [key, s] of h.series) s.applyOptions({ color: ind.colors[key], visible: !ind.hidden });
        continue;
      }
      const series = new Map<string, IndicatorSeries>();
      const isNewPane = ind.pane > 0 && ind.pane >= this.chart.panes().length;
      for (const o of ind.def.outputs) {
        const common = { color: ind.colors[o.key], visible: !ind.hidden, lastValueVisible: true, priceLineVisible: false, ...(ind.pane === 0 ? { priceFormat: this.priceFormat() } : {}) };
        series.set(o.key, o.style === 'histogram' ? this.chart.addSeries(HistogramSeries, common, ind.pane) : this.chart.addSeries(LineSeries, { ...common, lineWidth: 1, crosshairMarkerVisible: false }, ind.pane));
      }
      const panes = this.chart.panes();
      if (isNewPane) panes[ind.pane]?.setStretchFactor((panes[0]?.getStretchFactor() ?? 1) * PANE_SHARE);
      this.held.set(ind.id, { ind, series });
    }
    this.draw(this.points);
  }

  /** The price scale's format changed (a perp's decimals): the indicators over the price take it. */
  formatChanged(): void {
    for (const h of this.held.values()) if (h.ind.pane === 0) for (const s of h.series.values()) s.applyOptions({ priceFormat: this.priceFormat() });
  }

  /** Every indicator's lines over `points` (the chart's, as it shows them). */
  draw(points: readonly ChartPoint[]): void {
    this.points = points;
    this.drawn.clear();
    if (this.held.size === 0) return;
    const bars = barsOf(points);
    for (const [id, h] of this.held) {
      const lines = outputLines(h.ind, bars);
      this.drawn.set(id, lines);
      for (const [key, s] of h.series) s.setData((lines[key] ?? []).map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
    }
  }

  /** The lines last drawn for an indicator, by output key; empty for one not held. */
  lines(id: number): Record<string, LinePoint[]> {
    return this.drawn.get(id) ?? {};
  }

  /** How many series and panes are drawn (the page's test hooks on the chart). */
  counts(): { series: number; panes: number } {
    let series = 0;
    for (const h of this.held.values()) series += h.series.size;
    return { series, panes: this.chart.panes().length };
  }

  /**
   * Each pane's top and height in CSS pixels from the chart's top, for the legend's lines. The library lays its panes out on its next
   * animation frame after a pane is added or the chart resized, so the hook reads these again a frame later.
   */
  paneBoxes(): { top: number; height: number }[] {
    const out: { top: number; height: number }[] = [];
    let top = 0;
    for (const p of this.chart.panes()) {
      const height = p.getHeight();
      out.push({ top, height });
      // The panes' separator, a pixel between each two.
      top += height + 1;
    }
    return out;
  }
}
