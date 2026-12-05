/**
 * The candle chart's pure parts, so they are tested in Node: the six intervals, how far back the first read goes, the fit's timing
 * (screen.md, chart lessons 5 and 6), what the applied range being off by more than a bar means, which points a live update touches,
 * where a time sits on the bar grid, and the owner's fills as markers.
 */
import type { ChartInterval, OwnerFill } from '@improvedbroccoli/protocol';
import { MINUS } from '../theme/numbers';
import { slotEnd, slotTime, type ChartPoint } from './bar-grid';

/** The six intervals, in the order of the buttons. */
export const INTERVALS: readonly { value: ChartInterval; label: string }[] = [
  { value: 1, label: '1m' },
  { value: 5, label: '5m' },
  { value: 15, label: '15m' },
  { value: 60, label: '1h' },
  { value: 240, label: '4h' },
  { value: 1440, label: '1d' },
];

/** An interval's button label ("15m"). */
export const intervalLabel = (iv: ChartInterval): string => INTERVALS.find((i) => i.value === iv)?.label ?? `${iv}m`;

/** How many bars the first read asks for. */
export const LOOKBACK_BARS = 400;

/** The room left to the right of the newest bar, in bars, so that the time axis' last label is not cut off at the chart's edge. */
export const RIGHT_OFFSET_BARS = 4;

/** After this long without a reply from the REST read, the chart fits what it holds (lesson 6). */
export const FIT_WAIT_MS = 10_000;
/** A failed read of the bars is tried again after these waits, the last repeating (the core's storage may not be up yet at a start). */
export const REST_RETRY_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000];

/** The most fits in a row made again because the applied range was off, so a range that never settles cannot keep it going. */
export const MAX_REFITS = 3;

/** New York's midnight that began the day holding `ts` (Unix seconds): VWAP's session's start (decision 58, 182a). */
export const dayStartOf = (ts: number): number => slotEnd(slotTime(ts, 1440) - 86_400, 1440);

/**
 * The window the first read asks for: LOOKBACK_BARS bars up to now, in whole seconds; an intraday chart's reaching back at least to New
 * York's midnight, so the day's VWAP (decision 58, 182a) has its whole session from the first view (the owner's 188b, 2026-12-04: at 1m,
 * 400 bars are under 7 hours; from 5m, 400 bars are more than a day). The first view still shows the newest LOOKBACK_BARS (`fitWindow`).
 */
export function lookback(interval: ChartInterval, nowSec: number): { fromTs: number; toTs: number } {
  const toTs = Math.floor(nowSec);
  const fromTs = toTs - LOOKBACK_BARS * interval * 60;
  return { fromTs: interval < 1440 ? Math.min(fromTs, dayStartOf(toTs)) : fromTs, toTs };
}

/** The logical range a fit shows over `count` points: the newest LOOKBACK_BARS of them, and the room left to the right of the newest. */
export const fitWindow = (count: number, rightOffset: number = RIGHT_OFFSET_BARS): { from: number; to: number } => ({ from: Math.max(0, count - LOOKBACK_BARS), to: count - 1 + rightOffset });

// ---- The fit (lessons 5 and 6) ----------------------------------------------------------------------------------------

export interface FitState {
  /** The view has been fitted for this ticker and interval. */
  fitted: boolean;
  /** The REST read failed or took 10 s: the chart no longer waits for it, and the first live bar fits it. */
  gaveUp: boolean;
}

export const NOT_FITTED: FitState = { fitted: false, gaveUp: false };

export type FitEvent = 'rest' | 'rest-failed' | 'timeout' | 'live';

/**
 * What an event does to the fit. `holds` is how many points the chart holds after the event (an empty series is never fitted). The first
 * view fits once the REST bars land; with no reply after 10 s or a failed one it fits what it holds, or, when it holds nothing, on the
 * first live bar. A late REST reply after that is merged, not fitted.
 */
export function fitStep(state: FitState, event: FitEvent, holds: number): { state: FitState; fit: boolean } {
  const gaveUp = state.gaveUp || event === 'rest-failed' || event === 'timeout';
  const mayFit = !state.fitted && holds > 0 && (event === 'rest' || gaveUp);
  return { state: { fitted: state.fitted || mayFit, gaveUp }, fit: mayFit };
}

/**
 * Whether the range Lightweight Charts applied after a fit is off by more than a bar from what was asked for (`fitWindow`): its first
 * point at the left edge, the newest in view and no further right than the room left for it. No range (no data, or no size yet) is not
 * "off".
 */
export function appliedRangeOff(range: { from: number; to: number } | null, count: number, rightOffset: number = RIGHT_OFFSET_BARS): boolean {
  if (range === null || count === 0) return false;
  const last = count - 1;
  return Math.abs(range.from - fitWindow(count, rightOffset).from) > 1 || range.to < last - 1 || range.to > last + rightOffset + 1;
}

// ---- Points -------------------------------------------------------------------------------------------------------------

/**
 * Where a live update has to start: the index of the old last point, when the new points are the old ones with that one changed and more
 * after it (the series' `update` calls from there). Null when anything earlier changed or points went missing: set all of it again.
 * A different view (YES or NO) from the one shown changes every point's prices whatever the times, so it is always set again.
 */
export function tailFrom(prev: readonly ChartPoint[], next: readonly ChartPoint[], shownView: 'yes' | 'no', view: 'yes' | 'no'): number | null {
  if (shownView !== view) return null;
  if (prev.length === 0 || next.length < prev.length) return null;
  if (next[0]!.time !== prev[0]!.time) return null;
  const before = prev.length - 2;
  if (before >= 0 && next[before]!.time !== prev[before]!.time) return null;
  return prev.length - 1;
}

