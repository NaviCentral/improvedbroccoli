/**
 * A chart's drawings (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1, step 1): the hook the event chart and the
 * perp chart share, beside the indicators' and the detectors'. It reads the instrument's drawings from the core when the chart shows it
 * (`getDrawings`), saves them whole at each change (`saveDrawings`), and draws them on the candles (`DrawingLayer`).
 *
 * - **The tools:** a column down the chart's left edge, as TradingView's: the cursor, the horizontal line and the trend line, also Alt+H
 *   and Alt+T while the tab is the one in view (TradingView's keys); Escape gives up a tool or the drawing under way. A drawing done, the
 *   tool goes back to the cursor.
 * - **A click on the chart** places an anchor (`click`) at the bar under the pointer (the empty space to the right of the last bar
 *   counted on in slots) and the price at its height, kept in the YES view's terms on an event market. The click is the page's own
 *   (a press and a release on the price pane, less than 5 px apart, so a drag that scrolls the chart draws nothing), not the library's:
 *   Lightweight Charts 5.3.0 holds a second click within its double-click time and, when it is 5 px or more from the first, reports
 *   neither click nor double click, so a trend line's second anchor placed quickly was lost. Until the instrument's drawings have
 *   been read, a click draws nothing, so a save never writes over drawings not yet seen.
 * - **What the eye doesn't see:** the drawings in words, in a list a screen reader reads (`chart-drawings`), as the detections' marks are.
 * - **The corner's line** (`note`): the drawings couldn't be read or saved (with the core's words); the core read them from a backup or
 *   started with none, its file damaged or gone (until a drawing is saved, which puts a file back); or an instrument already has the
 *   most drawings it keeps (MAX_DRAWINGS), and the click draws nothing, so no save is refused for it.
 */
import { MAX_DRAWINGS, type ChartInterval, type Drawing, type DrawingPoint } from '@improvedbroccoli/protocol';
import { IconLine, IconMinus, IconPointer } from '@tabler/icons-react';
import type { IChartApi, ISeriesApi, Logical, MouseEventParams, SeriesType, Time } from 'lightweight-charts';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { timeAtLogical } from '../chart/candle-model';
import { Button, Icon } from '../controls';
import { getDrawings, isCancelled, saveDrawings } from '../data';
import { canvasColors } from '../theme/theme';
import { click, drawingWords, nextId, shownPrice, toolForKey, TOOLS, type DrawingTool, type Placing } from './drawing-model';
import { DrawingLayer } from './DrawingLayer';
import s from './ChartDrawings.module.css';

export interface ChartDrawingsOptions {
  /** The instrument drawn on (a perp's ticker, or the event market shown); null: none, and the tools are off. */
  ticker: string | null;
  interval: ChartInterval;
  view: 'yes' | 'no';
  /** The tab is the one in view in the main window, with no dialog open: Alt+H, Alt+T and Escape are its to take. */
  keys: boolean;
  /** Changes with the theme, so the drawings take its colours. */
  themeVersion: number;
}

export interface ChartDrawings {
  attach(chart: IChartApi, series: ISeriesApi<SeriesType>): void;
  detach(): void;
  /** The chart's points, at each update: where the drawings' times sit. */
  draw(points: readonly { time: number }[]): void;
  /** The tools' column, for the chart's left edge. */
  toolbar: ReactNode;
  /** The drawings in words, for a screen reader. */
  wordsList: ReactNode;
  /** A line for the chart's corner when the drawings couldn't be read or saved; null when all is well. */
  note: string | null;
}

const ICONS = { cursor: IconPointer, horizontalLine: IconMinus, trendLine: IconLine } as const;

const reasonOf = (err: unknown): string => (err instanceof Error && err.message !== '' ? `: ${err.message}` : '');
/** The corner's words for the core's notice. */
const NOTICES = { 'restored-from-backup': 'drawings from a backup: the latest may be missing', 'started-empty': "the saved drawings couldn't be read" } as const;
/** A press and its release this far apart (px, across and down) or more are a drag, not a click (the library's own double-click distance). */
const CLICK_SLOP_PX = 5;

