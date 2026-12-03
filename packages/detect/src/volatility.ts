/**
 * Volatility over a run of bars (decision 55: TradingView's definitions): the standard deviation, Bollinger bands, the true range and
 * the average true range. Each value at index i uses only the bars up to i.
 */
import { rma, sma } from './average';
import type { Bar, Series } from './bar';

/**
 * The standard deviation of the last `length` values about their mean, divided by `length` (the population's, as TradingView's
 * `ta.stdev` and StockCharts' Bollinger bands take it), null for the first `length - 1`. Worked per window from its mean, so a flat run
 * is exactly 0, never a rounding below it.
 */
export function stdev(values: readonly number[], length: number): Series {
  const means = sma(values, length);
  return means.map((mean, i) => {
    if (mean === null) return null;
    let sq = 0;
    for (let j = i - length + 1; j <= i; j++) sq += (values[j]! - mean) ** 2;
    return Math.sqrt(sq / length);
  });
}

/** Bollinger bands (TradingView's `ta.bb`): the simple average of the last `length` closes, and `mult` standard deviations above and below it. */
export function bollinger(closes: readonly number[], length: number, mult: number): { basis: Series; upper: Series; lower: Series } {
  const basis = sma(closes, length);
  const dev = stdev(closes, length);
  const band = (sign: 1 | -1): Series => basis.map((b, i) => (b === null || dev[i] === null ? null : b + sign * mult * dev[i]!));
  return { basis, upper: band(1), lower: band(-1) };
}

/**
 * The true range (TradingView's `ta.tr(true)`): the largest of the bar's range and its high's and low's distance from the close before;
 * the first bar, with no close before it, its range.
 */
export function trueRange(bars: readonly Bar[]): number[] {
  return bars.map((b, i) => {
    const range = b.high - b.low;
    if (i === 0) return range;
    const prev = bars[i - 1]!.close;
    return Math.max(range, Math.abs(b.high - prev), Math.abs(b.low - prev));
  });
}

/** The average true range (TradingView's ATR, by default): Wilder's average of the true range over `length` bars. */
export const atr = (bars: readonly Bar[], length: number): Series => rma(trueRange(bars), length);
