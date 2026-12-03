/**
 * Moving averages over a run of values (decision 55: TradingView's definitions). Each value at index i uses only the values up to i, so a
 * run over the first bars of a history gives the same values there as a run over all of it.
 */
import type { Series } from './bar';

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
