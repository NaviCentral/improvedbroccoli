/**
 * The perp tab's chart (docs/plan.md, "The chart, read-only, in detail", step 4): Lightweight Charts with its defaults, as the event
 * page's candle chart is (`chart/CandleChart.tsx`): candles and volume in the underlying's price, each bar's closing bid and ask as two
 * lines over the candles in the theme's bid and ask colours, which the candles never use (no label, no price line, no say in the axis's
 * range; an empty side a gap), shown or hidden by the Bid/Ask chip with every other chart (`chart/chart-quotes.ts`), the six
 * intervals (chosen in the tab's top bar, `PerpTopBar`, which also holds the chip), each New York day's first bar as a vertical line
 * below 1d (lesson 4, the event chart's `VerticalLines`), and a line over the plot giving the crosshair's price as the underlying's and
 * per contract. The owner's open position (`perp-position-lines.ts`, read-only: no order path) is a dashed price line per subaccount at
 * its entry, in the up colour for a long and the down colour for a short, titled on the plot and labelled on the axis, and the same line
 * in words at the plot's top left, so it reads while the entry is off the visible range. The price axis is the library's own fit of the
 * visible bars (a perp's price has no 0 to 100% to clamp to; a position's entry has no say in it). What is drawn is worked out in
 * `perp-chart-model.ts`.
 *
 * The bars are read for the ticker and interval once the market's spec is known (`getCandles`), then the latest candles every 5 s while
 * the tab is shown, merged in (lesson 1) and drawn again from the read's first slot, so a bar Kalshi served late is drawn. Both reads
 * reach now, so the last candle is the one in progress, its trades so far (Kalshi serves it then: docs/kalshi-facts.md); after a hide
 * longer than the first read's 400 bars the chart reads afresh. The first view fits once the bars land, again a frame later when the
 * applied range is off, and fits what it holds after 10 s or a failed read (lessons 5 and 6). A hidden tab's chart has no size: a
 * zero-size resize is skipped and a fit that was due waits for the next real one. History on scroll (`chart/chart-history.ts`): once the
 * owner has scrolled or zoomed, a left edge near the oldest bar reads the 400 bars before it, merged in with the view kept where it is,
 * an empty reply a quiet stretch (`answeredPerpHistory`). A hidden tab reads nothing, a history retry included, unless one of its
 * detectors is on (`watching`, 169a): then its first read and its latest candles, every 30 s, go on while it is hidden, so its hits are announced. A change in the market's
 * numbers sets every point again. The attribution logo is off, as in the event chart (the window's style policy refuses its <style>; the
 * credit is in docs/import.md).
 *
 * The tab's indicators (decision 55, 170b) are drawn over the price or in panes below it, with their legend (`chart/ChartIndicators.tsx`),
 * over the same points as the candles; its detectors run over its closed bars and mark their hits on the candles
 * (`chart/ChartDetections.ts`). A bar is closed as of the time the read that brought it was asked, not answered: a read asked before a
 * bar's close and answered after it brings the bar as it was then, not its close (171a).
 */
