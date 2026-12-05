/**
 * A chart's drawings (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1, steps 1 and 2): the hook the event chart
 * and the perp chart share, beside the indicators' and the detectors'. It takes the instrument's drawings and alerts from the page's one
 * copy of them (`instrument-drawings.ts`: read from the core once, shared by every chart showing the instrument, decision 60's 198a),
 * keeps each change there (saved whole, and told to the other charts), and draws them on the candles (`DrawingLayer`).
 *
 * - **The tools:** a column down the chart's left edge, as TradingView's: the cursor, the trend line, the ray, the horizontal line and
 *   ray, the vertical line, the parallel channel, the Fibonacci retracement, the anchored VWAP (slice 2, step 3: its line the bars',
 *   `anchoredVwap`) and the rectangle (`TOOLS`), some also Alt with a key while
 *   the tab is the one in view (TradingView's: H, J, V, T, F); Escape gives up a tool or the drawing under way. A drawing done (one
 *   click, two, or three for the channel), the tool goes back to the cursor.
 * - **A click on the chart** places an anchor (`click`) at the bar under the pointer (the empty space to the right of the last bar
 *   counted on in slots) and the price at its height, kept in the YES view's terms on an event market. The click is the page's own
 *   (a press and a release on the price pane, less than 5 px apart, so a drag that scrolls the chart draws nothing), not the library's:
 *   Lightweight Charts 5.3.0 holds a second click within its double-click time and, when it is 5 px or more from the first, reports
 *   neither click nor double click, so a trend line's second anchor placed quickly was lost. Until the instrument's drawings have
 *   been read, a click draws nothing, so a save never writes over drawings not yet seen.
 * - **Text** (step 3): a click places it and a dialog asks for its words (OK keeps the text, Cancel or no words drops it); a double-click
 *   on a text asks again, and its new words are a change like any other (undoable). Its words are one line, control characters made
 *   spaces, at most MAX_DRAWING_TEXT (`textOf`). The dialog closes when the chart shows another instrument, and its answer counts only
 *   on the instrument it was asked on, and only for a text (`textAnswer`), so it never lands on another market's drawing.
 * - **The measure** (step 3, TradingView's ruler): two clicks, the box between them shown with the price's change and its percent, and
 *   the bars and time between (`measureOf`), following the pointer after the first; never kept. It stays until the next click on the
 *   chart, Escape or another tool.
 * - **Editing** (step 2), with the cursor in hand: a press on a drawing selects it (its handles show; a click off any drawing, or
 *   Escape, lets it go) and a drag, once the pointer has gone CLICK_SLOP_PX, moves it or the anchor it was taken by (`hitTest`,
 *   `dragged`), the chart not scrolling meanwhile (its `handleScroll.pressedMouseMove` off for the drag, and on again however the drag
 *   ends: a release, a cancelled pointer, another instrument); the drag is saved at its release.
 * - **Magnet, lock and hide** (step 4): the magnet (one switch for every chart, `drawing-prefs.ts`) puts each anchor placed, or dragged
 *   by itself, on its bar's nearest open, high, low or close (`magnetized`); a drawing dragged whole keeps its shape. A drawing locked
 *   (the selected one's lock in the column) is taken and selected but not moved nor its words edited; it can still be removed. All
 *   drawings hide (the eye in the column, or Ctrl+Alt+H, TradingView's; one switch for every chart): none drawn nor taken, the
 *   selection let go; a drawing tool picked shows them again.
 * - **Alerts** (step 5, 178a and 179a): the bell in the column sets one, on the drawing selected when it takes alerts, else on a price
 *   (`AlertDialog`); the tab's Alerts section in the side panel lists the instrument's, each with its condition, trigger and state, to
 *   edit or remove. At each reading of the chart, its latest price and its last closed bar (`closedBars`, as detection judges them),
 *   they are stepped (`alertsStep`); one that fires is an alert on the tab, quiet or interrupting as set (`reportPriceAlerts`), and an
 *   only-once one is stopped and saved. While the instrument has one that can still fire (`canFire`), a hidden tab keeps reading
 *   (`alert-watch.ts`). At most MAX_ALERTS an instrument. Editing an alert restarts it. The dialog's answer is taken in the view it was
 *   asked in (`alertAnswer`: on an event market's NO view, its price and its way turned over), and every alert is said in the view's
 *   terms (`alertWords`).
 * - **Alerts on indicators** (slice 2, step 1; decision 58, 186a): the bell on an indicator's line in the legend sets one
 *   (`alertOnIndicator`, the dialog starting as `indicatorStart` says), kept with the instrument's alerts with the indicator's inputs,
 *   the chart's interval and view. Each is stepped on its interval's bars in its view (`indicatorAlertsStep`): the chart's own points
 *   when the chart shows that interval and view, else the hook's reads of them (`readPoints`, the chart's own read: back to the lookback
 *   or back to New York's midnight at least (`lookback`, so a VWAP has its day), then
 *   the latest bars every 5 s with the tab in view, 30 s hidden, `mergedPoints`), so it fires whatever the chart shows.
 * - **The pointer's place** is the page's own (`paneSpot`), for the drawing under way and the measure as for clicks: the library's
 *   crosshair point is measured in whichever pane the pointer is over, so over an indicator's pane it would be read as a price. Delete or Backspace, or the column's
 *   Remove, removes the drawing selected. Ctrl+Z undoes the instrument's last change, Ctrl+Y or Ctrl+Shift+Z redoes it, back to when
 *   the chart started showing it (`History`). The keys work while the tab is the one in view.
 * - **What the eye doesn't see:** the drawings in words, in a list a screen reader reads (`chart-drawings`), as the detections' marks are,
 *   the selected one marked.
 * - **The corner's line** (`note`): the drawings couldn't be read or saved (with the core's words); the core read them from a backup or
 *   started with none, its file damaged or gone (until a drawing is saved, which puts a file back); or an instrument already has the
 *   most drawings it keeps (MAX_DRAWINGS), and the click draws nothing, so no save is refused for it.
 */
