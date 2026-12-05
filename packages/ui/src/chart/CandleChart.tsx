/**
 * The event page's candle chart (docs/screen.md, "The candle chart" and "The chart's lessons"): Lightweight Charts with its defaults,
 * candles and volume on a price axis fitted to the visible bars (or, one click away, the whole 0 to 100%) for the YES or the NO view, the six intervals, the owner's fills as markers, the close time and,
 * below 1d, each Eastern day's first bar as vertical lines. Each bar's closing bid and ask are two lines over the candles, on their
 * scale and grid, in colours the candles never use (the theme's bid and ask, the owner's choice of 2026-11-27, as they were hard to see
 * under the candles in the up and down colours), with no label or price line of their own and no say in the fitted axis; a quiet slot
 * carries them on and an empty side is a gap (`quote-lines.ts`). The tab's top bar's Bid/Ask chip shows or hides them, one choice for every
 * chart (`chart-quotes.ts`). The chart carries no controls of its own since the chart-first window (decision 54): the intervals, the YES or
 * NO view, the Bid/Ask chip and the price axis's Fit / 0–100% (`ScaleChips`, exported here) are the event tab's top bar's, and the tab
 * owns the interval and the view. What is drawn from the bars is worked out in `bar-grid.ts`, and the chart's own
 * decisions (the fit's timing, the markers, where a time sits) in `candle-model.ts`. The owner's resting orders and position (`owner`,
 * the event tab's account view) are price lines on the candle series (`owner-lines.ts`): read-only overlays (decision 53), always shown
 * (not the Bid/Ask chip's), labelled beside the line and on the price axis, moved or relabelled in place as they change, faded while the
 * account view is not available (as the account panel greys it), and with no part in the axis's fit; a visually hidden list repeats
 * them in words.
 *
 * The REST bars (`getCandles`) are read for the ticker and interval and merged with the live bars (`chart-live.ts`) under lesson 1. The
 * first view fits once the REST bars land, fits again a frame later if the applied range is off by more than a bar, and fits what it holds
 * after 10 s or a failed read (lessons 5 and 6). A hidden tab's chart has no size: a zero-size resize is skipped, and the fit that was due
 * waits for the next real one, so the chart is never rebuilt on re-show. `live: false` (a hidden tab) holds no live subscription, and the
 * bars are read again when it goes live. History on scroll (`chart-history.ts`): once the owner has scrolled or zoomed, a left edge near
 * the oldest bar reads the window before it, merged in with the view kept where it is; a reload keeps what was scrolled back to, unless
 * what is held ends before the reload's lookback, when it starts again (`reloadWindow`). The
 * window's style policy refuses the <style> element Lightweight Charts' attribution logo needs, so that is off, as in the ladder's chart
 * (the credit is in docs/import.md).
 *
 * The tab's indicators (decision 55, 170b) are drawn over the price or in panes below it, with their legend (`ChartIndicators.tsx`), over
 * the same points as the candles, in the view shown; its detectors run over its closed bars and mark their hits on the candles
 * (`ChartDetections.ts`). A tab with a detector on keeps its live bars while hidden (the event tab's `live`, 169a).
 */
import type { Bar, ChartInterval, ChartType, OwnerFill, WorkspaceDetector, WorkspaceIndicator } from '@improvedbroccoli/protocol';
import { candleStyle } from './chart-type';
import { DisplaySeries } from './display-series';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfo,
  HistogramSeries,
  LineSeries,
  type IChartApi,
  type IPriceLine,
  LineStyle,
  type IPrimitivePaneRenderer,
  type IPrimitivePaneView,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type ISeriesPrimitive,
  type Logical,
  type SeriesAttachedParameter,
  type SeriesType,
  type Time,
  type UTCTimestamp,
  type LogicalRange,
} from 'lightweight-charts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { liveClient } from '../channel';
import { Button } from '../controls';
import toolbar from '../controls/toolbar.module.css';
import { getCandles, getOwnerFills } from '../data';
import { useTimeZone } from '../settings';
import { canvasColors, useThemeVersion, withAlpha } from '../theme/theme';
import { formatCrosshair, formatTick, type TimeZoneSetting } from '../time-format';
import { dayBreaks, mergeLive, slotTime, toChartPoints, type ChartPoint } from './bar-grid';
import { appliedRangeOff, fitWindow, LOOKBACK_BARS, fillMarkers, FIT_WAIT_MS, REST_RETRY_MS, fitRange, fitStep, formatScalePercent, formatScaleTicks, logicalOf, lookback, MAX_REFITS, NOT_FITTED, RIGHT_OFFSET_BARS, tailFrom, type FitEvent, type FitState } from './candle-model';
import { answeredHistory, armHistory, askedHistory, failedHistory, mergeBars, olderWindow, ownersMove, prependedCount, reloadWindow, startHistory, type HistoryState } from './chart-history';
import { useLiveBars } from './chart-live';
import { quoteLine, quotePointAt, type QuotePoint, type QuoteSide } from './quote-lines';
import { setScaleMode, useScaleMode, type ScaleMode } from './chart-scale';
import { useQuotesShown } from './chart-quotes';
import { ownerLines, type OwnerOrders } from './owner-lines';
import { marketLines } from './market-lines';
import { useChartDetections } from './ChartDetections';
import { useChartIndicators, type IndicatorActions } from './ChartIndicators';
import { useChartDrawings } from '../drawing/ChartDrawings';
import { instrumentKey } from './chart-sync';
import { useChartSync } from './ChartSync';
import dr from '../drawing/ChartDrawings.module.css';
import s from './CandleChart.module.css';

