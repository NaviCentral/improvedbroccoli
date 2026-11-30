/**
 * What the ladder's probability chart draws, with no drawing in it: each market's history from Kalshi's candlesticks
 * (`EventHistoryMarket`, oldest first) joined with the live mids, and, for a bracket event, stacked.
 *
 * Stacked, each series' value is the running total of the mids up to and including its market, in the markets' order, so the top
 * series' height is the sum of all the mids: 100% when the prices are fair, more when the book carries an overround. That height is
 * the reason a bracket event is stacked at all. A market with no mid at a moment counts as 0 there and is flagged
 * `missing`, so the stack doesn't break and the gap is still known (the chart marks such a market in its legend).
 *
 * The series are in the order of the live markets (the table's strike order), with any market only the history has after them.
 *
 * Lightweight Charts wants times as Unix seconds, ascending, with no duplicates; everything here keeps that.
 *
 * A push (up to 4 a second) moves only the live point, so there are two ways in: `buildProbabilityChart` works out everything (when the
 * history or the set of markets changes), and `liveColumn` works out just the last point of each series from the pushed mids. The history
 * is cleaned (sorted, one point per time) once per history array, not once per push.
 */
import type { EventHistoryMarket, EventHistoryPeriod, EventHistoryPoint } from '@improvedbroccoli/protocol';

export type ProbabilityChartKind = 'stacked' | 'lines';

/** A market's live mid, from the event's push. */
export interface LiveMid {
  ticker: string;
  label: string;
  mid: number | null;
}

export interface SeriesPoint {
  /** Unix seconds: the end of a slot. */
  time: number;
  /** What is drawn at this time: the running total for a stacked chart (a fraction, 0 up to the sum of the mids), the market's own mid for a line; null for a line with no mid. */
  value: number | null;
  /** The market's own mid at this time, null when it had none. */
  mid: number | null;
  /** True when the market had no mid at this time (a stacked chart counted it as 0 in the total). */
  missing: boolean;
}

export interface ProbabilitySeries {
  ticker: string;
  label: string;
  color: string;
  points: SeriesPoint[];
}

export interface ProbabilityChartData {
  kind: ProbabilityChartKind;
  /** True when there is no history to draw: no market, or no point in any of them. */
  empty: boolean;
  /** Every time, ascending, with no duplicates; each series has a point at every one. */
  times: number[];
  /** In the live markets' order, then any market only the history has. */
  series: ProbabilitySeries[];
  /** Where the live point is: the end of the slot the data was built in, or the history's latest time when that is later (a clock that is ahead). It is the last time too. */
  liveTime: number;
  /** The highest value drawn (a fraction): for stacked, the highest the sum of the mids reached. At least 1 for stacked, since the axis never ends below 100%. */
  maxValue: number;
}

export interface ProbabilityChartInput {
  kind: ProbabilityChartKind;
  history: readonly EventHistoryMarket[];
  live: readonly LiveMid[];
  periodMinutes: EventHistoryPeriod;
  /** The time now, Unix seconds. */
  nowSec: number;
  /** Each market's last live mid that was not null, for a market whose live mid is null now: it keeps its last value rather than dropping out of the stack. */
  held?: ReadonlyMap<string, number>;
}

/** The end of the slot that `nowSec` is in: where the live point goes, as that slot's bar is still forming (unless the history is already past it). */
export function slotEnd(nowSec: number, periodMinutes: EventHistoryPeriod): number {
  const slot = periodMinutes * 60;
  return (Math.floor(nowSec / slot) + 1) * slot;
}

/** The points ascending and with one per time (the last of a repeated time wins), dropping any with a time that isn't a number. */
function cleaned(points: readonly EventHistoryPoint[]): EventHistoryPoint[] {
  const byTime = new Map<number, number | null>();
  for (const p of points) if (Number.isFinite(p.ts)) byTime.set(p.ts, p.mid !== null && Number.isFinite(p.mid) ? p.mid : null);
  return [...byTime].sort((a, b) => a[0] - b[0]).map(([ts, mid]) => ({ ts, mid }));
}

