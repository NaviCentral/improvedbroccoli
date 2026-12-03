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
