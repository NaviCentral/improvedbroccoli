/**
 * History on scroll for the candle chart (docs/plan.md, "The chart, read-only, in detail", step 1). Pure, so it is tested in Node.
 *
 * - **When:** the owner has scrolled or zoomed the chart (the first view's fit puts its left edge on the oldest point, which must not ask
 *   by itself), and the visible logical range's left edge is within `HISTORY_MARGIN_BARS` of the oldest point held (index 0).
 * - **What:** the `LOOKBACK_BARS` bars before the start of what is held, ending just before it: `[heldFromTs - 400 × step, heldFromTs)`,
 *   the same request shape as the first read (`lookback`), and never earlier than the bar the market opened in when the page knows it.
 * - **Never two at once,** and none once the held range reached the market's open, a reply came back empty while the open is not known,
 *   or one more window would take the grid past `MAX_POINTS` (whose cut would drop the oldest points again). With the open known, an
 *   empty reply is a quiet stretch: the window counts as held (its slots blank, lesson 2) and the next one goes on before it. A failed read is tried again after the first read's
 *   waits (`REST_RETRY_MS`, the last repeating), when the view next asks.
 * - **The merge** (lesson 1): whole-second times, strictly ascending, one bar per second; a reply replaces what is held inside its own
 *   window and wins a tie, and what is held outside it is kept.
 *
 * - **A reload** reads the lookback again and keeps what was scrolled back to, unless what is held ends before the lookback's start: then
 *   it starts again (`reloadWindow`), so no stretch that was never read is drawn as quiet.
 * - **Armed by the owner only** (`ownersMove`): a range changed during a press on the chart or just after a wheel.
 *
 * A new ticker or interval starts again (`startHistory`); a reply or failure for a window that is not the one pending is ignored.
 */
import { barOpen, type Bar, type ChartInterval } from '@improvedbroccoli/protocol';
import { MAX_POINTS } from './bar-grid';
import { LOOKBACK_BARS, REST_RETRY_MS } from './candle-model';

/** The left edge within this many bars of the oldest point held asks for the window before it. */
export const HISTORY_MARGIN_BARS = 20;

/** A read's range: the bars that opened in `[fromTs, toTs)`, whole seconds. */
export interface CandleWindow {
  fromTs: number;
  toTs: number;
}

export interface HistoryState {
  /** The ticker and interval this is for. */
  key: string;
  /** The owner has scrolled or zoomed since the first view. */
  armed: boolean;
  /** The window asked for and not answered yet. */
  pending: CandleWindow | null;
  /** A reply came back empty with the market's open not known: there is nothing older to ask for. */
  done: boolean;
  /** Older reads that failed in a row, and the time (ms) before which none is tried again. */
  failures: number;
  retryAt: number;
}

/** A ticker and interval with nothing asked for yet. */
export function startHistory(key: string): HistoryState {
  return { key, armed: false, pending: null, done: false, failures: 0, retryAt: 0 };
}

/** The owner scrolled or zoomed the chart. */
export function armHistory(state: HistoryState): HistoryState {
  return state.armed ? state : { ...state, armed: true };
}

/** How long after a wheel a change of the visible range is still the wheel's. */
export const WHEEL_ARM_MS = 500;

/**
 * Whether a change of the visible range is the owner's scroll or zoom, which arms history on scroll: one made while a button is held on
 * the chart (a drag), or within `WHEEL_ARM_MS` of a wheel. A plain click, or a drag on the price axis, changes no range and so arms
 * nothing; a fit, a reload or a live bar outside a press is the chart's own move.
 */
export function ownersMove(pressed: boolean, lastWheelMs: number, nowMs: number): boolean {
  return pressed || nowMs - lastWheelMs <= WHEEL_ARM_MS;
}

/**
 * What a reload's reply does to what is held (re-show, back from All outcomes, after a lost port, a retry). `w` is the read, the lookback
 * up to now; `held` the span the bars held were read over (null with none). When what is held reaches the lookback's start, the reply is
 * merged in and the start scrolled back to is kept. When it ends before it (a tab hidden longer than the lookback), the stretch between
 * was never read and would be drawn as quiet (lesson 2): the reply starts the bars again, the span is the lookback's, and history on
 * scroll and the first view's fit start again with it.
 */