/** The cleaned history, kept per history array: a push cleans nothing again, and a new read of the history is a new array. */
const cleanedCache = new WeakMap<readonly EventHistoryMarket[], Map<string, EventHistoryPoint[]>>();

function cleanedHistory(history: readonly EventHistoryMarket[]): Map<string, EventHistoryPoint[]> {
  let byTicker = cleanedCache.get(history);
  if (!byTicker) {
    byTicker = new Map();
    for (const m of history) if (!byTicker.has(m.ticker)) byTicker.set(m.ticker, cleaned(m.points));
    cleanedCache.set(history, byTicker);
  }
  return byTicker;
}

/** The mid to draw for a live market: its own, else its last non-null one, else `fallback`. A book with no mid (both sides empty, crossed, or one side empty and the other not pinning the price: a lone bid under 90% or ask over 10%; `midOf`, the history's rule), and must not drop the market out of the stack. */
const liveMidOf = (l: LiveMid, held: ReadonlyMap<string, number> | undefined, fallback: number | null): number | null => l.mid ?? held?.get(l.ticker) ?? fallback;

/** A market's points with its live mid added at `now`, which is never before the last point (see `buildProbabilityChart`): replacing the last point when that is the same time. */
function withLive(points: EventHistoryPoint[], live: LiveMid | undefined, held: ReadonlyMap<string, number> | undefined, now: number): EventHistoryPoint[] {
  if (!live) return points;
  const last = points[points.length - 1];
  if (!last || last.ts < now) return [...points, { ts: now, mid: liveMidOf(live, held, last?.mid ?? null) }];
  const mid = liveMidOf(live, held, null);
  return mid === null ? points : [...points.slice(0, -1), { ts: now, mid }]; // with no mid at all, the bar's is left as it was
}

const round = (v: number): number => Math.round(v * 1e9) / 1e9; // keeps a running total of fractions free of 0.30000000000000004

export function buildProbabilityChart(input: ProbabilityChartInput): ProbabilityChartData {
  const { kind, history, live, periodMinutes, nowSec, held } = input;
  const slotNow = slotEnd(nowSec, periodMinutes);
  const liveBy = new Map<string, LiveMid>();
  for (const l of live) if (!liveBy.has(l.ticker)) liveBy.set(l.ticker, l);

  if (!history.some((m) => m.points.length > 0)) return { kind, empty: true, times: [], series: [], liveTime: slotNow, maxValue: kind === 'stacked' ? 1 : 0 };

  // The live markets' order first (it is the table's), then whatever only the history has.
  const cleanedBy = cleanedHistory(history);
  // Where the live point goes: the end of the local slot, or the latest time the history already has when that is later (Kalshi's clock
  // can be ahead of ours). The live point then lands on that newest bar instead of being dropped, so it still follows the mids, and no
  // series ever has a point after it, which Lightweight Charts would refuse an update for.
  let now = slotNow;
  for (const points of cleanedBy.values()) {
    const last = points[points.length - 1];
    if (last && last.ts > now) now = last.ts;
  }
  const order = [...liveBy.keys(), ...[...cleanedBy.keys()].filter((t) => !liveBy.has(t))];
  const markets = order.map((ticker) => {
    const l = liveBy.get(ticker);
    return { ticker, label: l?.label ?? ticker, points: withLive(cleanedBy.get(ticker) ?? [], l, held, now) };
  });

  const times = [...new Set(markets.flatMap((m) => m.points.map((p) => p.ts)))].sort((a, b) => a - b);

  // Each market's mid at every time: its own where it has a point, carried forward from its last one where it hasn't, null before its first.
  const mids = markets.map((m) => {
    const byTime = new Map(m.points.map((p) => [p.ts, p.mid]));
    let carried: number | null = null;
    return times.map((t) => {
      if (byTime.has(t)) carried = byTime.get(t) ?? null;
      return carried;
    });
  });

  const colors = seriesColors(markets.length);
  let maxValue = kind === 'stacked' ? 1 : 0;
  const running = times.map(() => 0);
  const series = markets.map((m, i): ProbabilitySeries => {
    const points = times.map((time, k): SeriesPoint => {
      const mid = mids[i]![k]!;
      let value: number | null = mid;
      if (kind === 'stacked') {
        running[k] = round(running[k]! + (mid ?? 0));
        value = running[k]!;
      }
      if (value !== null && value > maxValue) maxValue = value;
      return { time, value, mid, missing: mid === null };
    });
    return { ticker: m.ticker, label: m.label, color: colors[i]!, points };
  });
  return { kind, empty: false, times, series, liveTime: now, maxValue };
}

