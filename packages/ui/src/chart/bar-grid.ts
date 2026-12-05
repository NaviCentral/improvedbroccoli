/**
 * The candle chart's bar grid (docs/screen.md, "The chart's lessons" 1 to 4). Pure, so it is tested in Node.
 *
 * The core sends raw bars. This module lays them on a regular grid for the chosen interval and gives the chart points it can take:
 *
 * - **Lesson 1:** times are whole seconds and strictly ascend; bars in the same slot merge, and a live bar merges into the last point
 *   instead of going back in time.
 * - **Lesson 2:** a slot with no bar is a whitespace point (a time with no `candle`), so time stays proportional. A candle is drawn only
 *   for a bar that had trades; the daily grid is 24 hours apart whatever the clock change.
 * - **Lesson 3:** a price is one strictly between $0 and $1. A $0 placeholder or an empty side is none: it draws no candle and
 *   is never mirrored into the NO view. Only the trade OHLC feeds a candle, and `previous` is never read.
 * - **The bid and the ask** (the chart phase's step 2): each point carries its bar's closing bid and closing ask in the view's terms, as the
 *   candle is: NO's bid is 100% less YES's ask and NO's ask 100% less YES's bid. A side that is none in the bar, or Kalshi's placeholder
 *   (a $0 bid, an ask of $0 or $1), is absent, so it is never a price at 0 or 100% and never mirrored. Bars joined in one slot take the
 *   later bar's closes, an absent side included. `quote-lines.ts` turns them into the two lines' points, carried across quiet slots; a
 *   bar's point that shows nothing else (no trade, no volume, both sides empty) is marked `bar`, so it isn't taken for a quiet slot.
 * - **Lesson 4:** day breaks, below 1d only, at the first point of each New York day.
 *
 * **Daily times.** Kalshi stamps daily bars 23 or 25 hours apart across a clock change, and the chart wants a 24-hour grid. A daily
 * point's time is therefore not an instant: it is 00:00 UTC of the bar's New York calendar date, so the dates sit exactly 24 hours
 * apart and the chart's axis (which reads times as UTC) shows the New York date. `slotTime` turns any real instant (a fill, the close
 * time) into the time of its slot, for every interval, so markers and lines land on the right point.
 *
 * **Volume** is in whole contracts here (the bar's 0.01-contract units divided by 100).
 */
import { barEnd, barOpen, easternMidnightAtOrBefore, nextEasternMidnight, type Bar, type ChartInterval } from '@improvedbroccoli/protocol';

/** One point for the chart. `candle` (0 to 100, percent of the chosen view) is absent for a quiet slot. */
export interface ChartPoint {
  /** Whole seconds, strictly ascending in a series. */
  time: number;
  candle?: { open: number; high: number; low: number; close: number };
  /** Whole contracts (0 for a quiet slot). */
  volume: number;
  /** The bar's closing bid in the view's terms (0 to 100, percent); absent for a quiet slot or an empty side. */
  bid?: number;
  /** The bar's closing ask, as `bid`. */
  ask?: number;
  /** Open interest at the bar's end, whole contracts (the Open Interest indicator's; decision 58); absent when the bar didn't give it. */
  openInterest?: number;
  /** A perp's funding rate in percent, the last funding's at or before the bar's open (the Funding Rate indicator's; decision 58); absent before the first held. */
  funding?: number;
  /** A perp's premium index in percent, the bar's last minute's held (the Premium Index indicator's; decision 58, 184a); absent where none is. */
  premium?: number;
  /**
   * Set only on a bar's point that shows nothing else of its bar (no trade, no volume, both sides empty), so it is never read as a quiet
   * slot: the bid and ask lines carry on across a quiet slot and stop at an empty side (`quote-lines.ts`).
   */
  bar?: true;
}

type Candle = NonNullable<ChartPoint['candle']>;
type Quotes = Pick<ChartPoint, 'bid' | 'ask'>;

/** Most points `toChartPoints` lays out (a runaway range is cut to the newest this many). */
export const MAX_POINTS = 100_000;
/** Most whitespace points `mergeLive` fills between the last point and a live bar; a longer gap is left as a jump (still ascending). */
const MAX_LIVE_GAP = 10_000;

const DAY = 86_400;
/** Half a day: a daily bar's open is within an hour of its New York midnight, so open plus this is inside its own date. */
const HALF_DAY = 43_200;

const EASTERN_DATE = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric' });

/** 00:00 UTC of the New York calendar date that contains `ts` (seconds). */
function easternDateAtUtc(ts: number): number {
  const p: Record<string, number> = {};
  for (const part of EASTERN_DATE.formatToParts(new Date(ts * 1000))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!) / 1000;
}