import { ALERT_CONDITIONS, MAX_ALERTS, MAX_DRAWING_TEXT, MAX_DRAWINGS, type ChartInterval, type Drawing, type DrawingAlert, type DrawingPoint, type WorkspaceIndicator, type IndicatorAlertOn } from '@improvedbroccoli/protocol';
import { IconAlignJustified, IconAnchor, IconArrowNarrowRight, IconArrowUpRight, IconBell, IconEye, IconEyeOff, IconLayoutRows, IconLetterT, IconLine, IconLock, IconLockOpen, IconMagnet, IconMinus, IconPointer, IconRectangle, IconRulerMeasure, IconSeparatorVertical, IconTrash } from '@tabler/icons-react';
import type { IChartApi, ISeriesApi, SeriesType } from 'lightweight-charts';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { reportPriceAlerts } from '../alerts/alerts-store';
import type { ChartPoint } from '../chart/bar-grid';
import { lookback, timeAtLogical } from '../chart/candle-model';
import { PanelSection } from '../shell/side-panel';
import { Button, DialogShell, Icon, TextInput } from '../controls';
import { isCancelled, type Pending } from '../data';
import { CANDLES_HIDDEN_POLL_MS, CANDLES_POLL_MS, closedAsOf } from '../perp/perp-chart-model';
import { canvasColors } from '../theme/theme';
import { barsBetween, click, dragged, drawingWords, editKey, hideKey, magnetized, measureWords, movedPast, nextId, paneSpot, textAnswer, textOf, type Asking, NO_HISTORY, recorded, redone, shownPrice, toolForKey, TOOLS, undone, type DrawingTool, type History, type Placing } from './drawing-model';
import { DrawingLayer } from './DrawingLayer';
import { AlertDialog, type AlertTarget } from './AlertDialog';
import { alertAnswer, alertEditable, alertReadWindow, alertsStep, alertWords, canFire, ended, indicatorAlertsStep, indicatorRestarted, indicatorTarget, mergedPoints, NO_ALERTS_STATE, NO_INDICATOR_ALERTS_STATE, readingsOf, restarted, stoppedAfter, triggerWords, viewedCondition, type AlertDraft, type AlertsState, type IndicatorAlertsState } from './alert-model';
import { holdAlertWatch } from './alert-watch';
import { instrumentDrawings } from './instrument-drawings';
import { getDrawingPrefs, setDrawingPref, useDrawingPrefs } from './drawing-prefs';
import s from './ChartDrawings.module.css';

export interface ChartDrawingsOptions {
  /** The tab, for its alerts. */
  tabId: string;
  /** The instrument drawn on (a perp's ticker, or the event market shown); null: none, and the tools are off. */
  ticker: string | null;
  interval: ChartInterval;
  view: 'yes' | 'no';
  /** The tab is the one in view in the main window, with no dialog open: the drawing keys are its to take. */
  keys: boolean;
  /** The tab is the one in view: an indicator alert's reads of another interval are every 5 s, else 30 s. */
  shown: boolean;
  /** Reads the instrument's bars of [fromTs, toTs) (Unix seconds) at an interval as the chart's points in a view's terms; null while it can't. */
  readPoints(interval: ChartInterval, view: 'yes' | 'no', fromTs: number, toTs: number): Pending<ChartPoint[]> | null;
  /** Changes with the theme, so the drawings take its colours. */
  themeVersion: number;
}

export interface ChartDrawings {
  attach(chart: IChartApi, series: ISeriesApi<SeriesType>): void;
  detach(): void;
  /**
   * The chart's points, at each update: where the drawings' times sit, the bars the magnet takes prices from, and the readings the
   * alerts are stepped at, the bars ended by `closedBySec` (Unix seconds, now by default) closed.
   */
  draw(points: readonly ChartPoint[], closedBySec?: number): void;
  /** The tools' column, for the chart's left edge. */
  toolbar: ReactNode;
  /** The drawings in words, for a screen reader. */
  wordsList: ReactNode;
  /** A line for the chart's corner when the drawings couldn't be read or saved; null when all is well. */
  note: string | null;
  /** The text's or the alert's dialog, when one is open. */
  dialog: ReactNode;
  /** The tab's Alerts section, for the side panel. */
  panel: ReactNode;
  /** Opens the alert dialog on one of the tab's indicators, at the chart's interval and view (the legend's bell). */
  alertOnIndicator(ind: WorkspaceIndicator): void;
  /** The instrument's alerts on indicators that can still fire, their indicators: a perp chart reads its own series for them. */
  indicatorAlerts: readonly IndicatorAlertOn[];
}

const ICONS = {
  cursor: IconPointer,
  trendLine: IconLine,
  ray: IconArrowUpRight,
  horizontalLine: IconMinus,
  horizontalRay: IconArrowNarrowRight,
  verticalLine: IconSeparatorVertical,
  parallelChannel: IconLayoutRows,
  fibRetracement: IconAlignJustified,
  rectangle: IconRectangle,
  text: IconLetterT,
  anchoredVwap: IconAnchor,
  measure: IconRulerMeasure,
} as const;

const reasonOf = (err: unknown): string => (err instanceof Error && err.message !== '' ? `: ${err.message}` : '');
/** The corner's words for the core's notice. */
const NOTICES = { 'restored-from-backup': 'drawings from a backup: the latest may be missing', 'started-empty': "the saved drawings couldn't be read" } as const;