export function useChartDrawings(opts: ChartDrawingsOptions): ChartDrawings {
  const now = useRef(opts);
  now.current = opts;
  const chartRef = useRef<IChartApi | undefined>(undefined);
  const seriesRef = useRef<ISeriesApi<SeriesType> | undefined>(undefined);
  const layer = useRef<DrawingLayer | undefined>(undefined);
  const points = useRef<readonly { time: number }[]>([]);
  const placing = useRef<Placing | null>(null);
  const hover = useRef<DrawingPoint | null>(null);
  /** The instrument's drawings, as read or last changed, and the instrument they are (null until read). */
  const held = useRef<{ ticker: string | null; drawings: readonly Drawing[] }>({ ticker: null, drawings: [] });
  const [drawings, setDrawings] = useState<readonly Drawing[]>([]);
  const toolRef = useRef<DrawingTool>('cursor');
  const [tool, setToolState] = useState<DrawingTool>('cursor');
  const [note, setNote] = useState<string | null>(null);

  const paint = useCallback(() => {
    const o = now.current;
    const c = canvasColors();
    layer.current?.set({ drawings: held.current.drawings, placing: placing.current, hover: hover.current, points: points.current, stepSec: o.interval * 60, view: o.view, colour: c.accent, labelText: c.textStrong });
  }, []);

  const setTool = useCallback(
    (t: DrawingTool) => {
      toolRef.current = t;
      setToolState(t);
      placing.current = null;
      hover.current = null;
      paint();
    },
    [paint],
  );

  /** Keeps the instrument's drawings whole: drawn at once, then saved; a refusal is told in the corner with the core's words. */
  const commit = useCallback(
    (next: readonly Drawing[]) => {
      const ticker = held.current.ticker;
      if (ticker === null) return;
      held.current = { ticker, drawings: next };
      setDrawings(next);
      paint();
      saveDrawings(ticker, next).promise.then(
        () => setNote(null),
        (err: unknown) => {
          if (!isCancelled(err)) setNote(`couldn't save the drawings${reasonOf(err)}`);
        },
      );
    },
    [paint],
  );

  /**
   * The anchor at a point of the price pane (px from its top left): the bar's time there (or the slot's, past the last bar) and the price
   * at its height, in the YES view's terms; null off the pane or its scales.
   */
  const pointAt = useCallback((x: number, y: number, logical?: Logical | null): DrawingPoint | null => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    const o = now.current;
    if (!chart || !series) return null;
    const l = logical ?? chart.timeScale().coordinateToLogical(x);
    if (l === null) return null;
    const time = timeAtLogical(points.current, Math.round(l), o.interval * 60);
    const price = series.coordinateToPrice(y);
    if (time === null || price === null) return null;
    return { time: Math.round(time), price: shownPrice(price, o.view) };
  }, []);

  /** A click at a point of the price pane: an anchor for the tool in hand. */
  const onClick = useCallback(
    (x: number, y: number) => {
      const t = toolRef.current;
      if (t === 'cursor' || held.current.ticker === null || held.current.ticker !== now.current.ticker) return;
      const at = pointAt(x, y);
      if (!at) return;
      const r = click(placing.current, t, at);
      placing.current = r.placing;
      if (!r.done) {
        paint();
        return;
      }
      if (held.current.drawings.length >= MAX_DRAWINGS) setNote(`an instrument keeps at most ${MAX_DRAWINGS} drawings`);
      else commit([...held.current.drawings, { id: nextId(held.current.drawings), ...r.done }]);
      setTool('cursor');
    },
    [pointAt, paint, commit, setTool],
  );

  const onMove = useCallback(
    (param: MouseEventParams<Time>) => {
      if (!placing.current) return;
      hover.current = param.point ? pointAt(param.point.x, param.point.y, param.logical) : null;
      paint();
    },
    [pointAt, paint],
  );

  /** The press a release is measured from, and the way to stop listening to the chart's element. */
  const pressed = useRef<{ x: number; y: number } | null>(null);
  const unlisten = useRef<(() => void) | null>(null);

  // The instrument's drawings, read when the chart shows it; another instrument starts with none and the cursor.
  useEffect(() => {
    const ticker = opts.ticker;
    held.current = { ticker: null, drawings: [] };
    setDrawings([]);
    setNote(null);
    setTool('cursor');
    if (ticker === null) return undefined;
    const read = getDrawings(ticker);
    read.promise.then(
      (r) => {
        held.current = { ticker, drawings: r.drawings };
        setDrawings(r.drawings);
        if (r.notice) setNote(NOTICES[r.notice]);
        paint();
      },
      (err: unknown) => {
        if (!isCancelled(err)) setNote(`couldn't read the drawings${reasonOf(err)}`);
      },
    );
    return () => read.cancel();
  }, [opts.ticker, paint, setTool]);

  // Alt+H and Alt+T pick a tool, and Escape gives one up, while the tab is the one in view.
  useEffect(() => {
    if (!opts.keys) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        if (toolRef.current === 'cursor') return;
        e.preventDefault();
        setTool('cursor');
        return;
      }
      const t = toolForKey(e, e.target);
      if (t === null || now.current.ticker === null) return;
      e.preventDefault();
      setTool(t);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [opts.keys, setTool]);

  useEffect(() => paint(), [opts.themeVersion, opts.view, opts.interval, paint]);

  const attach = useCallback(
    (chart: IChartApi, series: ISeriesApi<SeriesType>) => {
      chartRef.current = chart;
      seriesRef.current = series;
      layer.current = new DrawingLayer();
      series.attachPrimitive(layer.current);
      chart.subscribeCrosshairMove(onMove);
      const el = chart.chartElement();
      const down = (e: PointerEvent) => {
        pressed.current = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
      };
      const up = (e: PointerEvent) => {
        const from = pressed.current;
        pressed.current = null;
        if (!from || e.button !== 0 || Math.abs(e.clientX - from.x) + Math.abs(e.clientY - from.y) >= CLICK_SLOP_PX) return;
        // The price pane is the chart's first row, right of the left price scale (none is shown) and left of the right one.
        const box = el.getBoundingClientRect();
        const x = e.clientX - box.left - chart.priceScale('left').width();
        const y = e.clientY - box.top;
        if (x < 0 || x >= chart.timeScale().width() || y < 0 || y >= (chart.panes()[0]?.getHeight() ?? 0)) return;
        onClick(x, y);
      };
      el.addEventListener('pointerdown', down);
      el.addEventListener('pointerup', up);
      unlisten.current = () => {
        el.removeEventListener('pointerdown', down);
        el.removeEventListener('pointerup', up);
      };
      paint();
    },
    [onClick, onMove, paint],
  );
  const detach = useCallback(() => {
    chartRef.current?.unsubscribeCrosshairMove(onMove);
    unlisten.current?.();
    unlisten.current = null;
    chartRef.current = undefined;
    seriesRef.current = undefined;
    layer.current = undefined;
  }, [onMove]);
  const draw = useCallback(
    (next: readonly { time: number }[]) => {
      points.current = next;
      paint();
    },
    [paint],
  );

  const toolbar = (
    <div className={s.tools} role="toolbar" aria-label="Drawing tools" aria-orientation="vertical" data-testid="drawing-tools">
      {TOOLS.map((t) => (
        <Button
          key={t.tool}
          variant="chip"
          small
          pressed={tool === t.tool}
          disabled={opts.ticker === null}
          title={t.key ? `${t.name} (Alt+${t.key})` : t.name}
          aria-label={t.name}
          data-testid={`drawing-tool-${t.tool}`}
          // A tool clicked again is given up, as TradingView's.
          onClick={() => setTool(t.tool === tool ? 'cursor' : t.tool)}
        >
          <Icon icon={ICONS[t.tool]} size={16} />
        </Button>
      ))}
    </div>
  );
  const wordsList = (
    <ul className={s.srOnly} aria-label="Drawings on the chart" data-testid="chart-drawings">
      {drawings.map((d) => {
        const w = drawingWords(d, opts.view);
        return (
          <li key={d.id} data-from={w.from} data-to={w.to}>
            {w.text}
          </li>
        );
      })}
    </ul>
  );
  return { attach, detach, draw, toolbar, wordsList, note };
}