export interface CandleChartProps {
  ticker: string | null;
  interval: ChartInterval;
  view: 'yes' | 'no';
  /** The market's close time, Unix seconds, or null: drawn as a vertical line. */
  closeTs: number | null;
  /** The market's open time, Unix seconds, or null when not known: history on scroll asks for nothing before it. */
  openTs?: number | null;
  /** False for a hidden tab: no live bars. */
  live: boolean;
  /** The account view's orders and positions, drawn as lines for this market; undefined or null draws none. */
  owner?: OwnerOrders | null;
  /** The account view is not available now (its last lists are kept): the lines are faded. */
  ownerStale?: boolean;
  /**
   * The market now: the live book's best YES bid and ask ($0.0001; null for a side not known), drawn across the chart as two dashed lines
   * with their prices on the axis (`market-lines.ts`), since the bid and ask lines are their history. Absent: no such lines.
   */
  market?: { yesBid: number | null; yesAsk: number | null };
  /** The tab's indicators (decision 55, 170b), and what their legend's buttons do. */
  indicators: readonly WorkspaceIndicator[];
  indicatorActions: IndicatorActions;
  /** The tab, for its detectors' announcements, the tab's detectors' switches (decision 55), and whether the chart is in view. */
  tabId: string;
  detectors: readonly WorkspaceDetector[];
  shown: boolean;
  /** The tab is the one in view, its market's chart shown, with no dialog open: the drawing keys (Alt+H, Alt+T, Escape) are its to take. */
  drawingKeys: boolean;
  /** The chart's type (decision 59: `chart-type.ts`), the tab's. */
  chartType: ChartType;
}

/** How often the owner's fills are read again while the chart is live (there is no push for them). */
const FILLS_REFRESH_MS = 20_000;

/** The most live bars kept to be merged again after the REST bars land or the view changes. */
const MAX_LIVE_BARS = 3000;

const percentFormat = { type: 'custom' as const, minMove: 0.01, formatter: formatScalePercent, tickmarksFormatter: formatScaleTicks };

/** The newest close among the points, the live price the fitted axis keeps in view, or null with none. */
const newestClose = (points: readonly ChartPoint[]): number | null => {
  for (let i = points.length - 1; i >= 0; i--) if (points[i]!.candle) return points[i]!.candle!.close;
  return null;
};

/** The price axis choices, in the order of the buttons. */
const SCALES: readonly { value: ScaleMode; label: string }[] = [
  { value: 'fit', label: 'Fit' },
  { value: 'full', label: '0–100%' },
];

/**
 * The price axis's Fit / 0–100% chips (`chart-scale.ts`: one choice for every chart, kept in local storage), for a tab's top bar: the
 * chart itself carries no controls since the chart-first window (decision 54); the event tab's top bar shows these.
 */
export function ScaleChips() {
  const scaleMode = useScaleMode();
  return (
    <div className={toolbar.group} role="group" aria-label="Price axis">
      {SCALES.map((m) => (
        <Button key={m.value} variant="chip" small pressed={m.value === scaleMode} data-testid={`chart-scale-${m.value}`} onClick={() => setScaleMode(m.value)}>
          {m.label}
        </Button>
      ))}
    </div>
  );
}

export interface VLine {
  logical: number;
  kind: 'close' | 'day';
}

/** Vertical lines (the close time, the day breaks) as a primitive of the candle series: Lightweight Charts has no line of its own for a time. The perp chart draws its day breaks with it. */
export class VerticalLines implements ISeriesPrimitive<Time> {
  private lines: VLine[] = [];
  private params: SeriesAttachedParameter<Time, SeriesType> | undefined;
  private readonly views: IPrimitivePaneView[] = [{ zOrder: () => 'bottom', renderer: () => ({ draw: (target) => this.draw(target) }) }];

  attached(params: SeriesAttachedParameter<Time, SeriesType>): void {
    this.params = params;
  }