/** The time of the slot that holds the instant `ts` (Unix seconds): the bar's open, or for 1d the New York date at 00:00 UTC. */
export function slotTime(ts: number, interval: ChartInterval): number {
  const t = Math.floor(ts);
  return interval === 1440 ? easternDateAtUtc(t) : barOpen(t, interval);
}

/** The slot of a bar, from its `time` (the bar's open as the core stamps it: a daily bar's is the end minus 24 hours). The perp chart uses it too. */
export function barSlot(time: number, interval: ChartInterval): number {
  const t = Math.floor(time);
  return interval === 1440 ? easternDateAtUtc(t + HALF_DAY) : barOpen(t, interval);
}

/** The slot after `slot`. */
export function nextSlot(slot: number, interval: ChartInterval): number {
  return interval === 1440 ? slot + DAY : barEnd(slot, interval);
}

/**
 * When the bar in `slot` ends (Unix seconds): for 1d the New York midnight that ends the slot's date, 4 or 5 hours after the next slot's
 * time; otherwise its bar's end, which on a clock-change day is an hour off for a bucket of two hours or more (`barEnd`).
 */
export function slotEnd(slot: number, interval: ChartInterval): number {
  return interval === 1440 ? nextEasternMidnight(slot + HALF_DAY) : barEnd(slot, interval);
}

/** A price in $0.0001 units, or null: a $0 (or less) or $1 (or more) is a placeholder or an empty side, not a price. */
function tradePrice(p: number | null | undefined): number | null {
  return typeof p === 'number' && Number.isFinite(p) && p > 0 && p < 10_000 ? p : null;
}

/** The bar's candle in the view's terms, or undefined when the bar has no real trade prices. The NO view is 100 minus the YES price. */
function candleOf(bar: Bar, view: 'yes' | 'no'): Candle | undefined {
  const o = tradePrice(bar.open);
  const h = tradePrice(bar.high);
  const l = tradePrice(bar.low);
  const c = tradePrice(bar.close);
  if (o === null || h === null || l === null || c === null) return undefined;
  const high = Math.max(o, h, l, c);
  const low = Math.min(o, h, l, c);
  if (view === 'yes') return { open: o / 100, high: high / 100, low: low / 100, close: c / 100 };
  return { open: (10_000 - o) / 100, high: (10_000 - low) / 100, low: (10_000 - high) / 100, close: (10_000 - c) / 100 };
}

/** The bar's closing bid and ask in the view's terms, each left out when it is none: the NO view's bid is 100 less YES's ask, its ask 100 less YES's bid. */
function quotesOf(bar: Bar, view: 'yes' | 'no'): Quotes {
  const yesBid = tradePrice(bar.bid?.close);
  const yesAsk = tradePrice(bar.ask?.close);
  const bid = view === 'yes' ? yesBid : yesAsk === null ? null : 10_000 - yesAsk;
  const ask = view === 'yes' ? yesAsk : yesBid === null ? null : 10_000 - yesBid;
  return { ...(bid === null ? {} : { bid: bid / 100 }), ...(ask === null ? {} : { ask: ask / 100 }) };
}

/** The quotes of a point, without absent sides. */
const quotesIn = (p: ChartPoint): Quotes => ({ ...(p.bid === undefined ? {} : { bid: p.bid }), ...(p.ask === undefined ? {} : { ask: p.ask }) });

/** Open interest in whole contracts from 0.01-contract units, or undefined when there is none usable. */
export const contractsOf = (units: number | null | undefined): number | undefined => (typeof units === 'number' && Number.isFinite(units) && units >= 0 ? units / 100 : undefined);

/** A bar's point, marked a bar's (`bar`) when nothing else in it shows one (its open interest aside). */
function barPoint(time: number, candle: Candle | undefined, volume: number, quotes: Quotes, openInterest: number | undefined): ChartPoint {
  const p: ChartPoint = { time, ...(candle ? { candle } : {}), volume, ...quotes, ...(openInterest === undefined ? {} : { openInterest }) };
  return !candle && volume === 0 && p.bid === undefined && p.ask === undefined ? { ...p, bar: true } : p;
}

function pointOf(bar: Bar, slot: number, view: 'yes' | 'no'): ChartPoint {
  const volume = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume / 100 : 0;
  return barPoint(slot, candleOf(bar, view), volume, quotesOf(bar, view), contractsOf(bar.openInterest));
}

