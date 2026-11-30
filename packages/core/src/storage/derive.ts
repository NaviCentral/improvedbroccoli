/**
 * Derived timeframes: 5, 15 and 30 minutes from 1-minute bars, and 2, 4, 6 and 12 hours from 1-hour bars.
 *
 * Pure: bars in, bars out. Never stored; built when read. Buckets come from `barOpen` / `barEnd` (live/period.ts), so a bar
 * built here and a bar built from live trades have the same open time.
 *
 * How a bucket is made from the source bars inside it (oldest first):
 *  - price open is the first bar's open that has one, close the last bar's close that has one, high and low the extremes;
 *    `previous` is the first source bar's `previous` (the last trade before the bucket began);
 *  - `mean` is the volume-weighted mean of the bars that traded, rounded to a whole unit;
 *  - the same for the best bid and the best ask (they have no volume, so no mean);
 *  - volume adds up, and open interest is the last bar's.
 * A source bar that is missing (a quiet period returns no bar) simply adds nothing. A bucket with no source bar at all is absent.
 */
import type { Candle } from '../kalshi/types';
import { barEnd, barOpen } from '../live/period';

type Ohlc = { open: number | null; high: number | null; low: number | null; close: number | null };

function mergeOhlc(bars: readonly Ohlc[]): Ohlc {
  let open: number | null = null;
  let close: number | null = null;
  let high: number | null = null;
  let low: number | null = null;
  for (const b of bars) {
    if (open === null && b.open !== null) open = b.open;
    if (b.close !== null) close = b.close;
    if (b.high !== null && (high === null || b.high > high)) high = b.high;
    if (b.low !== null && (low === null || b.low < low)) low = b.low;
  }
  return { open, high, low, close };
}

/** Round half up, in integers: the sum of price times volume stays far below 2^53. */
function weightedMean(bars: readonly Candle[]): number | null {
  let weight = 0;
  let sum = 0;
  for (const b of bars) {
    if (b.price.mean === null || b.volume <= 0) continue;
    weight += b.volume;
    sum += b.price.mean * b.volume;
  }
  return weight > 0 ? Math.floor((2 * sum + weight) / (2 * weight)) : null;
}

/** One derived bar from the source bars of one bucket (sorted by open time, all inside the bucket). */
export function combine(source: readonly Candle[], periodMinutes: Candle['periodMinutes'], openTs: number, endTs: number): Candle {
  const price = mergeOhlc(source.map((c) => c.price));
  return {
    openTs,
    endTs,
    periodMinutes,
    price: { ...price, mean: weightedMean(source), previous: source[0]!.price.previous },
    yesBid: mergeOhlc(source.map((c) => c.yesBid)),
    yesAsk: mergeOhlc(source.map((c) => c.yesAsk)),
    volume: source.reduce((n, c) => n + c.volume, 0),
    openInterest: source[source.length - 1]!.openInterest,
  };
}

/** Builds the bars of `periodMinutes` from `source` bars (any order). Buckets with no source bar do not appear. */
export function derive(source: readonly Candle[], periodMinutes: Parameters<typeof barOpen>[1]): Candle[] {
  const sorted = [...source].sort((a, b) => a.openTs - b.openTs);
  const out: Candle[] = [];
  let bucket: Candle[] = [];
  let open = -1;
  const flush = (): void => {
    if (bucket.length > 0) out.push(combine(bucket, periodMinutes, open, barEnd(open, periodMinutes)));
    bucket = [];
  };
  for (const c of sorted) {
    const o = barOpen(c.openTs, periodMinutes);
    if (o !== open) {
      flush();
      open = o;
    }
    bucket.push(c);
  }
  flush();
  return out;
}