  detached(): void {
    this.params = undefined;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  set(lines: VLine[]): void {
    this.lines = lines;
    this.params?.requestUpdate();
  }

  private draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
    const params = this.params;
    if (!params || this.lines.length === 0) return;
    const c = canvasColors();
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      context.lineWidth = 1;
      for (const line of this.lines) {
        const x = params.chart.timeScale().logicalToCoordinate(line.logical as Logical);
        if (x === null || x < 0 || x > mediaSize.width) continue;
        context.strokeStyle = line.kind === 'close' ? c.textSecondary : c.border;
        context.setLineDash(line.kind === 'close' ? [4, 4] : []);
        context.beginPath();
        context.moveTo(Math.round(x) + 0.5, 0);
        context.lineTo(Math.round(x) + 0.5, mediaSize.height);
        context.stroke();
      }
      context.setLineDash([]);
    });
  }
}

const candleOf = (p: ChartPoint) => (p.candle ? { time: p.time as UTCTimestamp, ...p.candle } : { time: p.time as UTCTimestamp });

/** A bid or ask point for its line series: whitespace with no value, and the segment leaving a point before a gap in no colour. */
const lineOf = (q: QuotePoint) =>
  q.value === undefined ? { time: q.time as UTCTimestamp } : q.gapAfter ? { time: q.time as UTCTimestamp, value: q.value, color: 'transparent' } : { time: q.time as UTCTimestamp, value: q.value };

/**
 * The bid's and the ask's lines: 2 px (the owner asked for 1.5, and the library takes whole pixels), no last-value label, price line or
 * crosshair marker, and no part in the axis's range (the fit is the trades'). The perp chart's are the same.
 */
export const QUOTE_LINE_WIDTH = 2;
const QUOTE_LINE = { lineWidth: QUOTE_LINE_WIDTH, priceFormat: percentFormat, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null } as const;

/** The price axis's least width in CSS px: wider than "100%", "62.74%" or a price tag, so the plot keeps its width. */
const PRICE_AXIS_MIN_PX = 64;

/** The owner's lines faded while the account view is not available, as the account panel greys its last view (0.45). */
const STALE_ALPHA = 0.45;