export function reloadWindow(held: CandleWindow | null, w: CandleWindow): { span: CandleWindow; restart: boolean } {
  if (held === null || held.toTs < w.fromTs) return { span: { fromTs: w.fromTs, toTs: w.toTs }, restart: true };
  return { span: { fromTs: Math.min(held.fromTs, w.fromTs), toTs: Math.max(held.toTs, w.toTs) }, restart: false };
}

export interface HistoryView {
  /** The chart's visible logical range (index 0 is the oldest point held), or null with none. */
  range: { from: number; to: number } | null;
  /** The start of what is held (the `fromTs` its points were laid from) and its end, whole seconds. */
  heldFromTs: number;
  heldToTs: number;
  interval: ChartInterval;
  /** The market's open, Unix seconds, or null when the page doesn't know it. */
  openTs: number | null;
  nowMs: number;
}

/** The window to ask for now, or null. The caller marks it asked (`askedHistory`) when it sends it. */
export function olderWindow(state: HistoryState, v: HistoryView): CandleWindow | null {
  if (!state.armed || state.done || state.pending !== null || v.nowMs < state.retryAt) return null;
  if (v.range === null || v.range.from >= HISTORY_MARGIN_BARS) return null;
  const step = v.interval * 60;
  const toTs = Math.floor(v.heldFromTs);
  if ((Math.floor(v.heldToTs) - toTs) / step + LOOKBACK_BARS > MAX_POINTS) return null;
  const opened = v.openTs === null ? -Infinity : barOpen(Math.floor(v.openTs), v.interval);
  if (toTs <= opened) return null;
  return { fromTs: Math.max(toTs - LOOKBACK_BARS * step, opened), toTs };
}

const same = (a: CandleWindow | null, b: CandleWindow): boolean => a !== null && a.fromTs === b.fromTs && a.toTs === b.toTs;

/** The window was sent. */
export function askedHistory(state: HistoryState, w: CandleWindow): HistoryState {
  return { ...state, pending: { ...w } };
}

/**
 * The reply to `w` (the pending window; any other is ignored). `merge` when `w` now counts as held: its bars are merged in and what is
 * held starts at `w.fromTs`. An empty reply is held too when the market's open (`openTs`) is known, so the next window goes further
 * back; with the open not known it ends history. Only the bars' times are read, so the perp chart passes its bars' starts.
 */
export function answeredHistory(state: HistoryState, w: CandleWindow, bars: readonly { time: number }[], openTs: number | null): { state: HistoryState; merge: boolean } {
  if (!same(state.pending, w)) return { state, merge: false };
  const merge = openTs !== null || bars.some((b) => Number.isFinite(b.time));
  return { state: { ...state, pending: null, done: !merge, failures: 0, retryAt: 0 }, merge };
}

/** The read of `w` failed: tried again after the next wait, which is returned (ms), or null when `w` was not the one pending. */
export function failedHistory(state: HistoryState, w: CandleWindow, nowMs: number): { state: HistoryState; waitMs: number | null } {
  if (!same(state.pending, w)) return { state, waitMs: null };
  const waitMs = REST_RETRY_MS[Math.min(state.failures, REST_RETRY_MS.length - 1)]!;
  return { state: { ...state, pending: null, failures: state.failures + 1, retryAt: nowMs + waitMs }, waitMs };
}

/**
 * `incoming` (a read of `w`) merged into `held`: the held bars inside `[w.fromTs, w.toTs)` give way to it, those outside are kept, times
 * are cut to whole seconds and sorted, and two bars in the same second are one, the incoming one winning. Neither input is changed.
 */
export function mergeBars(held: readonly Bar[], incoming: readonly Bar[], w: CandleWindow): Bar[] {
  const bySecond = new Map<number, Bar>();
  const put = (b: Bar) => {
    if (!Number.isFinite(b.time)) return;
    const time = Math.floor(b.time);
    bySecond.set(time, time === b.time ? b : { ...b, time });
  };
  for (const b of held) if (!(b.time >= w.fromTs && b.time < w.toTs)) put(b);
  for (const b of incoming) put(b);
  return [...bySecond.values()].sort((a, b) => a.time - b.time);
}

/** How many points came before the old first point in `next` (0 when it is not there): what the view's logical range moves by. */
export function prependedCount(prev: readonly { time: number }[], next: readonly { time: number }[]): number {
  const first = prev[0];
  if (!first) return 0;
  let lo = 0;
  let hi = next.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = next[mid]!.time;
    if (t === first.time) return mid;
    if (t < first.time) lo = mid + 1;
    else hi = mid - 1;
  }
  return 0;
}
