/**
 * A chart's detectors (decision 55; docs/plan.md, "The detection phase, in detail", steps 3 and 5): the hook the event chart and the perp chart
 * share, beside the indicators'. At each update of the chart's points it runs the tab's detectors (those on or shown) over the closed bars
 * (171a: the forming bar is never judged), announces the hits known at a bar closed since the last update for the detectors on (to the
 * page's Detections list and as an alert, interrupting where the detector is set to: 173a), and marks the hits on the candles: every one
 * of a shown detector, the announced ones of a detector only on (`detection-model.ts`), and draws a shown detector's lines over them
 * (`DetectorLines.ts`: a resistance in the down colour, a support in the up one). A chart's first read, and a new market, interval
 * or view, is history: nothing in it is announced. A hit clicked in the Detections list brings its tab forward, and its chart, once shown,
 * scrolls to the hit's bar.
 *
 * The detectors run again only when the closed bars or the switches change, not at each update of the forming bar. The marks and the
 * lines are also written out in lists a screen reader reads and the eye doesn't see (`marksList`), as the event chart writes its order
 * lines.
 */
import type { ChartInterval, WorkspaceDetector } from '@improvedbroccoli/protocol';
import { createSeriesMarkers, type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesType, type Time, type UTCTimestamp } from 'lightweight-charts';
import { useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { reportDetections } from '../alerts/alerts-store';
import { detections } from '../detections/detections-store';
import { canvasColors } from '../theme/theme';
import type { ChartPoint } from './bar-grid';
import { intervalLabel } from './candle-model';
import { detectionStep, hitMarkers, NO_DETECTIONS, switchesOf } from './detection-model';
import { DetectorLines } from './DetectorLines';
import s from './ChartDetections.module.css';

export interface ChartDetections {
  /** The chart was built: the marks and lines go on its candles. */
  attach(chart: IChartApi, candles: ISeriesApi<SeriesType>): void;
  /** The chart goes. */
  detach(): void;
  /**
   * The chart's points changed. `closedBySec` (Unix seconds; now when not given) is the time the bars are judged closed by: a read asked
   * before a bar's close brings the bar as it was then, however late it is answered, so the perp chart gives the time its read was asked
   * (less a grace, `closedAsOf`).
   */
  draw(points: readonly ChartPoint[], closedBySec?: number): void;
  /** The marks and lines in words, for the chart to render (not seen). */
  marksList: ReactNode;
}

/** The marks in words (each its pattern and its bar) and the lines (each its name and prices, and its ends' bars). */
interface Words {
  marks: readonly { name: string; time: number }[];
  lines: readonly { text: string; from: number; to: number }[];
}

/** A price in words, to 4 places (a sloped line's ends fall between ticks). */
const priceWords = (p: number): string => String(Math.round(p * 1e4) / 1e4);

const NO_WORDS: Words = { marks: [], lines: [] };

export interface ChartDetectionsOptions {
  /** The tab the hits are announced on. */
  tabId: string;
  /** The instrument, interval and view drawn: a change of any starts a new history. */
  ticker: string | null;
  interval: ChartInterval;
  view: 'yes' | 'no';
  detectors: readonly WorkspaceDetector[];
  /** The tab is in view: a go-to asked for it is taken then. */
  shown: boolean;
  /** Changes with the theme, so the marks take its colours. */
  themeVersion: number;
}

export function useChartDetections(opts: ChartDetectionsOptions): ChartDetections {
  const now = useRef(opts);
  now.current = opts;
  const chartRef = useRef<IChartApi | undefined>(undefined);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | undefined>(undefined);
  const lines = useRef<DetectorLines | undefined>(undefined);
  const state = useRef(NO_DETECTIONS);
  /** The points last drawn and when they were read (a change of switches judges them as of then, not as of now). */
  const read = useRef<{ points: readonly ChartPoint[]; readSec: number }>({ points: [], readSec: 0 });

  const words = useRef<{ value: Words; key: string; listeners: Set<() => void> }>({ value: NO_WORDS, key: '', listeners: new Set() });

  const paint = useCallback(() => {
    const st = state.current;
    const c = canvasColors();
    const colour = { up: c.up, down: c.down, neutral: c.textSecondary };
    const marks = hitMarkers(st.hits, now.current.detectors, st.announced);
    markers.current?.setMarkers(marks.map((m) => ({ time: m.time as UTCTimestamp, position: m.position, shape: m.shape, color: colour[m.tone], text: m.text })));
    const toned = { bullish: c.up, bearish: c.down, neutral: c.textSecondary };
    lines.current?.set(st.lines.map((line) => ({ line, colour: toned[line.direction] })));
    const value: Words = {
      marks: marks.map((m) => ({ name: m.name, time: m.time })),
      lines: st.lines.map((l) => ({
        text: l.to.price === l.from.price ? `${l.name} ${priceWords(l.from.price)}` : `${l.name} ${priceWords(l.from.price)} to ${priceWords(l.to.price)}`,
        from: l.from.time,
        to: l.to.time,
      })),
    };
    const key = JSON.stringify(value);
    const w = words.current;
    if (key !== w.key) {
      w.value = value;
      w.key = key;
      for (const f of w.listeners) f();
    }
  }, []);
  const subscribe = useCallback((f: () => void) => {
    words.current.listeners.add(f);
    return () => words.current.listeners.delete(f);
  }, []);
  const snapshot = useCallback(() => words.current.value, []);

  /** One step of the detection (`detectionStep`) over the points last read, announcing what it finds fresh when `announce`. */
  const run = useCallback(
    (announce: boolean) => {
      const o = now.current;
      const r = read.current;
      const step = detectionStep(state.current, { key: `${o.ticker ?? ''}|${o.interval}|${o.view}`, points: r.points, interval: o.interval, detectors: o.detectors, readSec: r.readSec, announce });
      state.current = step.state;
      if (step.fresh.length > 0 && o.ticker !== null) {
        const ticker = o.ticker;
        const label = intervalLabel(o.interval);
        detections.announce(step.fresh.map((x) => ({ tabId: o.tabId, ticker, interval: o.interval, name: x.pattern.name, label: x.pattern.label, direction: x.pattern.direction, time: x.time })));
        reportDetections(
          o.tabId,
          step.fresh.map((x) => ({ text: `${ticker} ${label}: ${x.pattern.name}`, interrupt: switchesOf(o.detectors, x.kind).interrupt })),
        );
      }
      paint();
    },
    [paint],
  );

  const attach = useCallback(
    (chart: IChartApi, candles: ISeriesApi<SeriesType>) => {
      chartRef.current = chart;
      markers.current = createSeriesMarkers(candles as ISeriesApi<SeriesType, Time>, []);
      lines.current = new DetectorLines();
      candles.attachPrimitive(lines.current);
      paint();
    },
    [paint],
  );
  const detach = useCallback(() => {
    chartRef.current = undefined;
    markers.current = undefined;
    lines.current = undefined;
  }, []);
  const draw = useCallback(
    (points: readonly ChartPoint[], closedBySec = Date.now() / 1000) => {
      read.current = { points, readSec: closedBySec };
      run(true);
    },
    [run],
  );

  // A change of switches works the hits out again over what is held, announcing nothing: a detector switched on starts from now.
  const switchesKey = JSON.stringify(opts.detectors);
  useEffect(() => run(false), [switchesKey, run]);
  useEffect(() => paint(), [opts.themeVersion, paint]);

  // A hit clicked in the Detections list: once this tab is shown, its chart scrolls so the bar sits at three quarters of the view, if it
  // still shows the market and interval the hit was found on (a request for another is dropped).
  const goTo = useCallback(() => {
    const o = now.current;
    const chart = chartRef.current;
    if (!o.shown || !chart) return;
    const ask = detections.takeGoTo(o.tabId);
    if (ask === null || ask.ticker !== o.ticker || ask.interval !== o.interval) return;
    const i = read.current.points.findIndex((p) => p.time === ask.time);
    if (i < 0) return;
    const win = typeof window === 'undefined' ? undefined : window;
    const scroll = () => {
      const range = chart.timeScale().getVisibleLogicalRange();
      const width = range ? Math.max(range.to - range.from, 20) : 80;
      chart.timeScale().setVisibleLogicalRange({ from: i - width * 0.75, to: i + width * 0.25 });
    };
    // Just shown, the chart takes its size on the next frame.
    if (win) win.requestAnimationFrame(scroll);
    else scroll();
  }, []);
  useEffect(() => detections.subscribe(goTo), [goTo]);
  useEffect(() => {
    if (opts.shown) goTo();
  }, [opts.shown, goTo]);

  return { attach, detach, draw, marksList: <MarksList subscribe={subscribe} snapshot={snapshot} /> };
}

function MarksList({ subscribe, snapshot }: { subscribe(f: () => void): () => void; snapshot(): Words }) {
  const { marks, lines } = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (
    <>
      <ul className={s.srOnly} aria-label="Detector hits marked on the chart" data-testid="chart-marks">
        {marks.map((m, i) => (
          // Two marks may share a pattern and a bar (two channels broken at once): the place in the list tells them apart.
          <li key={`${m.name}|${m.time}|${i}`} data-time={m.time}>
            {m.name}
          </li>
        ))}
      </ul>
      <ul className={s.srOnly} aria-label="Detector lines drawn on the chart" data-testid="chart-lines">
        {lines.map((l) => (
          <li key={`${l.text}|${l.from}`} data-from={l.from} data-to={l.to}>
            {l.text}
          </li>
        ))}
      </ul>
    </>
  );
}