/** The live point of every series (in `data.series` order), from a push: what each series' `update()` is given. */
export interface LiveColumn {
  time: number;
  points: SeriesPoint[];
  /** The highest value in the column, for the stacked axis' top. */
  maxValue: number;
}

/**
 * The last point of each series for the live mids now, without working out the rest again. A market's mid is its live one, else its last
 * non-null one, else what the point already held. Null when the data can't take it as its last point: no data, a live market the data
 * doesn't have (the caller then builds the whole thing again). A history that runs past the local slot is no obstacle: `liveTime` is then
 * that latest time, and the live mids replace its mid there.
 */
export function liveColumn(data: ProbabilityChartData, live: readonly LiveMid[], held?: ReadonlyMap<string, number>): LiveColumn | null {
  if (data.empty || data.times[data.times.length - 1] !== data.liveTime) return null;
  const liveBy = new Map(live.map((l) => [l.ticker, l]));
  const have = new Set(data.series.map((x) => x.ticker));
  for (const t of liveBy.keys()) if (!have.has(t)) return null;
  const stacked = data.kind === 'stacked';
  let running = 0;
  let maxValue = stacked ? 1 : 0;
  const points = data.series.map((x): SeriesPoint => {
    const last = x.points[x.points.length - 1]!;
    const l = liveBy.get(x.ticker);
    const mid = l ? liveMidOf(l, held, last.mid) : last.mid;
    let value: number | null = mid;
    if (stacked) {
      running = round(running + (mid ?? 0));
      value = running;
    }
    if (value !== null && value > maxValue) maxValue = value;
    return { time: data.liveTime, value, mid, missing: mid === null };
  });
  return { time: data.liveTime, points, maxValue };
}

/** What a push comes to: the data to draw, and the live column to move the series by (null when the data was built again instead, or has nothing to draw). */
export interface PushedChart {
  data: ProbabilityChartData;
  column: LiveColumn | null;
}

/**
 * What to do with a push of live mids, given the data as last built: when its last point can take them (`liveColumn`), the data is kept
 * and only the column moves the series; when it can't (a live market the data doesn't have yet), the data is built again from the mids
 * now, since the same data would go on holding the old ones. Data with nothing to draw is kept as it is. The caller asks this on every
 * push, and the answer is the same data object whenever nothing needs building, so it is only built again in the second case.
 */
export function applyPush(data: ProbabilityChartData, input: ProbabilityChartInput): PushedChart {
  if (data.empty) return { data, column: null };
  const column = liveColumn(data, input.live, input.held);
  return column ? { data, column } : { data: buildProbabilityChart(input), column: null };
}

/** `n` colours that stay apart for neighbours (the golden angle round the hue wheel, with the lightness varying), as `#rrggbb`, which Lightweight Charts reads. */
export function seriesColors(n: number): string[] {
  return Array.from({ length: n }, (_, i) => hslToHex((215 + i * 137.508) % 360, 0.62, 0.5 + (i % 3) * 0.06));
}

function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  const hex = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${hex(r!)}${hex(g!)}${hex(b!)}`;
}