/**
 * A drag under way: the drawing taken, by its line (`anchor` null) or an anchor, the pointer's place when taken (on the chart, and in
 * the window: it moves the drawing only once it has gone CLICK_SLOP_PX from there), and the list before.
 */
interface Drag {
  id: string;
  anchor: number | null;
  from: DrawingPoint;
  press: { x: number; y: number };
  before: readonly Drawing[];
  moved: boolean;
}

export function useChartDrawings(opts: ChartDrawingsOptions): ChartDrawings {
  const now = useRef(opts);
  now.current = opts;
  const chartRef = useRef<IChartApi | undefined>(undefined);
  const seriesRef = useRef<ISeriesApi<SeriesType> | undefined>(undefined);
  const layer = useRef<DrawingLayer | undefined>(undefined);
  const points = useRef<readonly ChartPoint[]>([]);
  const prefs = useDrawingPrefs();
  const placing = useRef<Placing | null>(null);
  const hover = useRef<DrawingPoint | null>(null);
  /** The instrument's drawings and alerts, as read or last changed, and the instrument they are (null until read). */
  const held = useRef<{ ticker: string | null; drawings: readonly Drawing[]; alerts: readonly DrawingAlert[] }>({ ticker: null, drawings: [], alerts: [] });
  /**
   * This chart's undo and redo: whole lists from before its own changes, so they hold true only while no other chart changes the
   * instrument's drawings; one that does clears them (below), and an undo never brings back a list without another tab's work.
   */
  const history = useRef<History>(NO_HISTORY);
  /** The instrument's drawings as last shared (read, or kept by any chart), to tell another chart's change from this one's or an alert's. */
  const shared = useRef<readonly Drawing[] | null>(null);
  const drag = useRef<Drag | null>(null);
  const [drawings, setDrawings] = useState<readonly Drawing[]>([]);
  const toolRef = useRef<DrawingTool>('cursor');
  const [tool, setToolState] = useState<DrawingTool>('cursor');
  const selectedRef = useRef<string | null>(null);
  const [selected, setSelectedState] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** The measure: its first point, and its second once placed (until then the pointer's). */
  const measure = useRef<{ a: DrawingPoint; b: DrawingPoint | null } | null>(null);
  /** The text's dialog: a new text's place, or the text whose words are asked again. */
  const [asking, setAsking] = useState<Asking | null>(null);
  const askingRef = useRef(asking);
  askingRef.current = asking;
  /** The measure shown, in words (for a screen reader), once both its points are placed. */
  const [measured, setMeasured] = useState<string | null>(null);
  /** The instrument's alerts as shown in the Alerts section, what they were last stepped against, and the alert's dialog (an alert edited, or a new one). */
  const [alerts, setAlerts] = useState<readonly DrawingAlert[]>([]);
  const alertsState = useRef<AlertsState>(NO_ALERTS_STATE);
  /**
   * The indicator alerts' states, one for each source, interval and view they are read at (`${source}|${interval}|${view}`: the chart's
   * points or the hook's reads, so a change of source starts afresh rather than reading the two sources' difference on a bar as a
   * move), and the hook's reads' points for each interval and view (kept across a show or hide, so a restart reads only the latest).
   */
  const indicatorStates = useRef(new Map<string, IndicatorAlertsState>());
  const readHeld = useRef(new Map<string, ChartPoint[]>());
  const [alerting, setAlerting] = useState<{ target: AlertTarget; editing: DrawingAlert | null; view: 'yes' | 'no' } | null>(null);
  /** The latest bar's time read (null: none yet), for whether an alert's drawing has ended (`canFire`). */
  const [latestSec, setLatestSec] = useState<number | null>(null);
  /**
   * The Alerts section is rendered from the chart's first effect on, so it registers in the side panel after the tab's own sections
   * (the Book; an event's Outcomes, how its market is picked), which the panel keeps in the order they register.
   */
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const alertingRef = useRef(alerting);
  alertingRef.current = alerting;

  const paint = useCallback(() => {
    const o = now.current;
    const c = canvasColors();
    layer.current?.set({
      drawings: held.current.drawings,
      placing: placing.current,
      hover: hover.current,
      points: points.current,
      stepSec: o.interval * 60,
      view: o.view,
      colour: c.accent,
      labelText: c.textStrong,
      background: c.bg,
      font: c.font,
      up: c.up,
      down: c.down,
      measure: measure.current && (measure.current.b ?? hover.current) ? { a: measure.current.a, b: (measure.current.b ?? hover.current)! } : null,
      selected: selectedRef.current,
      editable: toolRef.current === 'cursor',
      hidden: getDrawingPrefs().hidden,
    });
  }, []);

  const select = useCallback(
    (id: string | null) => {
      selectedRef.current = id;
      setSelectedState(id);
      paint();
    },
    [paint],
  );

  const setTool = useCallback(
    (t: DrawingTool) => {
      toolRef.current = t;
      setToolState(t);
      placing.current = null;
      hover.current = null;
      measure.current = null;
      setMeasured(null);
      if (t !== 'cursor') selectedRef.current = null;
      // A drawing tool picked shows the drawings again: a new one is never drawn unseen.
      if (t !== 'cursor' && t !== 'measure' && getDrawingPrefs().hidden) setDrawingPref('hidden', false);
      setSelectedState(selectedRef.current);
      paint();
    },
    [paint],
  );

  /** Holds the instrument's drawings as `next`, drawn at once (the selection let go if its drawing is gone). */
  const hold = useCallback(
    (next: readonly Drawing[]) => {
      held.current = { ...held.current, drawings: next };
      setDrawings(next);
      if (selectedRef.current !== null && !next.some((d) => d.id === selectedRef.current)) select(null);
      else paint();
    },
    [paint, select],
  );

  /**
   * Keeps the instrument's drawings whole: drawn at once, then saved with its alerts (a drawing's going with it: an undo brings the
   * drawing back, not its alerts), the list before undoable (`before`; none for an undo or redo, whose history is already set); a
   * refusal is told in the corner with the core's words.
   */
  const commit = useCallback(
    (next: readonly Drawing[], before: readonly Drawing[] | null) => {
      const ticker = held.current.ticker;
      if (ticker === null) return;
      if (before !== null) history.current = recorded(history.current, before);
      hold(next);
      shared.current = next;
      const alerts = held.current.alerts.filter((a) => a.drawing === undefined || next.some((d) => d.id === a.drawing));
      held.current = { ...held.current, alerts };
      setAlerts(alerts);
      instrumentDrawings.keep(ticker, next, alerts).promise.then(
        () => setNote(null),
        (err: unknown) => {
          if (!isCancelled(err)) setNote(`couldn't save the drawings${reasonOf(err)}`);
        },
      );
    },
    [hold],
  );

  /**
   * Keeps the instrument's alerts as `next`: shown at once, then saved with the drawings as shared (not a drag's under way here, which is
   * saved at its release); a refusal is told in the corner.
   */
  const saveAlerts = useCallback((next: readonly DrawingAlert[]) => {
    const ticker = held.current.ticker;
    if (ticker === null) return;
    held.current = { ...held.current, alerts: next };
    setAlerts(next);
    instrumentDrawings.keep(ticker, shared.current ?? held.current.drawings, next).promise.then(
      () => setNote(null),
      (err: unknown) => {
        if (!isCancelled(err)) setNote(`couldn't save the alerts${reasonOf(err)}`);
      },
    );
  }, []);

  const remove = useCallback(() => {
    const id = selectedRef.current;
    const list = held.current.drawings;
    if (id === null || !list.some((d) => d.id === id)) return;
    commit(
      list.filter((d) => d.id !== id),
      list,
    );
  }, [commit]);

  const step = useCallback(
    (way: 'undo' | 'redo') => {
      if (held.current.ticker === null || drag.current) return;
      const r = (way === 'undo' ? undone : redone)(history.current, held.current.drawings);
      if (!r) return;
      history.current = r.history;
      commit(r.drawings, null);
    },
    [commit],
  );

  /**
   * The anchor at a point of the price pane (px from its top left): the bar's time there (or the slot's, past the last bar) and the price
   * at its height, in the YES view's terms, on the bar's nearest price with the magnet on (`snap`: not for a drawing dragged whole);
   * null off the pane or its scales.
   */
  const pointAt = useCallback((x: number, y: number, snap = true): DrawingPoint | null => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    const o = now.current;
    if (!chart || !series) return null;
    const l = chart.timeScale().coordinateToLogical(x);
    if (l === null) return null;
    const time = timeAtLogical(points.current, Math.round(l), o.interval * 60);
    const price = series.coordinateToPrice(y);
    if (time === null || price === null) return null;
    const at = { time: Math.round(time), price: shownPrice(price, o.view) };
    return snap && getDrawingPrefs().magnet ? magnetized(at, points.current, o.view) : at;
  }, []);

  /** Locks the drawing selected, or unlocks it: a change like any other (undoable). */
  const toggleLock = useCallback(() => {
    const id = selectedRef.current;
    const list = held.current.drawings;
    if (id === null || !list.some((d) => d.id === id)) return;
    commit(
      list.map((d) => {
        if (d.id !== id) return d;
        const { locked: _was, ...rest } = d;
        return d.locked ? rest : { ...rest, locked: true as const };
      }),
      list,
    );
  }, [commit]);

  /** Hides all drawings on every chart, or shows them (each chart lets its selection go, below). */
  const toggleHidden = useCallback(() => setDrawingPref('hidden', !getDrawingPrefs().hidden), []);

  /**
   * A click at a point of the price pane: an anchor for the tool in hand (the measure's ends; a text's place, its words then asked);
   * with the cursor, a click lets a measure shown go, and a click off any drawing lets the selection go.
   */
  const onClick = useCallback(
    (x: number, y: number) => {
      const t = toolRef.current;
      if (t === 'cursor') {
        if (measure.current) {
          measure.current = null;
          setMeasured(null);
          paint();
        }
        if (!layer.current?.hit(x, y)) select(null);
        return;
      }
      if (held.current.ticker === null || held.current.ticker !== now.current.ticker) return;
      const at = pointAt(x, y);
      if (!at) return;
      if (t === 'measure') {
        if (measure.current === null) measure.current = { a: at, b: null };
        else {
          const first = measure.current.a;
          setTool('cursor'); // the measure stays shown, with the cursor in hand, until the next click
          measure.current = { a: first, b: at };
          const o = now.current;
          const series = seriesRef.current;
          if (series) {
            const w = measureWords(first, at, barsBetween(points.current, first.time, at.time, o.interval * 60), { shown: (p) => shownPrice(p, o.view), format: (v) => series.priceFormatter().format(v) });
            setMeasured(`Measure: ${w.change}, ${w.span}`);
          }
        }
        paint();
        return;
      }
      const r = click(placing.current, t, at);
      placing.current = r.placing;
      if (!r.done) {
        paint();
        return;
      }
      const list = held.current.drawings;
      if (list.length >= MAX_DRAWINGS) setNote(`an instrument keeps at most ${MAX_DRAWINGS} drawings`);
      else if (r.done.kind === 'text') setAsking({ ticker: held.current.ticker, at: r.done.points[0]!, id: null });
      else commit([...list, { id: nextId(list), ...r.done }], list);
      setTool('cursor');
    },
    [pointAt, paint, commit, setTool, select],
  );

  /** The pointer over the price pane (null off it): where the drawing under way, or the measure being placed, reaches to. */
  const onMove = useCallback(
    (p: { x: number; y: number } | null) => {
      if (!placing.current && !(measure.current && measure.current.b === null)) return;
      hover.current = p ? pointAt(p.x, p.y) : null;
      paint();
    },
    [pointAt, paint],
  );

  /** Ends a drag under way at once, saving nothing, and gives the chart its scrolling back (set by `attach`). */
  const dropDrag = useRef<() => void>(() => undefined);

  // The instrument's drawings, read when the chart shows it; another instrument starts with none, the cursor and no history.
  useEffect(() => {
    const ticker = opts.ticker;
    held.current = { ticker: null, drawings: [], alerts: [] };
    shared.current = null;
    history.current = NO_HISTORY;
    alertsState.current = NO_ALERTS_STATE;
    indicatorStates.current = new Map();
    readHeld.current = new Map();
    dropDrag.current();
    setAsking(null);
    setAlerting(null);
    setAlerts([]);
    setLatestSec(null);
    setDrawings([]);
    setNote(null);
    setTool('cursor');
    select(null);
    if (ticker === null) return undefined;
    // The page's one copy of the instrument's (decision 60, 198a), shared with every other chart showing it.
    return instrumentDrawings.watch(ticker, (s) => {
      if (s.kind === 'reading') return;
      if (s.kind === 'failed') {
        setNote(`couldn't read the drawings${s.reason}`);
        return;
      }
      if (held.current.ticker !== ticker) {
        shared.current = s.drawings;
        held.current = { ticker, drawings: s.drawings, alerts: s.alerts };
        setDrawings(s.drawings);
        setAlerts(s.alerts);
        if (s.notice) setNote(NOTICES[s.notice]);
        paint();
        return;
      }
      // A change kept by this chart or another showing the instrument: its alerts, and, when another chart changed the drawings, those
      // (a selection gone with its drawing). Then this chart's undo, from before them, would undo the other's work, so it starts afresh,
      // and a drag under way here is dropped, its drawing back as shared: saved, it would have put back the list from before.
      held.current = { ...held.current, alerts: s.alerts };
      setAlerts(s.alerts);
      if (s.drawings === shared.current) return;
      shared.current = s.drawings;
      history.current = NO_HISTORY;
      if (drag.current) dropDrag.current();
      hold(s.drawings);
    });
  }, [opts.ticker, paint, setTool, select, hold]);

  // The keys, while the tab is the one in view: Alt+H and Alt+T pick a tool, Escape gives one up or lets the selection go, Delete
  // removes the drawing selected, Ctrl+Z and Ctrl+Y undo and redo.
  useEffect(() => {
    if (!opts.keys) return undefined;
    const onKey = (e: KeyboardEvent) => {
      // The text's dialog, or the alert's, takes the keys while it is open.
      if (e.defaultPrevented || askingRef.current || alertingRef.current) return;
      if (e.key === 'Escape') {
        if (toolRef.current !== 'cursor' || measure.current) setTool('cursor');
        else if (selectedRef.current !== null) select(null);
        else return;
        e.preventDefault();
        return;
      }
      if (now.current.ticker === null) return;
      const t = toolForKey(e, e.target);
      if (t !== null) {
        e.preventDefault();
        setTool(t);
        return;
      }
      if (hideKey(e, e.target)) {
        e.preventDefault();
        toggleHidden();
        return;
      }
      const k = editKey(e, e.target);
      if (k === null || (k === 'remove' && selectedRef.current === null)) return;
      e.preventDefault();
      if (k === 'remove') remove();
      else step(k);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [opts.keys, setTool, select, remove, step, toggleHidden]);

  useEffect(() => paint(), [opts.themeVersion, opts.view, opts.interval, prefs.hidden, paint]);
  // Hidden, on every chart (the switch is every chart's), none stays selected: an unseen drawing is never removed or locked.
  useEffect(() => {
    if (prefs.hidden) select(null);
  }, [prefs.hidden, select]);

  /** The press a release is measured from, and the way to stop listening to the chart's element. */
  const pressed = useRef<{ x: number; y: number } | null>(null);
  const unlisten = useRef<(() => void) | null>(null);

  const attach = useCallback(
    (chart: IChartApi, series: ISeriesApi<SeriesType>) => {
      chartRef.current = chart;
      seriesRef.current = series;
      layer.current = new DrawingLayer();
      series.attachPrimitive(layer.current);
      const el = chart.chartElement();
      /** A pointer's place on the price pane, px from its top left (`paneSpot`); null off it. */
      const onPane = (e: MouseEvent): { x: number; y: number } | null =>
        paneSpot({ x: e.clientX, y: e.clientY }, el.getBoundingClientRect(), chart.priceScale('left').width(), { width: chart.timeScale().width(), height: chart.panes()[0]?.getHeight() ?? 0 });
      const hoverMove = (e: PointerEvent) => onMove(onPane(e));
      const dragMove = (e: PointerEvent) => {
        const d = drag.current;
        if (!d || (!d.moved && !movedPast(d.press, { x: e.clientX, y: e.clientY }))) return;
        const p = onPane(e);
        const to = p ? pointAt(p.x, p.y, d.anchor !== null) : null;
        const taken = d.before.find((x) => x.id === d.id);
        if (!to || !taken) return;
        d.moved = true;
        hold(held.current.drawings.map((x) => (x.id === d.id ? dragged(taken, d.anchor, d.from, to) : x)));
      };
      /** The drag's end: the chart scrolls again (whatever ended it), and a drawing moved is saved. */
      const dragEnd = () => {
        window.removeEventListener('pointermove', dragMove);
        window.removeEventListener('pointerup', dragEnd);
        window.removeEventListener('pointercancel', dragEnd);
        chart.applyOptions({ handleScroll: { pressedMouseMove: true } });
        const d = drag.current;
        drag.current = null;
        if (d?.moved) commit(held.current.drawings, d.before);
      };
      dropDrag.current = () => {
        drag.current = null;
        dragEnd();
      };
      const down = (e: PointerEvent) => {
        pressed.current = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
        if (e.button !== 0 || toolRef.current !== 'cursor' || held.current.ticker === null || held.current.ticker !== now.current.ticker) return;
        const p = onPane(e);
        const hit = p ? layer.current?.hit(p.x, p.y) : null;
        if (!hit || !p) return;
        // Taken: selected, and (unless it is locked) dragged until the release, the chart not scrolling meanwhile; the point it was taken
        // at on the bar's price, as the pointer's will be, when it is taken by an anchor with the magnet on.
        select(hit.id);
        const from = pointAt(p.x, p.y, hit.anchor !== null);
        if (!from || held.current.drawings.find((d) => d.id === hit.id)?.locked) return;
        drag.current = { id: hit.id, anchor: hit.anchor, from, press: { x: e.clientX, y: e.clientY }, before: held.current.drawings, moved: false };
        chart.applyOptions({ handleScroll: { pressedMouseMove: false } });
        window.addEventListener('pointermove', dragMove);
        window.addEventListener('pointerup', dragEnd);
        window.addEventListener('pointercancel', dragEnd);
      };
      const up = (e: PointerEvent) => {
        const from = pressed.current;
        pressed.current = null;
        if (!from || e.button !== 0 || movedPast(from, { x: e.clientX, y: e.clientY })) return;
        const p = onPane(e);
        if (p) onClick(p.x, p.y);
      };
      // A double-click on a text, with the cursor in hand, asks for its words again.
      const twice = (e: MouseEvent) => {
        const p = toolRef.current === 'cursor' ? onPane(e) : null;
        const hit = p ? layer.current?.hit(p.x, p.y) : null;
        const text = hit ? held.current.drawings.find((d) => d.id === hit.id && d.kind === 'text' && !d.locked) : undefined;
        const ticker = held.current.ticker;
        if (text && ticker !== null) setAsking({ ticker, id: text.id, words: text.text ?? '' });
      };
      el.addEventListener('pointerdown', down);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointermove', hoverMove);
      el.addEventListener('dblclick', twice);
      unlisten.current = () => {
        el.removeEventListener('pointerdown', down);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointermove', hoverMove);
        el.removeEventListener('dblclick', twice);
        dropDrag.current();
        dropDrag.current = () => undefined;
      };
      paint();
    },
    [onClick, onMove, pointAt, hold, commit, select, paint],
  );
  const detach = useCallback(() => {
    unlisten.current?.();
    unlisten.current = null;
    chartRef.current = undefined;
    seriesRef.current = undefined;
    layer.current = undefined;
  }, []);
  /** The alerts stepped at a reading of the chart: those that fire are told on the tab, and an only-once one is stopped and saved. */
  /** Alerts that fired: each told on the tab, quiet or interrupting as set, and an only-once one stopped and saved. */
  const fire = useCallback(
    (fired: readonly DrawingAlert[]) => {
      if (fired.length === 0) return;
      const o = now.current;
      const { ticker, drawings, alerts: list } = held.current;
      const format = (p: number) => seriesRef.current?.priceFormatter().format(p) ?? String(p);
      reportPriceAlerts(
        o.tabId,
        fired.map((a) => ({ text: `${ticker}: ${alertWords(a, drawings, o.view, format)}`, interrupt: a.interrupt === true })),
      );
      const stopped = stoppedAfter(list, fired);
      if (stopped) saveAlerts(stopped);
    },
    [saveAlerts],
  );

  /** The drawings' and prices' alerts stepped at a reading of the chart (`alertsStep`). */
  const runAlerts = useCallback(
    (closedBySec: number) => {
      const o = now.current;
      const { ticker, drawings, alerts: list } = held.current;
      // Stepped at every reading, with alerts or none, so an alert set now is read against the price before it at the next reading.
      if (ticker === null || ticker !== o.ticker || !seriesRef.current) return;
      const r = readingsOf(points.current, o.interval, o.view, closedBySec);
      setLatestSec(r.latest?.time ?? null);
      const step = alertsStep(alertsState.current, { key: `${ticker}|${o.interval}|${o.view}`, alerts: list, drawings, ...r });
      alertsState.current = step.state;
      fire(step.fired);
    },
    [fire],
  );

  /** The indicator alerts of an interval and view stepped at a reading of its points (`indicatorAlertsStep`), from the chart's points or the hook's reads. */
  const stepIndicators = useCallback(
    (source: 'chart' | 'read', interval: ChartInterval, view: 'yes' | 'no', pts: readonly ChartPoint[], closedBySec: number) => {
      const ticker = held.current.ticker;
      if (ticker === null || ticker !== now.current.ticker) return;
      const pair = `${source}|${interval}|${view}`;
      const r = indicatorAlertsStep(indicatorStates.current.get(pair) ?? NO_INDICATOR_ALERTS_STATE, { key: `${ticker}|${pair}`, alerts: held.current.alerts, interval, view, points: pts, closedBySec });
      indicatorStates.current.set(pair, r.state);
      fire(r.fired);
    },
    [fire],
  );

  const draw = useCallback(
    (next: readonly ChartPoint[], closedBySec = Date.now() / 1000) => {
      points.current = next;
      paint();
      runAlerts(closedBySec);
      stepIndicators('chart', now.current.interval, now.current.view, next, closedBySec);
    },
    [paint, runAlerts, stepIndicators],
  );

  // While the instrument has an alert that can still fire, its tab keeps reading when hidden; the alerts shown are the instrument's
  // only once read (at a change of instrument, until the new one's are, they are the last one's).
  const live = held.current.ticker === opts.ticker && alerts.some((a) => canFire(a, drawings, latestSec));
  useEffect(() => {
    const ticker = opts.ticker;
    if (ticker === null || !live) return undefined;
    return holdAlertWatch(ticker);
  }, [opts.ticker, live]);

  // The intervals and views the instrument's indicator alerts that can still fire are read at, other than the chart's own (whose
  // points `draw` steps them on): each read here, back to `alertReadFrom` first, then its latest bars merged in, every 5 s in view and 30 s
  // hidden; a read that brings bars steps its alerts.
  const pairs = held.current.ticker === opts.ticker ? [...new Set(alerts.filter((a) => a.indicator && canFire(a, drawings, latestSec)).map((a) => `${a.indicator!.interval}|${a.indicator!.view}`))] : [];
  const readKey = pairs.filter((p) => p !== `${opts.interval}|${opts.view}`).sort().join(',');
  useEffect(() => {
    if (opts.ticker === null || readKey === '') return undefined;
    const stops = readKey.split(',').map((pair) => {
      const interval = Number(pair.split('|')[0]) as ChartInterval;
      const view = pair.split('|')[1] as 'yes' | 'no';
      let pending: Pending<ChartPoint[]> | null = null;
      let live = true; // an answer landing after the effect ended is dropped, whatever the cancel did
      const tick = () => {
        if (pending) return; // a slow read is not queued behind by the next tick
        const asked = Date.now() / 1000;
        const w = alertReadWindow(interval, asked, readHeld.current.get(pair) ?? []);
        const p = now.current.readPoints(interval, view, w.fromTs, w.toTs);
        if (!p) return;
        pending = p;
        p.promise.then(
          (pts) => {
            pending = null;
            if (!live) return;
            const had = w.full ? pts : mergedPoints(readHeld.current.get(pair) ?? [], pts, lookback(interval, asked).fromTs);
            readHeld.current.set(pair, had);
            stepIndicators('read', interval, view, had, closedAsOf(asked));
          },
          () => {
            pending = null; // the next tick tries again
          },
        );
      };
      tick();
      const timer = setInterval(tick, opts.shown ? CANDLES_POLL_MS : CANDLES_HIDDEN_POLL_MS);
      return () => {
        live = false;
        clearInterval(timer);
        pending?.cancel();
      };
    });
    return () => {
      for (const stop of stops) stop();
    };
  }, [opts.ticker, readKey, opts.shown, stepIndicators]);

  /** The alert's dialog: on the drawing selected when it takes alerts, else on a price (the latest, as the chart shows it, to start from). */
  /** A price as the chart's axis shows it. */
  const format = (p: number) => seriesRef.current?.priceFormatter().format(p) ?? String(p);
  const drawingTarget = (d: Drawing, view: 'yes' | 'no'): AlertTarget => ({ drawing: d.id, words: drawingWords(d, view, format).text, conditions: ALERT_CONDITIONS[d.kind], ended: ended(d, latestSec) });
  const openAlert = () => {
    const view = now.current.view;
    const d = held.current.drawings.find((x) => x.id === selectedRef.current);
    if (d && ALERT_CONDITIONS[d.kind].length > 0) {
      setAlerting({ target: drawingTarget(d, view), editing: null, view });
      return;
    }
    const last = [...points.current].reverse().find((p) => p.candle);
    setAlerting({ target: { price: last?.candle ? Number(last.candle.close.toPrecision(10)) : 0 }, editing: null, view });
  };
  /** The legend's bell: the dialog on the indicator, at the chart's interval and view, its values the chart's latest. */
  const alertOnIndicator = (ind: WorkspaceIndicator) => {
    const o = now.current;
    const t = held.current.ticker === o.ticker ? indicatorTarget({ kind: ind.kind, params: ind.params, interval: o.interval, view: o.view }, points.current) : null;
    if (t) setAlerting({ target: { indicator: t }, editing: null, view: o.view });
  };
  const editAlert = (a: DrawingAlert) => {
    const view = now.current.view;
    if (a.indicator) {
      // Its values the chart's latest only when the chart shows its interval and view.
      const same = a.indicator.interval === now.current.interval && a.indicator.view === view;
      const t = indicatorTarget(a.indicator, same ? points.current : []);
      if (t) setAlerting({ target: { indicator: t, sides: { subject: a.indicator.subject, against: a.indicator.against } }, editing: a, view });
      return;
    }
    const d = held.current.drawings.find((x) => x.id === a.drawing);
    setAlerting({ target: d ? drawingTarget(d, view) : { price: Number(shownPrice(a.price ?? 0, view).toPrecision(10)) }, editing: a, view });
  };
  /** The alert's dialog answered (`alertAnswer`, in the view it was asked in): a new alert added (at most MAX_ALERTS), or the alert edited; either restarted. */
  const answerAlert = (draft: AlertDraft) => {
    const a = alerting;
    setAlerting(null);
    if (!a || held.current.ticker === null) return;
    const r = alertAnswer(held.current.alerts, draft, a.view, a.editing?.id ?? null);
    if (r === 'full') {
      setNote(`an instrument keeps at most ${MAX_ALERTS} alerts`);
      return;
    }
    alertsState.current = restarted(alertsState.current, r.id);
    for (const [pair, st] of indicatorStates.current) indicatorStates.current.set(pair, indicatorRestarted(st, r.id));
    saveAlerts(r.list);
  };

  const selectedLocked = drawings.some((d) => d.id === selected && d.locked === true);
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
      <div className={s.gap} />
      <Button variant="chip" small disabled={opts.ticker === null} title="Add an alert: on the drawing selected, or on a price" aria-label="Add alert" data-testid="drawing-alert" onClick={openAlert}>
        <Icon icon={IconBell} size={16} />
      </Button>
      <Button variant="chip" small pressed={prefs.magnet} disabled={opts.ticker === null} title="Magnet: anchors on the bar's open, high, low or close" aria-label="Magnet" data-testid="drawing-magnet" onClick={() => setDrawingPref('magnet', !prefs.magnet)}>
        <Icon icon={IconMagnet} size={16} />
      </Button>
      <Button
        variant="chip"
        small
        pressed={selectedLocked}
        disabled={selected === null}
        title={selectedLocked ? 'Unlock the drawing selected' : 'Lock the drawing selected'}
        aria-label="Lock drawing"
        data-testid="drawing-lock"
        onClick={toggleLock}
      >
        <Icon icon={selectedLocked ? IconLock : IconLockOpen} size={16} />
      </Button>
      <Button variant="chip" small pressed={prefs.hidden} disabled={opts.ticker === null} title={prefs.hidden ? 'Show all drawings (Ctrl+Alt+H)' : 'Hide all drawings (Ctrl+Alt+H)'} aria-label="Hide drawings" data-testid="drawing-hide" onClick={toggleHidden}>
        <Icon icon={prefs.hidden ? IconEyeOff : IconEye} size={16} />
      </Button>
      <Button variant="chip" small disabled={selected === null} title="Remove the drawing selected (Delete)" aria-label="Remove drawing" data-testid="drawing-remove" onClick={remove}>
        <Icon icon={IconTrash} size={16} />
      </Button>
    </div>
  );
  const wordsList = (
    <>
    {measured !== null && (
      <p className={s.srOnly} data-testid="chart-measure">
        {measured}
      </p>
    )}
    <ul className={s.srOnly} aria-label="Drawings on the chart" data-testid="chart-drawings" data-hidden={prefs.hidden ? '' : undefined}>
      {drawings.map((d) => {
        const w = drawingWords(d, opts.view);
        return (
          <li key={d.id} data-from={w.from} data-to={w.to} data-selected={d.id === selected ? '' : undefined}>
            {w.text}
          </li>
        );
      })}
    </ul>
    </>
  );
  /** The words typed for the text asked about (`textAnswer`): a new text added, or the text's words changed; otherwise nothing. */
  const answer = (typed: string) => {
    const a = asking;
    setAsking(null);
    if (!a) return;
    const list = held.current.drawings;
    const next = textAnswer(list, a, typed, held.current.ticker);
    if (next === 'full') setNote(`an instrument keeps at most ${MAX_DRAWINGS} drawings`);
    else if (next !== null) commit(next, list);
  };
  const dialog = asking ? (
    <TextDialog initial={asking.id === null ? '' : asking.words} onOk={answer} onCancel={() => setAsking(null)} />
  ) : alerting ? (
    <AlertDialog
      target={alerting.target}
      {...(alerting.editing ? { initial: { condition: alerting.editing.indicator ? alerting.editing.condition : viewedCondition(alerting.editing.condition, alerting.view), trigger: alerting.editing.trigger, interrupt: alerting.editing.interrupt === true } } : {})}
      onOk={answerAlert}
      onCancel={() => setAlerting(null)}
    />
  ) : null;
  const panel =
    opts.ticker === null || !mounted ? null : (
      <PanelSection id="alerts" title="Alerts">
        <div className={s.alerts} data-testid="panel-alerts">
          {alerts.length === 0 ? (
            <p className={s.quiet}>No alerts. The bell in the chart's tools sets one, on the drawing selected or on a price.</p>
          ) : (
            <ul className={s.alertList} aria-label="Alerts">
              {alerts.map((a) => (
                <li key={a.id} className={s.alert} data-testid={`alert-${a.id}`} data-stopped={a.stopped ? '' : undefined}>
                  <div className={s.alertText}>
                    <span className={s.alertWords}>{alertWords(a, drawings, opts.view, format)}</span>
                    <span className={s.alertHow}>
                      {triggerWords(a.trigger)}
                      {a.interrupt ? ', interrupts' : ', quiet'}
                      {a.stopped ? ', fired: stopped' : canFire(a, drawings, latestSec) ? '' : ", can't fire: its drawing ends before the latest bar"}
                    </span>
                  </div>
                  {alertEditable(a) ? (
                    <Button variant="chip" small data-testid={`alert-${a.id}-edit`} onClick={() => editAlert(a)}>
                      Edit
                    </Button>
                  ) : null}
                  <Button variant="chip" small data-testid={`alert-${a.id}-remove`} onClick={() => saveAlerts(held.current.alerts.filter((x) => x.id !== a.id))}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </PanelSection>
    );
  const indicatorAlerts = held.current.ticker === opts.ticker ? alerts.flatMap((a) => (a.indicator && canFire(a, drawings, latestSec) ? [a.indicator] : [])) : [];
  return { attach, detach, draw, toolbar, wordsList, note, dialog, panel, alertOnIndicator, indicatorAlerts };
}

/** The text's words: one line, OK with some words and not too many. */
function TextDialog({ initial, onOk, onCancel }: { initial: string; onOk(words: string): void; onCancel(): void }) {
  const [typed, setTyped] = useState(initial);
  const ok = textOf(typed) !== '' && typed.length <= MAX_DRAWING_TEXT;
  return (
    <DialogShell
      title="Text"
      testId="drawing-text-dialog"
      onCancel={onCancel}
      footer={
        <>
          <Button data-testid="drawing-text-cancel" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} data-testid="drawing-text-ok" onClick={() => onOk(typed)}>
            OK
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onOk(typed);
        }}
      >
        <TextInput aria-label="The text's words" data-testid="drawing-text-words" maxLength={MAX_DRAWING_TEXT} value={typed} onChange={(e) => setTyped(e.target.value)} />
        <button type="submit" hidden />
      </form>
    </DialogShell>
  );
}
