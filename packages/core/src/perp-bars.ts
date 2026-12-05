/**
 * A perp's bars at the chart's six intervals, from Kalshi's margin candles (the chart phase's perp reads). Pure: candles in, bars out.
 *
 * 1, 60 and 1440 minutes are Kalshi's own candles as they are. 5 and 15 minutes are built from 1-minute candles, 4 hours from hourly ones, in
 * the buckets the event bars use (`barOpen` / `barEnd`: 5 and 15 minutes on the clock's grid, 4 hours from Eastern midnight), so the page's
 * grid rules hold for both. A bucket is made as `storage/derive.ts` makes an event bar, field by field: the first open among its parts that
 * have one, the last close, the extremes over those that have them, for the trades and for each quote side; the volume adds up. A bar's side
 * is then whole or null: null unless all four of its fields came out there, so `price` is null when nothing traded in any part. A bucket with
 * no candle at all is absent, as a quiet period's candle is.
 */
import { barEnd, barOpen, type ChartInterval, type PerpBar, type PerpBarOhlc } from '@improvedbroccoli/protocol';
import type { PerpCandle, PerpOhlc, PerpPeriod } from './kalshi/margin-parse';

/** The candles a timeframe is built from: 1-minute ones below an hour, hourly ones for 4 hours; Kalshi's own for 1, 60 and 1440. */
export function perpSourcePeriod(periodMinutes: ChartInterval): PerpPeriod {
  if (periodMinutes === 1 || periodMinutes === 60 || periodMinutes === 1440) return periodMinutes;
  return periodMinutes < 60 ? 1 : 60;
}

function whole(o: PerpOhlc): PerpBarOhlc | null {
  const { open, high, low, close } = o;
  return open === null || high === null || low === null || close === null ? null : { open, high, low, close };
}

/** As `storage/derive.ts`'s `mergeOhlc`: each field over the parts (oldest first) that have it. */
function merge(parts: readonly PerpOhlc[]): PerpOhlc {
  const out: PerpOhlc = { open: null, high: null, low: null, close: null };
  for (const p of parts) {
    if (out.open === null && p.open !== null) out.open = p.open;
    if (p.close !== null) out.close = p.close;
    if (p.high !== null && (out.high === null || p.high > out.high)) out.high = p.high;
    if (p.low !== null && (out.low === null || p.low < out.low)) out.low = p.low;
  }
  return out;
}

/** One bar from its candles (sorted, all inside it); a single candle is Kalshi's own bar. Its open interest is the last part's that has one, at the bar's end. */
function barOf(parts: readonly PerpCandle[], startMs: number, endMs: number): PerpBar {
  const side = (pick: (c: PerpCandle) => PerpOhlc) => whole(merge(parts.map(pick)));
  const openInterest = parts.findLast((c) => c.openInterest !== null)?.openInterest ?? null;
  return {
    startMs,
    endMs,
    price: side((c) => c.price),
    bid: side((c) => c.bid),
    ask: side((c) => c.ask),
    volume: parts.reduce((n, c) => n + c.volume, 0),
    ...(openInterest === null ? {} : { openInterest }),
  };
}

/** One candle as a bar. */
export function perpBarOf(c: PerpCandle): PerpBar {
  return barOf([c], c.startMs, c.endMs);
}

/** The bars of `periodMinutes` from its source candles (any order), ascending by `startMs`. */
export function buildPerpBars(candles: readonly PerpCandle[], periodMinutes: ChartInterval): PerpBar[] {
  const sorted = [...candles].sort((a, b) => a.startMs - b.startMs);
  if (perpSourcePeriod(periodMinutes) === periodMinutes) return sorted.map(perpBarOf);
  const out: PerpBar[] = [];
  for (let i = 0; i < sorted.length; ) {
    const open = barOpen(Math.floor(sorted[i]!.startMs / 1000), periodMinutes);
    const end = barEnd(open, periodMinutes);
    const parts: PerpCandle[] = [];
    for (; i < sorted.length && sorted[i]!.startMs < end * 1000; i++) parts.push(sorted[i]!);
    out.push(barOf(parts, open * 1000, end * 1000));
  }
  return out;
}

/**
 * The candle read for the bars of `periodMinutes` that opened in [fromTs, toTs) (Unix seconds): its period and the range of candle ends the
 * margin client takes. A built timeframe reads its first and last buckets whole (the first may open before `fromTs`: `perpBarsIn` drops it).
 */
export function perpCandleRange(fromTs: number, toTs: number, periodMinutes: ChartInterval): { periodMinutes: PerpPeriod; startTs: number; endTs: number } {
  const source = perpSourcePeriod(periodMinutes);
  const native = source === periodMinutes;
  const lo = native ? fromTs : barOpen(fromTs, periodMinutes);
  const hi = native ? toTs : barEnd(barOpen(toTs - 1, periodMinutes), periodMinutes);
  // A candle is stamped by its end: one that starts in [lo, hi) ends in [lo + period, hi - 1 + period].
  return { periodMinutes: source, startTs: lo + source * 60, endTs: hi - 1 + source * 60 };
}

/** The bars that opened in [fromTs, toTs), from the candles `perpCandleRange` read. */
export function perpBarsIn(candles: readonly PerpCandle[], fromTs: number, toTs: number, periodMinutes: ChartInterval): PerpBar[] {
  return buildPerpBars(candles, periodMinutes).filter((b) => b.startMs >= fromTs * 1000 && b.startMs < toTs * 1000);
}
