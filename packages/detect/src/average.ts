/**
 * Moving averages over a run of values (decision 55: TradingView's definitions). Each value at index i uses only the values up to i, so a
 * run over the first bars of a history gives the same values there as a run over all of it.
 */
import type { Bar, Series } from './bar';
import type { IndicatorContext } from './catalog';

/**
 * The simple moving average (TradingView's `ta.sma`): the mean of the last `length` values, null for the first `length - 1`. Kept as a
 * running sum (its rounding along 5,000 bars of a five-figure price is under a billionth of a unit).
 */
export function sma(values: readonly number[], length: number): Series {
  const out: Series = new Array<number | null>(values.length).fill(null);
  if (!Number.isInteger(length) || length < 1) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= length) sum -= values[i - length]!;
    if (i >= length - 1) out[i] = sum / length;
  }
  return out;
}

/**
 * An average that weighs each new value by `alpha` and the average so far by the rest, started from the simple average of the first
 * `length` values (StockCharts' and Wilder's start, and TradingView's `ta.rma`'s). The values may start with nulls (an output that has
 * none for its first bars, as MACD's line): the start counts from the first value. A null after that has no value and leaves the
 * average as it was (none of the catalog's outputs has one).
 */
function smoothed(values: Series | readonly number[], length: number, alpha: number): Series {
  const out: Series = new Array<number | null>(values.length).fill(null);
  if (!Number.isInteger(length) || length < 1) return out;
  let seen = 0;
  let sum = 0;
  let avg: number | null = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined) continue;
    if (avg === null) {
      sum += v;
      seen += 1;
      if (seen === length) avg = sum / length;
    } else {
      avg = alpha * v + (1 - alpha) * avg;
    }
    if (avg !== null) out[i] = avg;
  }
  return out;
}

/**
 * The exponential moving average, weighing a new value 2 / (length + 1), started from the simple average of the first `length` values
 * (the owner's choice, 2026-12-03: StockCharts' start; that TradingView's built-in `ta.ema` starts the same is unverified, and only
 * the first few lengths of a history would differ).
 */
export const ema = (values: Series | readonly number[], length: number): Series => smoothed(values, length, 2 / (length + 1));

/** Wilder's moving average (TradingView's `ta.rma`), weighing a new value 1 / length, started from the simple average of the first `length`: RSI's and ATR's. */
export const rma = (values: Series | readonly number[], length: number): Series => smoothed(values, length, 1 / length);

/**
 * The volume-weighted average price (TradingView's VWAP, its anchor the session: decision 58, 182a), over each bar's typical price
 * (hlc3, TradingView's default source), started afresh at each bar whose day (`dayOf`, any number naming it) differs from the bar
 * before's; null until the day has had volume. Its bands at `mult` standard deviations each side, the deviation the typical prices'
 * from the VWAP, weighted by volume, as Pine's `ta.vwap` gives its bands (TradingView's help page says only "the Standard Deviations of
 * all VWAP values since the last anchor": how its bands are measured is unverified); none at a multiplier of 0. A day the bars cover
 * only from part of the way through (it started before `ctx.from`) is left blank: its VWAP would leave out its first hours.
 */
export function vwap(bars: readonly Bar[], ctx: IndicatorContext, mult: number): { vwap: Series; upper: Series; lower: Series } {
  const { dayOf } = ctx;
  const n = bars.length;
  const out = { vwap: new Array<number | null>(n).fill(null), upper: new Array<number | null>(n).fill(null), lower: new Array<number | null>(n).fill(null) };
  const cut = dayOf(ctx.from - 1) === dayOf(ctx.from) ? dayOf(ctx.from) : null;
  let day: number | null = null;
  let volume = 0;
  let pv = 0;
  let pv2 = 0;
  for (let i = 0; i < n; i++) {
    const b = bars[i]!;
    const d = dayOf(b.time);
    if (d !== day) {
      day = d;
      volume = pv = pv2 = 0;
    }
    const v = Number.isFinite(b.volume) && b.volume > 0 ? b.volume : 0;
    const typical = (b.high + b.low + b.close) / 3;
    volume += v;
    pv += typical * v;
    pv2 += typical * typical * v;
    if (volume === 0 || d === cut) continue;
    const mean = pv / volume;
    out.vwap[i] = mean;
    if (mult === 0) continue;
    const deviation = Math.sqrt(Math.max(0, pv2 / volume - mean * mean));
    out.upper[i] = mean + mult * deviation;
    out.lower[i] = mean - mult * deviation;
  }
  return out;
}