export function CandleChart({ ticker, interval, view, closeTs, openTs = null, live, owner = null, ownerStale = false, market, indicators, indicatorActions, tabId, detectors, shown, drawingKeys, chartType }: CandleChartProps) {
  const host = useRef<HTMLDivElement>(null);
  const zone = useTimeZone();
  const themeVersion = useThemeVersion();
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [reload, setReload] = useState(0);
  /** Reads of the bars that failed in a row, for the next try's wait. */
  const restFailures = useRef(0);
  const scaleMode = useScaleMode();
  const quotesShown = useQuotesShown();

  const chartRef = useRef<IChartApi | undefined>(undefined);
  const candles = useRef<ISeriesApi<'Candlestick'> | undefined>(undefined);
  const volume = useRef<ISeriesApi<'Histogram'> | undefined>(undefined);
  const quoteLines = useRef<Record<QuoteSide, ISeriesApi<'Line'>> | undefined>(undefined);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | undefined>(undefined);
  /** The drawn fills' prices, which the fitted axis keeps in view (review, 2026-11-24). */
  const markerPrices = useRef<number[]>([]);
  /** The market lines' prices, taken into the fitted axis with the markers'. */
  const marketPrices = useRef<number[]>([]);
  const lines = useRef<VerticalLines | undefined>(undefined);
  /** The owner's lines drawn on the candle series, by `OwnerLine.key`. */
  const priceLines = useRef(new Map<string, IPriceLine>());
  const marketPriceLines = useRef(new Map<string, IPriceLine>());
  const shownOwner = useMemo(() => ownerLines(ticker, view, owner), [ticker, view, owner]);
  /** The owner's own press and wheel: history on scroll's arming. */
  const gesture = useRef({ pressed: false, wheelMs: -Infinity });

  /** The chart's size, as last measured (0 while hidden), and a fit that was due while it had none. */
  const size = useRef({ w: 0, h: 0 });
  const needsFit = useRef(false);
  const fitToken = useRef(0);

  /** What the chart holds for the current ticker and interval. */
  const data = useRef<{ key: string; rest: Bar[] | null; live: Map<number, Bar>; points: ChartPoint[]; shownView: 'yes' | 'no'; fromTs: number; toTs: number; fit: FitState; history: HistoryState }>({
    key: '',
    rest: null,
    live: new Map(),
    points: [],
    shownView: view,
    fromTs: 0,
    toTs: 0,
    fit: NOT_FITTED,
    history: startHistory(''),
  });
  /** The older read in flight (its cancel) and the timer of its next try. */
  const older = useRef<{ cancel?: () => void; retry?: ReturnType<typeof setTimeout> }>({});
  const fills = useRef<OwnerFill[]>([]);
  /** What the effects read without being run again for it. */
  const now = useRef({ ticker, interval, view, closeTs, openTs, live, scaleMode, quotesShown, chartType });
  now.current = { ticker, interval, view, closeTs, openTs, live, scaleMode, quotesShown, chartType };
  /** The chart's type's series over the candles (none for candles: `display-series.ts`). */
  const display = useRef<DisplaySeries | undefined>(undefined);
  // An indicator over the price takes part in the fitted axis, as TradingView's do, but never stretches the 0–100% one (step 1's review).
  const ind = useChartIndicators({
    indicators,
    priceFormat: () => percentFormat,
    priceText: formatScalePercent,
    priceAutoscale: (base) => (now.current.scaleMode === 'full' ? null : base()),
    // The bell on an indicator's line: an alert on it (decision 58, 186a), by the drawings hook below.
    actions: { ...indicatorActions, onAlert: (id) => onIndicatorAlert(id) },
  });
  const { draw: drawIndicators, attach: attachIndicators, detach: detachIndicators, resized: indicatorsResized } = ind;
  const { draw: drawDetections, attach: attachDetections, detach: detachDetections, marksList } = useChartDetections({ tabId, ticker, interval, view, detectors, shown, themeVersion });
  const drw = useChartDrawings({
    tabId,
    ticker,
    interval,
    view,
    keys: drawingKeys,
    shown,
    themeVersion,
    // An indicator alert's bars at its own interval and view, read as the chart reads its own history (the REST bars).
    readPoints: (iv, v, fromTs, toTs) => {
      const t = now.current.ticker;
      if (!t) return null;
      const p = getCandles(t, iv, fromTs, toTs);
      return { promise: p.promise.then((bars) => toChartPoints(bars, iv, v, fromTs, toTs)), cancel: p.cancel };
    },
  });
  const onIndicatorAlert = (id: number) => {
    const i = indicators.find((x) => x.id === id);
    if (i) drw.alertOnIndicator(i);
  };
  const { draw: drawDrawings, attach: attachDrawings, detach: detachDrawings } = drw;
  // Crosshair and date range sync with the other charts in view (decision 60, 195a).
  const { attach: attachSync, detach: detachSync, moved: syncMoved } = useChartSync({ tabId, instrument: instrumentKey(ticker ?? '', view), interval, shown });

  /** The theme's colours on the chart and its series. */
  const applyTheme = useCallback(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const c = canvasColors();
    chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: c.bg }, textColor: c.text, fontFamily: c.font },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.border },
      timeScale: { borderColor: c.border },
    });
    candles.current?.applyOptions(candleStyle(now.current.chartType, c));
    display.current?.colours(c);
    quoteLines.current?.bid.applyOptions({ color: c.bid });
    quoteLines.current?.ask.applyOptions({ color: c.ask });
  }, []);

  /** Fits everything the chart holds; a frame later fits again if the applied range is off by more than a bar (lesson 5). */
  const fit = useCallback((refits: number) => {
    const chart = chartRef.current;
    if (!chart) return;
    if (size.current.w <= 0 || size.current.h <= 0) {
      needsFit.current = true; // a hidden chart is fitted when it is shown
      return;
    }
    needsFit.current = false;
    // The newest LOOKBACK_BARS (`fitWindow`): all of a first read up to that, its newest when it holds more (1m back to New York's midnight).
    const count = data.current.points.length;
    if (count > LOOKBACK_BARS) chart.timeScale().setVisibleLogicalRange(fitWindow(count) as LogicalRange);
    else chart.timeScale().fitContent();
    const token = ++fitToken.current;
    const win = host.current?.ownerDocument.defaultView ?? window;
    win.requestAnimationFrame(() => {
      if (chartRef.current !== chart || token !== fitToken.current) return;
      if (refits < MAX_REFITS && appliedRangeOff(chart.timeScale().getVisibleLogicalRange(), data.current.points.length, RIGHT_OFFSET_BARS)) fit(refits + 1);
    });
  }, []);

  /** The fills as markers and the close time and day breaks as lines, for the points now held. */
  const overlays = useCallback(() => {
    const { points } = data.current;
    const { interval: iv, view: v, closeTs: close } = now.current;
    const step = iv * 60;
    const c = canvasColors();
    const drawn = fillMarkers(fills.current, v, points, iv);
    markerPrices.current = drawn.map((m) => m.price);
    markers.current?.setMarkers(
      drawn.map((m) => ({ time: m.time as UTCTimestamp, position: m.position, price: m.price, shape: m.shape, color: m.tone === 'up' ? c.up : c.down, text: m.text })),
    );
    const out: VLine[] = [];
    if (iv < 1440) {
      for (const t of dayBreaks(points, iv, 'America/New_York')) {
        const logical = logicalOf(points, t, step);
        if (logical !== null) out.push({ logical, kind: 'day' });
      }
    }
    if (close !== null) {
      const logical = logicalOf(points, slotTime(close, iv), step);
      if (logical !== null) out.push({ logical, kind: 'close' });
    }
    lines.current?.set(out);
  }, []);

  /** Puts `next` into the series: only the changed tail when that is all that changed, everything otherwise (a changed view included, volume recoloured with it). */
  const show = useCallback(
    (next: ChartPoint[]) => {
      const held = data.current;
      const c = canvasColors();
      const volumeOf = (p: ChartPoint) => (p.candle ? { time: p.time as UTCTimestamp, value: p.volume, color: withAlpha(p.candle.close >= p.candle.open ? c.up : c.down, 0.5) } : { time: p.time as UTCTimestamp });
      const view = now.current.view;
      const from = tailFrom(held.points, next, held.shownView, view);
      held.points = next;
      held.shownView = view;
      const sides = ['bid', 'ask'] as const;
      if (from === null) {
        candles.current?.setData(next.map(candleOf) as never);
        volume.current?.setData(next.map(volumeOf) as never);
        for (const side of sides) quoteLines.current?.[side].setData(quoteLine(next, side).map(lineOf) as never);
      } else {
        // A line's point before the changed one may now lead into a gap or out of one: it is set again in place.
        for (let i = Math.max(from - 1, 0); i < next.length; i++) for (const side of sides) quoteLines.current?.[side].update(lineOf(quotePointAt(next, i, side)) as never, i < from);
        for (let i = from; i < next.length; i++) {
          candles.current?.update(candleOf(next[i]!) as never);
          volume.current?.update(volumeOf(next[i]!) as never);
        }
      }
      display.current?.setData(next, c);
      drawIndicators(next);
      drawDetections(next);
      drawDrawings(next);
      overlays();
    },
    [overlays, drawIndicators, drawDetections, drawDrawings],
  );

  /** The points from the bars held: the REST bars laid on the grid, then every live bar merged in (lesson 1). */
  const build = useCallback((): ChartPoint[] => {
    const held = data.current;
    const { interval: iv, view: v } = now.current;
    let points = held.rest ? toChartPoints(held.rest, iv, v, held.fromTs, held.toTs) : [];
    for (const bar of held.live.values()) points = mergeLive(points, bar, iv, v);
    return points;
  }, []);

  const step = useCallback(
    (event: FitEvent) => {
      const held = data.current;
      const r = fitStep(held.fit, event, held.points.length);
      held.fit = r.state;
      if (r.fit) fit(0);
    },
    [fit],
  );

  /** Drops the older read in flight and its next try; `key` starts history on scroll again. */
  const resetHistory = useCallback((key: string) => {
    older.current.cancel?.();
    clearTimeout(older.current.retry);
    older.current = {};
    data.current.history = startHistory(key);
  }, []);

  /**
   * History on scroll: reads the window `olderWindow` names, if any, and merges its bars in. The points prepended move the visible logical
   * range by as many, so the view stays on the same bars. A failed read is tried again after its wait and otherwise leaves the chart as it is.
   */
  const checkHistory = useCallback(
    function check(): void {
      const chart = chartRef.current;
      const held = data.current;
      const { ticker: t, interval: iv, openTs: open } = now.current;
      if (!chart || !t || held.rest === null || held.history.key !== held.key) return;
      const w = olderWindow(held.history, { range: chart.timeScale().getVisibleLogicalRange(), heldFromTs: held.fromTs, heldToTs: held.toTs, interval: iv, openTs: open, nowMs: Date.now() });
      if (!w) return;
      const key = held.key;
      held.history = askedHistory(held.history, w);
      const pending = getCandles(t, iv, w.fromTs, w.toTs);
      older.current.cancel = pending.cancel;
      pending.promise.then(
        (bars) => {
          const h = data.current;
          if (h.key !== key) return;
          older.current.cancel = undefined;
          const r = answeredHistory(h.history, w, bars, now.current.openTs);
          h.history = r.state;
          if (!r.merge || h.rest === null) return;
          h.rest = mergeBars(h.rest, bars, w);
          h.fromTs = Math.min(h.fromTs, w.fromTs);
          const scale = chartRef.current?.timeScale();
          const range = scale?.getVisibleLogicalRange() ?? null;
          const next = build();
          const shift = prependedCount(h.points, next);
          show(next);
          if (scale && range && shift > 0) scale.setVisibleLogicalRange({ from: range.from + shift, to: range.to + shift });
        },
        () => {
          const h = data.current;
          if (h.key !== key) return; // cancelled with its ticker or interval
          older.current.cancel = undefined;
          const r = failedHistory(h.history, w, Date.now());
          h.history = r.state;
          if (r.waitMs === null) return;
          clearTimeout(older.current.retry);
          older.current.retry = setTimeout(check, r.waitMs);
        },
      );
    },
    [show, build],
  );

  // Build the chart once; remove it when the component goes.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const chart = createChart(el, {
      // Lightweight Charts' attribution logo is styled by a <style> element the library injects, which the window's style policy
      // (`style-src 'self'`) refuses; the credit to TradingView is in docs/import.md.
      layout: { attributionLogo: false },
      autoSize: false,
      width: Math.max(el.clientWidth, 10),
      height: Math.max(el.clientHeight, 10),
      // A fixed least width: the axis is as wide as its widest label, and a label that changes width (the crosshair's as the mouse moves,
      // "58.6%" to "62.74%"; a fitted range's) would otherwise narrow or widen the plot and shift every bar sideways (seen 2026-11-24).
      rightPriceScale: { autoScale: true, scaleMargins: { top: 0.05, bottom: 0.2 }, minimumWidth: PRICE_AXIS_MIN_PX },
      timeScale: { timeVisible: true, secondsVisible: false, rightOffset: RIGHT_OFFSET_BARS },
    });
    // The price axis: the whole 0 to 100%, or the visible bars' range with the live price (the newest close) in it.
    const scaleProvider = (base: () => AutoscaleInfo | null): AutoscaleInfo | null => {
      if (now.current.scaleMode === 'full') return { priceRange: { minValue: 0, maxValue: 100 } };
      const b = base();
      const r = fitRange(b?.priceRange ? { min: b.priceRange.minValue, max: b.priceRange.maxValue } : null, newestClose(data.current.points), [...markerPrices.current, ...marketPrices.current]);
      // Nothing to fit (no trades yet): the whole scale, never the previous market's axis or the library's -0.5 to 0.5.
      return { priceRange: r ? { minValue: r.min, maxValue: r.max } : { minValue: 0, maxValue: 100 } };
    };
    // The candles first, then the bid and the ask, so the lines are drawn over the candles (the price axis is formatted by the lowest
    // series, the candles, as before).
    const candleSeries = chart.addSeries(CandlestickSeries, { priceFormat: percentFormat, borderVisible: false, autoscaleInfoProvider: scaleProvider });
    const quotesVisible = { visible: now.current.quotesShown };
    const bidSeries = chart.addSeries(LineSeries, { ...QUOTE_LINE, ...quotesVisible });
    const askSeries = chart.addSeries(LineSeries, { ...QUOTE_LINE, ...quotesVisible });
    const volumeSeries = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: 'volume', lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const verticals = new VerticalLines();
    candleSeries.attachPrimitive(verticals);
    chartRef.current = chart;
    candles.current = candleSeries;
    volume.current = volumeSeries;
    quoteLines.current = { bid: bidSeries, ask: askSeries };
    lines.current = verticals;
    markers.current = createSeriesMarkers(candleSeries, []);
    // The type's series (decision 59), just under the see-through candles, so the lines, the marks and the drawings are drawn over it.
    display.current = new DisplaySeries(chart, () => percentFormat, () => candles.current);
    display.current.setType(now.current.chartType, canvasColors(), []);
    applyTheme();
    attachIndicators(chart);
    attachDetections(chart, candleSeries);
    attachDrawings(chart, candleSeries);
    attachSync(chart, candleSeries, () => data.current.points, () => {
      data.current.history = armHistory(data.current.history);
    });

    // A hidden chart has no size: skip a resize to nothing, and fit on the first real one if a fit was due meanwhile.
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      size.current = { w, h };
      if (w <= 0 || h <= 0) return;
      chart.resize(w, h);
      indicatorsResized();
      if (needsFit.current) fit(0);
    };
    measure();
    const observer = new (el.ownerDocument.defaultView?.ResizeObserver ?? ResizeObserver)(measure);
    observer.observe(el);
    // History on scroll: the owner's own scroll or zoom arms it (the first view's fit leaves the left edge on the oldest bar, which must not
    // read by itself): a change of the visible range during a press on the chart, or just after a wheel (`ownersMove`), so a plain click or
    // a drag on the price axis arms nothing. Each change of the visible range checks it.
    const win = el.ownerDocument.defaultView ?? window;
    const g = gesture.current;
    const press = () => {
      g.pressed = true;
    };
    const release = () => {
      g.pressed = false;
    };
    const wheel = () => {
      g.wheelMs = performance.now();
    };
    const rangeChanged = () => {
      if (ownersMove(g.pressed, g.wheelMs, performance.now())) {
        data.current.history = armHistory(data.current.history);
        syncMoved(g.pressed, g.wheelMs);
      }
      checkHistory();
    };
    el.addEventListener('pointerdown', press, true);
    win.addEventListener('pointerup', release, true);
    win.addEventListener('pointercancel', release, true);
    el.addEventListener('wheel', wheel, { capture: true, passive: true });
    chart.timeScale().subscribeVisibleLogicalRangeChange(rangeChanged);
    return () => {
      observer.disconnect();
      el.removeEventListener('pointerdown', press, true);
      win.removeEventListener('pointerup', release, true);
      win.removeEventListener('pointercancel', release, true);
      el.removeEventListener('wheel', wheel, true);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(rangeChanged);
      resetHistory('');
      priceLines.current.clear(); // they go with the series
      detachIndicators();
      detachDetections();
      detachDrawings();
      detachSync();
      chart.remove();
      chartRef.current = candles.current = volume.current = markers.current = lines.current = quoteLines.current = display.current = undefined as never;
      data.current = { ...data.current, key: '', points: [], rest: null, live: new Map(), fit: NOT_FITTED };
    };
  }, [applyTheme, fit, checkHistory, resetHistory, attachIndicators, detachIndicators, indicatorsResized, attachDetections, detachDetections, attachDrawings, detachDrawings, attachSync, detachSync, syncMoved]);

  // The theme's colours, the time zone and, for the daily bars, the date-only labels.
  useEffect(() => {
    applyTheme();
    chartRef.current?.applyOptions({
      timeScale: { tickMarkFormatter: (time: Time, mark: number) => formatTick(time as number, mark, zone as TimeZoneSetting, interval === 1440) },
      localization: { timeFormatter: (time: Time) => formatCrosshair(time as number, zone as TimeZoneSetting, interval === 1440) },
    });
    overlays();
  }, [themeVersion, zone, interval, applyTheme, overlays]);

  // The REST bars for the ticker and interval. A new ticker or interval starts again (and fits again); a reload keeps the view, unless
  // what is held ends before its lookback (`reloadWindow`).
  useEffect(() => {
    const held = data.current;
    const key = `${ticker ?? ''}|${interval}`;
    const fresh = held.key !== key;
    if (fresh) {
      restFailures.current = 0;
      held.key = key;
      held.rest = null;
      held.live.clear();
      held.fit = NOT_FITTED;
      resetHistory(key);
      show([]);
      fills.current = [];
      overlays();
    }
    if (!ticker) {
      setStatus('idle');
      return;
    }
    const w = lookback(interval, Date.now() / 1000);
    if (fresh) setStatus('loading');
    // A hidden tab holding nothing reads nothing: going live runs this again (the `reload` below), so 10 restored tabs don't queue ahead of the one in view.
    if (!now.current.live && held.rest === null && held.points.length === 0) return;
    let stale = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (!stale) step('timeout');
    }, FIT_WAIT_MS);
    const pending = getCandles(ticker, interval, w.fromTs, w.toTs);
    pending.promise.then(
      (bars) => {
        if (stale) return;
        clearTimeout(timer);
        restFailures.current = 0;
        // What is held is the span the landed reads covered (a failed read covers nothing). A reload keeps the bars scrolled back to, and
        // so the view's place, while what is held reaches the lookback's start; otherwise the stretch between was never read, so the
        // bars start again with history on scroll and the first view's fit, as for a new ticker (`reloadWindow`).
        const r = reloadWindow(held.rest === null ? null : { fromTs: held.fromTs, toTs: held.toTs }, w);
        if (r.restart && held.rest !== null) {
          resetHistory(key);
          held.fit = NOT_FITTED;
        }
        held.rest = r.restart || held.rest === null ? bars : mergeBars(held.rest, bars, w);
        held.fromTs = r.span.fromTs;
        held.toTs = r.span.toTs;
        show(build());
        setStatus('ready');
        step('rest');
      },
      () => {
        if (stale) return;
        clearTimeout(timer);
        setStatus(data.current.points.length > 0 ? 'ready' : 'failed');
        step('rest-failed');
        // Tried again by itself, sooner first: a read can fail at a start, before the core's storage is up, and the chart stayed blank
        // until the interval changed (the owner, 2026-11-25). The view is kept, as for any reload.
        const wait = REST_RETRY_MS[Math.min(restFailures.current, REST_RETRY_MS.length - 1)]!;
        restFailures.current += 1;
        retry = setTimeout(() => {
          if (!stale) setReload((n) => n + 1);
        }, wait);
      },
    );
    return () => {
      stale = true;
      clearTimeout(timer);
      clearTimeout(retry);
      pending.cancel();
    };
  }, [ticker, interval, reload, show, build, step, overlays, resetHistory]);

  // The owner's fills: read with the bars, and again now and then while the chart is live (no push tells of them).
  useEffect(() => {
    if (!ticker) return;
    // Nothing held and not live: going live runs this effect again, which reads then.
    if (!live && data.current.rest === null && data.current.points.length === 0) return;
    let stale = false;
    const cancels = new Set<() => void>();
    let inFlight = false;
    const read = () => {
      if (inFlight) return; // a slow read is not queued behind by the next tick
      inFlight = true;
      const { fromTs } = lookback(now.current.interval, Date.now() / 1000);
      const pending = getOwnerFills(ticker, fromTs);
      cancels.add(pending.cancel);
      const settle = () => {
        inFlight = false;
        cancels.delete(pending.cancel);
      };
      pending.promise.then(
        (list) => {
          settle();
          if (stale) return;
          fills.current = list;
          overlays();
        },
        settle, // no fills drawn: the markers are an extra
      );
    };
    read();
    const timer = live ? setInterval(read, FILLS_REFRESH_MS) : undefined;
    return () => {
      stale = true;
      for (const cancel of cancels) cancel();
      if (timer !== undefined) clearInterval(timer);
    };
  }, [ticker, interval, reload, live, overlays]);

  // The YES or NO view: the same bars, laid out again; the view stays where it is.
  useEffect(() => {
    const held = data.current;
    if (held.key === '' || (held.rest === null && held.live.size === 0)) return;
    show(build());
  }, [view, show, build]);

  // The chart's type (decision 59): the candles see-through under any other, and its series made afresh over them, the points kept.
  useEffect(() => {
    const c = canvasColors();
    candles.current?.applyOptions(candleStyle(chartType, c));
    display.current?.setType(chartType, c, data.current.points);
  }, [chartType]);

  // The axis choice (fit or 0–100%): the series' options are applied again so the scale is worked out again.
  useEffect(() => {
    candles.current?.applyOptions({ priceFormat: percentFormat });
  }, [scaleMode]);

  // The Bid/Ask chip: the lines shown or hidden (they hold their points either way).
  useEffect(() => {
    quoteLines.current?.bid.applyOptions({ visible: quotesShown });
    quoteLines.current?.ask.applyOptions({ visible: quotesShown });
  }, [quotesShown]);

  // The close time moves the line only.
  useEffect(() => overlays(), [closeTs, overlays]);

  // The owner's orders and position: a line kept by its key is moved or relabelled, a new one is made, one that went is removed. An order
  // is solid in its side's colour, the position dashed in the neutral grey.
  useEffect(() => {
    const series = candles.current;
    if (!series) return;
    const c = canvasColors();
    const held = priceLines.current;
    const keep = new Set<string>();
    for (const l of shownOwner) {
      const base = l.tone === 'bid' ? c.bid : l.tone === 'ask' ? c.ask : c.textSecondary;
      const color = ownerStale ? withAlpha(base, STALE_ALPHA) : base;
      const lineStyle = l.tone === 'position' ? LineStyle.Dashed : LineStyle.Solid;
      const options = { price: l.price, color, lineWidth: 1 as const, lineStyle, axisLabelVisible: true, title: l.title };
      keep.add(l.key);
      const line = held.get(l.key);
      if (line) line.applyOptions(options);
      else held.set(l.key, series.createPriceLine(options));
    }
    for (const [key, line] of held) {
      if (keep.has(key)) continue;
      series.removePriceLine(line);
      held.delete(key);
    }
  }, [shownOwner, ownerStale, themeVersion]);

  // The market now, across the chart: the live book's best bid and ask, dashed and thin in their sides' colours (the bid and ask lines are
  // their history). Their prices show on the axis; they carry no label inside the plot, which the library draws at its right edge, over the
  // newest bars' fill markers.
  const marketBid = market?.yesBid ?? null;
  const marketAsk = market?.yesAsk ?? null;
  useEffect(() => {
    const series = candles.current;
    if (!series) return;
    const c = canvasColors();
    const held = marketPriceLines.current;
    const keep = new Set<string>();
    const shown = marketLines(marketBid, marketAsk, view);
    // The fitted axis takes them in (price lines aren't part of the library's own autoscale), so today's market is never off the plot.
    marketPrices.current = shown.map((l) => l.price);
    for (const l of shown) {
      const options = { price: l.price, color: withAlpha(l.tone === 'bid' ? c.bid : c.ask, 0.7), lineWidth: 1 as const, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true, title: '' };
      keep.add(l.key);
      const line = held.get(l.key);
      if (line) line.applyOptions(options);
      else held.set(l.key, series.createPriceLine(options));
    }
    for (const [key, line] of held) {
      if (keep.has(key)) continue;
      series.removePriceLine(line);
      held.delete(key);
    }
  }, [marketBid, marketAsk, view, themeVersion]);


  // Live bars, while the chart is live; a hidden tab holds none, so the bars are read again when it goes live (and after a lost port).
  const wasLive = useRef(live);
  useEffect(() => {
    if (live && !wasLive.current) setReload((n) => n + 1);
    wasLive.current = live;
  }, [live]);
  useLiveBars(liveClient, ticker, interval, live, {
    onBars: (bars) => {
      const held = data.current;
      let points = held.points;
      for (const bar of bars) {
        held.live.set(bar.time, bar);
        points = mergeLive(points, bar, now.current.interval, now.current.view);
      }
      while (held.live.size > MAX_LIVE_BARS) held.live.delete(held.live.keys().next().value as number);
      show(points);
      step('live');
    },
    onReset: () => setReload((n) => n + 1),
  });

  const statusText = status === 'idle' ? 'no market selected' : status === 'loading' ? 'loading' : status === 'failed' ? "couldn't read the bars" : null;

  return (
    <div className={s.root} data-testid="candle-chart">
      <div className={dr.row}>
        {drw.toolbar}
        <div className={s.plot}>
          <div ref={host} className={s.host} />
          {ind.paneLegends}
          {marksList}
          {drw.wordsList}
          {drw.dialog}
          {drw.panel}
          <div className={s.corner}>
            {ind.priceLegend}
            {statusText !== null && <div className={s.status}>{statusText}</div>}
            {drw.note !== null && <div className={s.status}>{drw.note}</div>}
          </div>
          {shownOwner.length > 0 && (
            <ul className={s.srOnly} aria-label="Your orders and position on the chart" data-testid="chart-owner-lines">
              {shownOwner.map((l) => (
                <li key={l.key}>{l.text}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