import type { ChartInterval, ChartType, PerpBar, PerpFunding, PerpPremium, WorkspaceDetector, WorkspaceIndicator } from '@improvedbroccoli/protocol';
import { candleStyle } from '../chart/chart-type';
import { DisplaySeries } from '../chart/display-series';
import { CandlestickSeries, ColorType, createChart, HistogramSeries, LineSeries, LineStyle, type IChartApi, type IPriceLine, type ISeriesApi, type MouseEventParams, type Time, type UTCTimestamp, type LogicalRange } from 'lightweight-charts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Pending } from '../data';
import { useTimeZone } from '../settings';
import { canvasColors, useThemeVersion, withAlpha } from '../theme/theme';
import { formatCrosshair, formatTick, type TimeZoneSetting } from '../time-format';
import { dayBreaks, type ChartPoint } from '../chart/bar-grid';
import { QUOTE_LINE_WIDTH, VerticalLines, type VLine } from '../chart/CandleChart';
import { useChartDetections } from '../chart/ChartDetections';
import { useChartDrawings } from '../drawing/ChartDrawings';
import { instrumentKey } from '../chart/chart-sync';
import { useChartSync } from '../chart/ChartSync';
import { useAlertWatched } from '../drawing/alert-watch';
import dr from '../drawing/ChartDrawings.module.css';
import { useChartIndicators, type IndicatorActions } from '../chart/ChartIndicators';
import { watching } from '../chart/detection-model';
import { useQuotesShown } from '../chart/chart-quotes';
import { appliedRangeOff, fitWindow, LOOKBACK_BARS, FIT_WAIT_MS, fitStep, logicalOf, lookback, MAX_REFITS, NOT_FITTED, REST_RETRY_MS, RIGHT_OFFSET_BARS, type FitEvent, type FitState } from '../chart/candle-model';
import { armHistory, askedHistory, failedHistory, olderWindow, ownersMove, prependedCount, startHistory, type HistoryState } from '../chart/chart-history';
import { quotePointAt, type QuotePoint, type QuoteSide } from '../chart/quote-lines';
import { answeredPerpHistory, CANDLES_HIDDEN_POLL_MS, CANDLES_POLL_MS, closedAsOf, FUNDING_POLL_MS, fundingWindow, latestWindow, mergedFundings, mergedPremium, mergePerpBars, NO_FUNDINGS, NO_PREMIUM, perpOwnReads, PREMIUM_POLL_MS, premiumWindows, redrawFrom, toPerpPoints, withFunding, withPremium, type FundingsHeld, type PremiumHeld, type Redraw } from './perp-chart-model';
import type { MarkLine } from './perp-marks';
import type { PositionLine } from './perp-position-lines';
import { crosshairText, formatNumber, type PerpPriceSpec } from './perp-price';
import s from './PerpTab.module.css';

export type GetPerpCandles = (ticker: string, interval: ChartInterval, fromTs: number, toTs: number) => Pending<PerpBar[]>;

export interface PerpChartProps {
  ticker: string;
  interval: ChartInterval;
  /** The market's price spec; null until the market is read (nothing is read or drawn before it). */
  spec: PerpPriceSpec | null;
  /** False for a hidden tab: nothing is read. */
  shown: boolean;
  /** The market read said there is no such perp: the chart says so instead of loading. */
  missing?: boolean;
  getCandles: GetPerpCandles;
  /** The fundings paid in [fromTs, toTs), Unix seconds, oldest first (the Funding Rate indicator's; decision 58). */
  getFunding(ticker: string, fromTs: number, toTs: number): Pending<PerpFunding[]>;
  /** The premium index over [fromTs, toTs), Unix seconds, at most an hour, each minute's last value (the Premium Index indicator's; decision 58, 184a). */
  getPremium(ticker: string, fromTs: number, toTs: number): Pending<PerpPremium[]>;
  /** The owner's open position in this perp, a line per subaccount. */
  positions: PositionLine[];
  /** The marks' and the index's lines switched on, at their current values (decision 58, 185a: `perp-marks.ts`). */
  marks: readonly MarkLine[];
  /** The chart's type (decision 59: `chart/chart-type.ts`), the tab's. */
  chartType: ChartType;
  /** The tab's indicators (decision 55, 170b), and what their legend's buttons do. */
  indicators: readonly WorkspaceIndicator[];
  indicatorActions: IndicatorActions;
  /** The tab, for its detectors' announcements, and the tab's detectors' switches (decision 55). */
  tabId: string;
  detectors: readonly WorkspaceDetector[];
  /** The tab is the one in view, with no dialog open: the drawing keys (Alt+H, Alt+T, Escape) are its to take. */
  drawingKeys: boolean;
}

const candleOf = (p: ChartPoint) => (p.candle ? { time: p.time as UTCTimestamp, ...p.candle } : { time: p.time as UTCTimestamp });
const lineOf = (q: QuotePoint) =>
  q.value === undefined ? { time: q.time as UTCTimestamp } : q.gapAfter ? { time: q.time as UTCTimestamp, value: q.value, color: 'transparent' } : { time: q.time as UTCTimestamp, value: q.value };

/** The series' price format for a spec: the underlying's price at its decimals. */
const priceFormatOf = (spec: PerpPriceSpec | null) => {
  const d = spec?.underlyingDecimals ?? 2;
  return { type: 'custom' as const, minMove: 10 ** -d, formatter: (v: number) => formatNumber(v, d) };
};