/**
 * `later` joins `earlier` in one slot: the candle opens where the earlier one opened, closes where the later one closed, and spans both
 * ranges. Volume adds for two different bars and takes the larger for the same bar seen twice (a forming bar's updates). The closing bid
 * and ask are the later one's, an absent side included (the slot closed with that side empty); the open interest the later one's, else the
 * earlier's. The result is a bar's point (`bar`), even where `earlier` was a quiet slot's (a live bar landing in the REST grid's last slot).
 */
export function join(earlier: ChartPoint, later: ChartPoint, sameBar: boolean): ChartPoint {
  const volume = sameBar ? Math.max(earlier.volume, later.volume) : earlier.volume + later.volume;
  const quotes = quotesIn(later);
  const a = earlier.candle;
  const b = later.candle;
  const candle = a && b ? { open: a.open, high: Math.max(a.high, b.high), low: Math.min(a.low, b.low), close: b.close } : (a ?? b);
  return barPoint(earlier.time, candle, volume, quotes, later.openInterest ?? earlier.openInterest);
}

/**
 * The raw bars on the interval's grid for [fromTs, toTs): one point per slot from the slot holding `fromTs` to the slot holding the last
 * second before `toTs`, in strictly ascending whole seconds. A slot with a bar that had trades has a candle, a slot without is a
 * whitespace point, and bars that fall outside the range are left out.
 */
export function toChartPoints(bars: readonly Bar[], interval: ChartInterval, view: 'yes' | 'no', fromTs: number, toTs: number): ChartPoint[] {
  if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || toTs <= fromTs) return [];
  const slots: number[] = [];
  const last = slotTime(toTs - 1, interval);
  for (let s = slotTime(fromTs, interval); s <= last; s = nextSlot(s, interval)) {
    slots.push(s);
    if (slots.length > MAX_POINTS) slots.shift();
  }

  const bySlot = new Map<number, { point: ChartPoint; time: number }>();
  const valid = bars.filter((b) => Number.isFinite(b.time)).sort((a, b) => Math.floor(a.time) - Math.floor(b.time));
  for (const bar of valid) {
    const slot = barSlot(bar.time, interval);
    const time = Math.floor(bar.time);
    const point = pointOf(bar, slot, view);
    const held = bySlot.get(slot);
    bySlot.set(slot, { point: held ? join(held.point, point, held.time === time) : point, time });
  }
  return slots.map((time) => bySlot.get(time)?.point ?? { time, volume: 0 });
}

/**
 * A live bar (the forming bar, as the core pushes it whole) merged into the points. Never out of order:
 * - a bar in the last point's slot merges into it (the candle spans both, the volume is the larger);
 * - a bar in a later slot is appended, with whitespace points for the quiet slots between;
 * - a bar older than the last point is ignored (the same array comes back).
 * The points given are not changed.
 */
export function mergeLive(points: readonly ChartPoint[], bar: Bar, interval: ChartInterval, view: 'yes' | 'no'): ChartPoint[] {
  if (!Number.isFinite(bar.time)) return points as ChartPoint[];
  const slot = barSlot(bar.time, interval);
  const incoming = pointOf(bar, slot, view);
  const last = points.at(-1);
  if (!last) return [incoming];
  if (slot < last.time) return points as ChartPoint[];
  if (slot === last.time) return [...points.slice(0, -1), join(last, incoming, true)];
  const out = [...points];
  const quiet: ChartPoint[] = [];
  for (let s = nextSlot(last.time, interval); s < slot; s = nextSlot(s, interval)) {
    quiet.push({ time: s, volume: 0 });
    if (quiet.length > MAX_LIVE_GAP) {
      quiet.length = 0; // too long a gap to fill: leave the jump (the times still ascend)
      break;
    }
  }
  return [...out, ...quiet, incoming];
}

/**
 * The times of the day breaks: the first point of each New York day, below the 1d interval only (none for 1d). A point exactly at New
 * York midnight is a break, including the first one. A grid slot sits on the real midnight, so on a clock-change day the lines are 23 or
 * 25 hours apart in real time and exactly one day apart on the calendar: no extra break at the repeated or skipped hour.
 */
export function dayBreaks(points: readonly ChartPoint[], interval: ChartInterval, zone: 'America/New_York'): number[] {
  if (interval === 1440 || zone !== 'America/New_York' || points.length === 0) return [];
  const breaks: number[] = [];
  const first = points[0]!.time;
  if (easternMidnightAtOrBefore(first) === first) breaks.push(first);
  let next = nextEasternMidnight(first);
  for (let i = 1; i < points.length; i++) {
    const t = points[i]!.time;
    if (t >= next) {
      breaks.push(t);
      next = nextEasternMidnight(t);
    }
  }
  return breaks;
}
