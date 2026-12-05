/**
 * Crosshair and date range sync (decision 60, 195a; the parity phase's slice 4, step 3): the charts in view follow the one the owner
 * points at or moves, each sync a switch in the layout menu, off to start. With the crosshair's on, the others show theirs at its time;
 * with the date range's, the others show the same span of time (TradingView's date range sync: one perp at 1m and 1h shows the same hours
 * in both). Pure, so it is tested in Node: the times between a chart's points and real instants, and the page's one hub the charts join
 * (`use-chart-sync.ts` joins a chart while it is shown).
 *
 * **Instants.** A chart's point time is the instant its slot opens, but a daily point's is 00:00 UTC of its New York date (`bar-grid.ts`,
 * "Daily times"), so a span or a crosshair crosses between charts as real instants: `instantOf` and `pointTimeOf`. A logical index (the
 * library's, fractional, and past the points at either end) maps to a point time along the points, at the interval's spacing beyond them,
 * so a span reaching into the right margin keeps it.
 */
import { easternMidnightAtOrBefore, nextEasternMidnight, type ChartInterval } from '@improvedbroccoli/protocol';
import { slotTime, type ChartPoint } from './bar-grid';

const DAY = 86_400;
/** Half a day: 00:00 UTC of a date plus this is inside the New York day of that date. */
const HALF_DAY = 43_200;

/** The instant (Unix seconds) a point time stands for: its own below 1d; on 1d, its New York date's midnight, as far into that day as the time is into its UTC one. */
export function instantOf(pointTime: number, interval: ChartInterval): number {
  if (interval !== 1440) return pointTime;
  const date = Math.floor(pointTime / DAY) * DAY;
  const start = easternMidnightAtOrBefore(date + HALF_DAY);
  return start + ((pointTime - date) / DAY) * (nextEasternMidnight(date + HALF_DAY) - start);
}

/** The point time an instant falls at: `instantOf`'s inverse. */
export function pointTimeOf(instant: number, interval: ChartInterval): number {
  if (interval !== 1440) return instant;
  const start = easternMidnightAtOrBefore(instant);
  return slotTime(instant, 1440) + ((instant - start) / (nextEasternMidnight(instant) - start)) * DAY;
}

/** The point time at a logical index of `points`, between two points in proportion, beyond them at the interval's spacing; null with none. */
export function timeAtLogical(points: readonly { time: number }[], logical: number, interval: ChartInterval): number | null {
  const n = points.length;
  if (n === 0) return null;
  const step = interval * 60;
  if (logical <= 0) return points[0]!.time + logical * step;
  if (logical >= n - 1) return points[n - 1]!.time + (logical - (n - 1)) * step;
  const i = Math.floor(logical);
  const a = points[i]!.time;
  return a + (logical - i) * (points[i + 1]!.time - a);
}

/** The index of the last point at or before `time`, or -1 before them all. */
function lastAtOrBefore(points: readonly { time: number }[], time: number): number {
  let lo = 0;
  let hi = points.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.time <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** The logical index at a point time: `timeAtLogical`'s inverse; null with no points. */
export function logicalAtTime(points: readonly { time: number }[], time: number, interval: ChartInterval): number | null {
  const n = points.length;
  if (n === 0) return null;
  const step = interval * 60;
  const [first, last] = [points[0]!.time, points[n - 1]!.time];
  if (time <= first) return (time - first) / step;
  if (time >= last) return n - 1 + (time - last) / step;
  const i = lastAtOrBefore(points, time);
  const a = points[i]!.time;
  return i + (time - a) / (points[i + 1]!.time - a);
}

/** A crosshair as it crosses between charts: its instant, its price (null in an indicator's pane), and the instrument and view it is on (`instrumentKey`). */
export interface CrosshairAt {
  instant: number;
  price: number | null;
  instrument: string;
}

/** The key that tells charts of one instrument and view (a perp's, or an event market's in YES or NO), whose prices are alike. */
export const instrumentKey = (ticker: string, view: 'yes' | 'no'): string => `${ticker}:${view}`;

/**
 * Where a chart shows a crosshair that is at `at` on another: on its point whose slot holds the instant (a 1h chart's 10:00 bar for a
 * 1m chart's 10:37), at the same price on the same instrument and view, else (or with no price: pointed at in an indicator's pane) at
 * that point's close, or the last close before it (a quiet slot); null when the instant is outside its points, or no close is held at
 * or before it.
 */
export function crosshairOn(points: readonly ChartPoint[], at: CrosshairAt, interval: ChartInterval, instrument: string): { time: number; price: number } | null {
  const slot = slotTime(at.instant, interval);
  const i = lastAtOrBefore(points, slot);
  if (i < 0 || slot > points[i]!.time) return null;
  const time = points[i]!.time;
  if (at.instrument === instrument && at.price !== null) return { time, price: at.price };
  for (let j = i; j >= 0; j--) {
    const c = points[j]!.candle;
    if (c) return { time, price: c.close };
  }
  return null;
}

/** A span of time, in instants. */
export interface InstantRange {
  from: number;
  to: number;
}

/** A chart in the hub: it shows another's crosshair (null: none) or span of time. */
export interface SyncMember {
  crosshair(at: CrosshairAt | null): void;
  range(r: InstantRange): void;
}

export interface ChartSync {
  /** A shown chart joins under its tab's id; returns its leaving. */
  join(id: string, member: SyncMember): () => void;
  /** The owner's pointer on `id`'s chart (null: it left): every other chart shows it, while the crosshair's switch is on. */
  crosshair(id: string, at: CrosshairAt | null): void;
  /** The owner moved `id`'s span of time: every other chart shows it, while the date range's switch is on. */
  range(id: string, r: InstantRange): void;
  /** The switches; turning the crosshair's off clears the crosshairs shown for another chart. */
  set(on: { crosshair: boolean; range: boolean }): void;
}

export function createChartSync(): ChartSync {
  const members = new Map<string, SyncMember>();
  let on = { crosshair: false, range: false };
  const others = (id: string) => [...members].flatMap(([k, m]) => (k === id ? [] : [m]));
  return {
    join(id, member) {
      members.set(id, member);
      return () => {
        if (members.get(id) === member) members.delete(id);
      };
    },
    crosshair(id, at) {
      if (on.crosshair) for (const m of others(id)) m.crosshair(at);
    },
    range(id, r) {
      if (on.range) for (const m of others(id)) m.range(r);
    },
    set(next) {
      const cleared = on.crosshair && !next.crosshair;
      on = { crosshair: next.crosshair, range: next.range };
      if (cleared) for (const m of members.values()) m.crosshair(null);
    },
  };
}

/** The page's. */
export const chartSync = createChartSync();