/** The price axis's least width in CSS px, so a label that changes width doesn't shift the plot (as the event chart's). */
const PRICE_AXIS_MIN_PX = 72;

export function PerpChart({ ticker, interval, spec, shown, missing = false, getCandles, getFunding, getPremium, positions, marks, chartType, indicators, indicatorActions, tabId, detectors, drawingKeys }: PerpChartProps) {
  const host = useRef<HTMLDivElement>(null);
  const zone = useTimeZone();
  const themeVersion = useThemeVersion();
  const quotesShown = useQuotesShown();
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [legend, setLegend] = useState('');
  const [reload, setReload] = useState(0);
  const failures = useRef(0);

  const chartRef = useRef<IChartApi | undefined>(undefined);
  const candles = useRef<ISeriesApi<'Candlestick'> | undefined>(undefined);
  const volume = useRef<ISeriesApi<'Histogram'> | undefined>(undefined);
  const quoteLines = useRef<Record<QuoteSide, ISeriesApi<'Line'>> | undefined>(undefined);
  const dayLines = useRef<VerticalLines | undefined>(undefined);
  const positionLines = useRef<IPriceLine[]>([]);
  const markLines = useRef<IPriceLine[]>([]);
  const size = useRef({ w: 0, h: 0 });
  const needsFit = useRef(false);
  const fitToken = useRef(0);

  /**
   * `quietSec`: how long the empty history replies in a row just before what is held covered (`answeredPerpHistory`). `askedSec`: when the
   * read that brought the newest bars held was asked (Unix seconds), which the detectors judge the bars closed by, less a grace (`closedAsOf`).
   */
  const data = useRef<{ key: string; bars: PerpBar[] | null; points: ChartPoint[]; fromTs: number; toTs: number; fit: FitState; history: HistoryState; quietSec: number; askedSec: number }>({
    key: '',
    bars: null,
    points: [],
    fromTs: 0,
    toTs: 0,
    fit: NOT_FITTED,
    history: startHistory(''),
    quietSec: 0,
    askedSec: 0,
  });
  const older = useRef<{ cancel?: () => void; retry?: ReturnType<typeof setTimeout> }>({});
  const now = useRef({ ticker, interval, spec, shown, getCandles, getFunding, getPremium, quotesShown, positions, marks, chartType });
  now.current = { ticker, interval, spec, shown, getCandles, getFunding, getPremium, quotesShown, positions, marks, chartType };
  /** The chart's type's series over the candles (none for candles: `display-series.ts`). */
  const display = useRef<DisplaySeries | undefined>(undefined);
  /** The perp's fundings held (the Funding Rate indicator's; decision 58), and the perp they are: none for another. */
  const fundings = useRef<{ ticker: string; held: FundingsHeld }>({ ticker: '', held: NO_FUNDINGS });
  const fundingsOf = (t: string): readonly PerpFunding[] => (fundings.current.ticker === t ? fundings.current.held.list : []);
  /** The perp's premium index minutes held (the Premium Index indicator's; decision 58, 184a), and the perp they are. */
  const premium = useRef<{ ticker: string; held: PremiumHeld }>({ ticker: '', held: NO_PREMIUM });
  const premiumOf = (t: string): readonly PerpPremium[] => (premium.current.ticker === t ? premium.current.held.list : []);
  /** The bars' points with what the perp's own indicators read: each bar's funding rate and premium index. */
  const withPerpOwn = (pts: ChartPoint[], t: string, iv: ChartInterval): ChartPoint[] => withPremium(withFunding(pts, fundingsOf(t)), premiumOf(t), iv);
  const ind = useChartIndicators({
    indicators,
    priceFormat: () => priceFormatOf(now.current.spec),
    priceText: (v) => formatNumber(v, now.current.spec?.underlyingDecimals ?? 2),
    // The bell on an indicator's line: an alert on it (decision 58, 186a), by the drawings hook below.
    actions: { ...indicatorActions, onAlert: (id) => onIndicatorAlert(id) },
  });
  const { draw: drawIndicators, attach: attachIndicators, detach: detachIndicators, resized: indicatorsResized, formatChanged: indicatorsFormatChanged } = ind;
  const { draw: drawDetections, attach: attachDetections, detach: detachDetections, marksList } = useChartDetections({ tabId, ticker, interval, view: 'yes', detectors, shown, themeVersion });
  const drw = useChartDrawings({
    tabId,
    ticker,
    interval,
    view: 'yes',
    keys: drawingKeys,
    shown,
    themeVersion,
    // An indicator alert's bars at its own interval, read as the chart reads its own (once the spec is known).
    readPoints: (iv, _view, fromTs, toTs) => {
      const { ticker: t, spec: sp, getCandles: read } = now.current;
      if (!sp) return null;
      const p = read(t, iv, fromTs, toTs);
      return { promise: p.promise.then((bars) => withPerpOwn(toPerpPoints(bars, iv, sp, fromTs, toTs), t, iv)), cancel: p.cancel };
    },
  });
  const onIndicatorAlert = (id: number) => {
    const i = indicators.find((x) => x.id === id);
    if (i) drw.alertOnIndicator(i);
  };
  const alertWatched = useAlertWatched(ticker);
  const { draw: drawDrawings, attach: attachDrawings, detach: detachDrawings } = drw;
  // Crosshair and date range sync with the other charts in view (decision 60, 195a).
  const { attach: attachSync, detach: detachSync, moved: syncMoved } = useChartSync({ tabId, instrument: instrumentKey(ticker, 'yes'), interval, shown });
  // A tab with a detector on reads its bars while hidden too (169a).
  const reading = shown || watching(detectors) || alertWatched;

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

  /** The position's lines drawn afresh on the candles: the held ones removed, the current ones made in the theme's colours. */
  const drawPositions = useCallback(() => {
    const series = candles.current;
    if (!series) return;
    for (const line of positionLines.current) series.removePriceLine(line);
    const c = canvasColors();
    positionLines.current = now.current.positions.map((l) =>
      series.createPriceLine({ price: l.price, color: l.side === 'long' ? c.up : c.down, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: l.title }),
    );
  }, []);

  /**
   * The marks' and the index's lines (decision 58, 185a) drawn afresh on the candles: solid and thin, the settlement mark in the accent,
   * the liquidation mark in the falling colour, the index in the secondary text's, each titled on the price axis.
   */
  const drawMarks = useCallback(() => {
    const series = candles.current;
    if (!series) return;
    for (const line of markLines.current) series.removePriceLine(line);
    const c = canvasColors();
    const colour = { mark: c.accent, liquidation: c.down, index: c.textSecondary } as const;
    markLines.current = now.current.marks.map((l) => series.createPriceLine({ price: l.price, color: colour[l.kind], lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: true, title: l.title }));
  }, []);

  const fit = useCallback((refits: number) => {
    const chart = chartRef.current;
    if (!chart) return;
    if (size.current.w <= 0 || size.current.h <= 0) {
      needsFit.current = true;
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

  /**
   * Puts `next` into the series from where `redrawFrom` says (the points older than the old last one updated in place), or all of it when
   * it says so.
   */
  const show = useCallback((next: ChartPoint[], redraw: Redraw = 'tail') => {
    const held = data.current;
    const c = canvasColors();
    const volumeOf = (p: ChartPoint) => (p.candle ? { time: p.time as UTCTimestamp, value: p.volume, color: withAlpha(p.candle.close >= p.candle.open ? c.up : c.down, 0.5) } : { time: p.time as UTCTimestamp });
    const from = redrawFrom(held.points, next, now.current.interval, redraw);
    const last = held.points.length - 1;
    held.points = next;
    // Each New York day's first bar, below 1d (lesson 4), as the event chart draws them.
    const iv = now.current.interval;
    const breaks: VLine[] = [];
    if (iv < 1440) {
      for (const t of dayBreaks(next, iv, 'America/New_York')) {
        const logical = logicalOf(next, t, iv * 60);
        if (logical !== null) breaks.push({ logical, kind: 'day' });
      }
    }
    dayLines.current?.set(breaks);
    const sides = ['bid', 'ask'] as const;
    drawIndicators(next);
    drawDetections(next, closedAsOf(held.askedSec));
    drawDrawings(next, closedAsOf(held.askedSec));
    display.current?.setData(next, c);
    if (from === null) {
      candles.current?.setData(next.map(candleOf) as never);
      volume.current?.setData(next.map(volumeOf) as never);
      for (const side of sides) quoteLines.current?.[side].setData(next.map((_, i) => lineOf(quotePointAt(next, i, side))) as never);
      return;
    }
    // A line point's colour depends on the point after it (a gap), so the lines start one point earlier.
    for (let i = Math.max(from - 1, 0); i < next.length; i++) for (const side of sides) quoteLines.current?.[side].update(lineOf(quotePointAt(next, i, side)) as never, i < last);
    for (let i = from; i < next.length; i++) {
      candles.current?.update(candleOf(next[i]!) as never, i < last);
      volume.current?.update(volumeOf(next[i]!) as never, i < last);
    }
  }, [drawIndicators, drawDetections, drawDrawings]);

  const build = useCallback((): ChartPoint[] => {
    const held = data.current;
    const sp = now.current.spec;
    return held.bars && sp ? withPerpOwn(toPerpPoints(held.bars, now.current.interval, sp, held.fromTs, held.toTs), now.current.ticker, now.current.interval) : [];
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

  const resetHistory = useCallback((key: string) => {
    older.current.cancel?.();
    clearTimeout(older.current.retry);
    older.current = {};
    data.current.history = startHistory(key);
    data.current.quietSec = 0;
  }, []);

  /** Drops what is held for `key` (a new ticker or interval, or a hide too long for the latest candles' read): the next read is a first one. */
  const startOver = useCallback(
    (key: string) => {
      const held = data.current;
      failures.current = 0;
      held.key = key;
      held.bars = null;
      held.fit = NOT_FITTED;
      resetHistory(key);
      show([]);
      setStatus('loading');
    },
    [resetHistory, show],
  );

  /** History on scroll, as the event chart's: the window `olderWindow` names, merged in with the view kept on the same bars. */
  const checkHistory = useCallback(
    function check(): void {
      const chart = chartRef.current;
      const held = data.current;
      const { ticker: t, interval: iv, shown: visible, getCandles: read } = now.current;
      // A hidden tab reads nothing: a retry that falls due while hidden waits for the view's next ask, or the re-show.
      if (!chart || !visible || held.bars === null || held.history.key !== held.key) return;
      const w = olderWindow(held.history, { range: chart.timeScale().getVisibleLogicalRange(), heldFromTs: held.fromTs, heldToTs: held.toTs, interval: iv, openTs: null, nowMs: Date.now() });
      if (!w) return;
      const key = held.key;
      held.history = askedHistory(held.history, w);
      const pending = read(t, iv, w.fromTs, w.toTs);
      older.current.cancel = pending.cancel;
      pending.promise.then(
        (bars) => {
          const h = data.current;
          if (h.key !== key) return;
          older.current.cancel = undefined;
          const r = answeredPerpHistory(h.history, w, bars, h.quietSec);
          h.history = r.state;
          h.quietSec = r.quietSec;
          if (!r.merge || h.bars === null) return;
          h.bars = mergePerpBars(h.bars, bars, w);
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
          if (h.key !== key) return;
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
      layout: { attributionLogo: false },
      autoSize: false,
      width: Math.max(el.clientWidth, 10),
      height: Math.max(el.clientHeight, 10),
      rightPriceScale: { autoScale: true, scaleMargins: { top: 0.05, bottom: 0.2 }, minimumWidth: PRICE_AXIS_MIN_PX },
      timeScale: { timeVisible: true, secondsVisible: false, rightOffset: RIGHT_OFFSET_BARS },
    });
    const format = priceFormatOf(now.current.spec);
    // The candles first, then the bid and the ask, so the lines are drawn over the candles (a perp's spread is small: under them, they
    // hid on the candles' edges).
    const candleSeries = chart.addSeries(CandlestickSeries, { priceFormat: format, borderVisible: false });
    const quoteLine = { lineWidth: QUOTE_LINE_WIDTH, priceFormat: format, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null, visible: now.current.quotesShown } as const;
    const bidSeries = chart.addSeries(LineSeries, quoteLine);
    const askSeries = chart.addSeries(LineSeries, quoteLine);
    const volumeSeries = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: 'volume', lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const verticals = new VerticalLines();
    candleSeries.attachPrimitive(verticals);
    chartRef.current = chart;
    candles.current = candleSeries;
    volume.current = volumeSeries;
    quoteLines.current = { bid: bidSeries, ask: askSeries };
    dayLines.current = verticals;
    // The type's series (decision 59), just under the see-through candles, so the lines, the marks and the drawings are drawn over it.
    display.current = new DisplaySeries(chart, () => priceFormatOf(now.current.spec), () => candles.current);
    display.current.setType(now.current.chartType, canvasColors(), []);
    applyTheme();
    drawPositions();
    drawMarks();
    attachIndicators(chart);
    attachDetections(chart, candleSeries);
    attachDrawings(chart, candleSeries);
    attachSync(chart, candleSeries, () => data.current.points, () => {
      data.current.history = armHistory(data.current.history);
    });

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
    // History on scroll is armed by the owner's own scroll or zoom, as the event chart's: a change of the visible range during a press on
    // the chart or just after a wheel (`ownersMove`), so a plain click, a drag on the price axis or the chart's own fit arms nothing.
    const win = el.ownerDocument.defaultView ?? window;
    const gesture = { pressed: false, wheelMs: -Infinity };
    const press = () => {
      gesture.pressed = true;
    };
    const release = () => {
      gesture.pressed = false;
    };
    const wheel = () => {
      gesture.wheelMs = performance.now();
    };
    const rangeChanged = () => {
      if (ownersMove(gesture.pressed, gesture.wheelMs, performance.now())) {
        data.current.history = armHistory(data.current.history);
        syncMoved(gesture.pressed, gesture.wheelMs);
      }
      checkHistory();
    };
    el.addEventListener('pointerdown', press, true);
    win.addEventListener('pointerup', release, true);
    win.addEventListener('pointercancel', release, true);
    el.addEventListener('wheel', wheel, { capture: true, passive: true });
    chart.timeScale().subscribeVisibleLogicalRangeChange(rangeChanged);
    const onCrosshair = (p: MouseEventParams<Time>) => {
      const price = p.point ? candleSeries.coordinateToPrice(p.point.y) : null;
      setLegend(crosshairText(price, now.current.spec));
    };
    chart.subscribeCrosshairMove(onCrosshair);
    return () => {
      observer.disconnect();
      el.removeEventListener('pointerdown', press, true);
      win.removeEventListener('pointerup', release, true);
      win.removeEventListener('pointercancel', release, true);
      el.removeEventListener('wheel', wheel, true);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(rangeChanged);
      chart.unsubscribeCrosshairMove(onCrosshair);
      resetHistory('');
      detachIndicators();
      detachDetections();
      detachDrawings();
      detachSync();
      chart.remove();
      chartRef.current = candles.current = volume.current = quoteLines.current = dayLines.current = display.current = undefined as never;
      positionLines.current = []; // they went with the chart
      markLines.current = [];
      data.current = { ...data.current, key: '', points: [], bars: null, fit: NOT_FITTED };
    };
  }, [applyTheme, drawPositions, drawMarks, fit, checkHistory, resetHistory, attachIndicators, detachIndicators, indicatorsResized, attachDetections, detachDetections, attachDrawings, detachDrawings, attachSync, detachSync, syncMoved]);

  // The theme, the time zone and, for the daily bars, the date-only labels.
  useEffect(() => {
    applyTheme();
    chartRef.current?.applyOptions({
      timeScale: { tickMarkFormatter: (time: Time, mark: number) => formatTick(time as number, mark, zone as TimeZoneSetting, interval === 1440) },
      localization: { timeFormatter: (time: Time) => formatCrosshair(time as number, zone as TimeZoneSetting, interval === 1440) },
    });
  }, [themeVersion, zone, interval, applyTheme]);

  // The chart's type (decision 59): the candles see-through under any other, and its series made afresh over them, the points kept.
  useEffect(() => {
    const c = canvasColors();
    candles.current?.applyOptions(candleStyle(chartType, c));
    display.current?.setType(chartType, c, data.current.points);
  }, [chartType]);

  // The spec's decimals on the axis, and the points laid out again in its terms.
  const specKey = spec ? `${spec.contractSize}|${spec.underlyingMultiplier}|${spec.underlyingDecimals}|${spec.contractDecimals}` : '';
  useEffect(() => {
    const format = priceFormatOf(now.current.spec);
    candles.current?.applyOptions({ priceFormat: format });
    display.current?.formatChanged();
    quoteLines.current?.bid.applyOptions({ priceFormat: format });
    quoteLines.current?.ask.applyOptions({ priceFormat: format });
    indicatorsFormatChanged();
    // Every point's price is in the spec's terms (a corporate action can change the contract size or multiplier): all set again.
    if (data.current.bars !== null) show(build(), 'all');
  }, [specKey, show, build, indicatorsFormatChanged]);

  // The bars for the ticker and interval, once the spec is known and while shown (or watching). A new ticker or interval starts again (and
  // fits again).
  useEffect(() => {
    const held = data.current;
    const key = `${ticker}|${interval}`;
    if (held.key !== key) startOver(key);
    if (!reading || specKey === '' || held.bars !== null) return;
    const asked = Date.now() / 1000;
    const { fromTs, toTs } = lookback(interval, asked);
    held.fromTs = fromTs;
    held.toTs = toTs;
    let stale = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (!stale) step('timeout');
    }, FIT_WAIT_MS);
    const pending = now.current.getCandles(ticker, interval, fromTs, toTs);
    pending.promise.then(
      (bars) => {
        if (stale) return;
        clearTimeout(timer);
        failures.current = 0;
        held.bars = bars;
        held.askedSec = asked;
        show(build());
        setStatus('ready');
        step('rest');
      },
      () => {
        if (stale) return;
        clearTimeout(timer);
        setStatus('failed');
        step('rest-failed');
        const wait = REST_RETRY_MS[Math.min(failures.current, REST_RETRY_MS.length - 1)]!;
        failures.current += 1;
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
  }, [ticker, interval, reading, specKey, reload, show, build, step, startOver]);

  // The latest candles at once on re-show or hide and every 5 s while shown (every 30 s while hidden and watching), merged into what is held
  // (a slow read is not queued behind by the next tick) and drawn from the read's first slot. A hide longer than that read reaches back
  // starts over with a first read.
  const pollMs = shown ? CANDLES_POLL_MS : CANDLES_HIDDEN_POLL_MS;
  useEffect(() => {
    if (!reading || specKey === '') return;
    const key = `${ticker}|${interval}`;
    let pending: Pending<PerpBar[]> | undefined;
    const tick = () => {
      const held = data.current;
      if (pending || held.key !== key || held.bars === null) return;
      const asked = Date.now() / 1000;
      const w = latestWindow(interval, asked, { fromTs: held.fromTs, toTs: held.toTs });
      if (w === null) {
        startOver(key);
        setReload((n) => n + 1);
        return;
      }
      const p = now.current.getCandles(ticker, interval, w.fromTs, w.toTs);
      pending = p;
      p.promise.then(
        (bars) => {
          pending = undefined;
          const h = data.current;
          if (h.key !== key || h.bars === null) return;
          h.bars = mergePerpBars(h.bars, bars, w);
          h.toTs = Math.max(h.toTs, w.toTs);
          h.askedSec = asked;
          show(build(), { fromTs: w.fromTs });
        },
        () => {
          pending = undefined; // the next tick tries again
        },
      );
    };
    tick(); // at once: on re-show, what was missed while hidden
    const timer = setInterval(tick, pollMs);
    return () => {
      clearInterval(timer);
      pending?.cancel();
    };
  }, [ticker, interval, reading, pollMs, specKey, show, build, startOver]);

  // The funding rate's fundings (decision 58), read while the tab has the Funding Rate indicator or the instrument an alert on it
  // (`perpOwnReads`): the span the bars reach back to once they are held, then the latest every 5 minutes and older ones as history
  // reaches back past them (`fundingWindow`); a read that lands draws the chart again, its points carrying each bar's rate (`withFunding`).
  const own = perpOwnReads(indicators, interval, drw.indicatorAlerts);
  const wantsFunding = own.funding;
  useEffect(() => {
    if (!wantsFunding || !reading || status !== 'ready') return undefined;
    if (fundings.current.ticker !== ticker) fundings.current = { ticker, held: NO_FUNDINGS };
    let pending: Pending<PerpFunding[]> | undefined;
    let live = true;
    const tick = () => {
      const held = data.current;
      if (pending || held.bars === null) return;
      const w = fundingWindow(fundings.current.held, held.fromTs, Date.now() / 1000);
      if (!w) return;
      const p = now.current.getFunding(ticker, w.fromTs, w.toTs);
      pending = p;
      p.promise.then(
        (list) => {
          pending = undefined;
          if (!live || fundings.current.ticker !== ticker) return;
          fundings.current = { ticker, held: mergedFundings(fundings.current.held, w, list) };
          show(build(), 'all');
        },
        () => {
          pending = undefined; // the next tick tries again
        },
      );
    };
    tick();
    const timer = setInterval(tick, FUNDING_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
      pending?.cancel();
    };
  }, [ticker, wantsFunding, reading, status, show, build]);

  // The premium index's minutes (decision 58, 184a), read while the tab has the Premium Index indicator and the chart shows 1m or 5m, or
  // the instrument has an alert on it at one of those (`perpOwnReads`): its last 6 hours an hour a read (Kalshi's most), then the latest
  // every 30 s (`premiumWindows`); a read that lands draws again.
  const wantsPremium = own.premium;
  useEffect(() => {
    if (!wantsPremium || !reading || status !== 'ready') return undefined;
    if (premium.current.ticker !== ticker) premium.current = { ticker, held: NO_PREMIUM };
    let pending: Pending<PerpPremium[]>[] = [];
    let live = true;
    const tick = () => {
      if (pending.length > 0) return; // a slow read is not queued behind by the next tick
      const nowSec = Date.now() / 1000;
      const windows = premiumWindows(premium.current.held, nowSec);
      if (windows.length === 0) return;
      const reads = windows.map((w) => now.current.getPremium(ticker, w.fromTs, w.toTs));
      pending = reads;
      Promise.all(reads.map((r) => r.promise)).then(
        (parts) => {
          pending = [];
          if (!live || premium.current.ticker !== ticker) return;
          premium.current = { ticker, held: mergedPremium(premium.current.held, windows.at(-1)!.toTs, parts.flat()) };
          show(build(), 'all');
        },
        () => {
          for (const r of reads) r.cancel(); // the others too: the next tick reads them all again
          pending = [];
        },
      );
    };
    tick();
    const timer = setInterval(tick, PREMIUM_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
      for (const r of pending) r.cancel();
    };
  }, [ticker, wantsPremium, reading, status, show, build]);

  // The position's lines, drawn again when they change (a new list of the same lines draws nothing) or with the theme; a new chart draws
  // them as it is built.
  const positionsKey = JSON.stringify(positions.map((l) => [l.key, l.price, l.title, l.side]));
  useEffect(() => drawPositions(), [positionsKey, themeVersion, drawPositions]);
  // The marks' lines, drawn again when they move (each market read) or with the theme.
  const marksKey = JSON.stringify(marks.map((l) => [l.kind, l.price]));
  useEffect(() => drawMarks(), [marksKey, themeVersion, drawMarks]);

  // The Bid/Ask chip: the lines shown or hidden (they hold their points either way).
  useEffect(() => {
    quoteLines.current?.bid.applyOptions({ visible: quotesShown });
    quoteLines.current?.ask.applyOptions({ visible: quotesShown });
  }, [quotesShown]);

  // On re-show, history asks again if it was due (a retry skipped while hidden).
  useEffect(() => {
    if (shown) checkHistory();
  }, [shown, checkHistory]);

  return (
    <div className={s.chart} data-testid="perp-chart">
      <div className={dr.row}>
        {drw.toolbar}
        <div className={s.plot}>
          <div ref={host} className={s.host} />
          {legend !== '' && <div className={s.legend}>{legend}</div>}
          {ind.paneLegends}
          {marksList}
          {drw.wordsList}
          {drw.dialog}
          {drw.panel}
          <div className={s.corner}>
            {ind.priceLegend}
            {missing ? <div className={s.status}>no such perp</div> : status === 'loading' ? <div className={s.status}>loading</div> : null}
            {status === 'failed' && <div className={s.status}>couldn't read the bars</div>}
            {drw.note !== null && <div className={s.status}>{drw.note}</div>}
            <ul className={dr.srOnly} aria-label="Lines on the chart">
              {marks.map((l) => (
                <li key={l.kind} data-testid="perp-mark-line">
                  {l.words}
                </li>
              ))}
            </ul>
            {positions.map((l) => (
              <div key={l.key} className={l.side === 'long' ? s.long : s.short} data-testid="perp-position">
                {l.label}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