/**
 * Where a time sits on the points' grid, as a (fractional) logical index: the index of the last point at or before it plus how far
 * into the slot it is, so a time beyond the newest point (the close time) continues the grid at its step. Null when there are no points.
 */
export function logicalOf(points: readonly { time: number }[], time: number, stepSec: number): number | null {
  if (points.length === 0) return null;
  let lo = 0;
  let hi = points.length - 1;
  if (time < points[0]!.time) return (time - points[0]!.time) / stepSec;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid]!.time <= time) lo = mid;
    else hi = mid - 1;
  }
  const next = points[lo + 1];
  return lo + (time - points[lo]!.time) / (next ? next.time - points[lo]!.time : stepSec);
}

/**
 * The time at a logical index, `logicalOf` the other way: a point's own time at its index, between two points the time as far between
 * their times, and before the first or after the last a slot's length (`stepSec`) per index; null with no points. A click's place on
 * the chart in time (a drawing's anchor), the chart's empty space to the right included.
 */
export function timeAtLogical(points: readonly { time: number }[], logical: number, stepSec: number): number | null {
  const last = points.length - 1;
  if (last < 0) return null;
  if (logical <= 0) return points[0]!.time + logical * stepSec;
  if (logical >= last) return points[last]!.time + (logical - last) * stepSec;
  const i = Math.floor(logical);
  const [a, b] = [points[i]!.time, points[i + 1]!.time];
  return a + (logical - i) * (b - a);
}

// ---- The owner's fills --------------------------------------------------------------------------------------------------

export interface FillMarker {
  time: number;
  /** At the fill's price on the scale. */
  position: 'atPriceMiddle';
  /** The fill's price in the viewed side's terms, 0 to 100 (percent), as the candles are. */
  price: number;
  shape: 'arrowUp' | 'arrowDown';
  /** 'up' or 'down': the theme's colour for it. */
  tone: 'up' | 'down';
  text: string;
}

/**
 * The fills as markers on the slots they fall in (`slotTime`, so a daily slot is its New York date), in the viewed side's terms, each at
 * its price (`price / 100` for a fill on the viewed side, `100 - price / 100` for one on the other) and worded "<count> @ <price>":
 * buying the viewed side or selling the other is an up arrow, the opposite an arrow down. A fill before the first point or after the last
 * is not drawn. Oldest first, as the library wants.
 */
export function fillMarkers(fills: readonly OwnerFill[], view: 'yes' | 'no', points: readonly { time: number }[], interval: ChartInterval): FillMarker[] {
  const stepSec = interval * 60;
  const out: FillMarker[] = [];
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return out;
  for (const f of fills) {
    const slot = slotTime(f.ts, interval);
    if (slot < first.time || slot > last.time) continue;
    const at = Math.floor(logicalOf(points, slot, stepSec)!);
    const long = (f.side === view) === (f.action === 'buy');
    const price = +(f.side === view ? f.price / 100 : 100 - f.price / 100).toFixed(2);
    out.push({
      time: points[Math.min(at, points.length - 1)]!.time,
      position: 'atPriceMiddle',
      price,
      shape: long ? 'arrowUp' : 'arrowDown',
      tone: long ? 'up' : 'down',
      text: `${+(f.count / 100).toFixed(2)} @ ${price}`,
    });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** A price under the crosshair and on the last-price label: a percentage with at most two decimals and no trailing zeros (50%, 12.5%). */
export function formatScalePercent(v: number): string {
  const rounded = +v.toFixed(2); // -0 for a small negative, which `< 0` leaves unsigned
  return rounded < 0 ? `${MINUS}${-rounded}%` : `${rounded}%`;
}

/**
 * The price scale's tick labels: a probability is never below 0% or above 100%, so a tick there (the room kept under the candles for the
 * volume bars puts the scale's bottom below 0) is left blank. Only the tick marks use this; the crosshair and the last price use `formatScalePercent`.
 */
export function formatScaleTicks(prices: readonly number[]): string[] {
  return prices.map((v) => {
    const rounded = +v.toFixed(2);
    return rounded < 0 || rounded > 100 ? '' : formatScalePercent(rounded);
  });
}

/** The least span, in points of percent, a fitted price axis shows, so a market that has not moved is not zoomed into noise. */
export const MIN_FIT_SPAN = 4;

/**
 * The fitted price axis, in percent: the visible bars' range (`base`, null with none) plus the live price (the newest close) and the
 * owner's fills drawn (`extra`: a marker's price never widens the library's own range, so a fill off the bars would be off the pane), at least
 * `MIN_FIT_SPAN` wide, 10% of the span of room each side, and kept within 0 to 100 (a window that would cross an end slides along it).
 * Null when there is nothing to fit.
 */
export function fitRange(base: { min: number; max: number } | null, live: number | null, extra: readonly number[] = []): { min: number; max: number } | null {
  let lo = base ? base.min : Infinity;
  let hi = base ? base.max : -Infinity;
  for (const p of live === null ? extra : [live, ...extra]) {
    lo = Math.min(lo, p);
    hi = Math.max(hi, p);
  }
  if (lo > hi) return null;
  const span = Math.max(hi - lo, MIN_FIT_SPAN);
  const half = span / 2 + span * 0.1;
  const mid = (lo + hi) / 2;
  let min = mid - half;
  let max = mid + half;
  if (min < 0) [min, max] = [0, Math.min(100, max - min)];
  else if (max > 100) [min, max] = [Math.max(0, min - (max - 100)), 100];
  return { min, max };
}
