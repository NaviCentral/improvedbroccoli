/**
 * Momentum over a run of closes (decision 55: TradingView's definitions): RSI and MACD. Each value at index i uses only the closes up to i.
 */
import { ema, rma } from './average';
import type { Series } from './bar';

/**
 * The relative strength index (TradingView's `ta.rsi`, Wilder's): the change from each close to the next, its gains and its losses each
 * averaged by Wilder's average over `length` changes, and 100 - 100 / (1 + gains / losses); 100 when there were no losses, 0 when there
 * were no gains (TradingView's and StockCharts' rule). The first close has no change, so the first value is at index `length`.
 */
export function rsi(closes: readonly number[], length: number): Series {
  const change: Series = closes.map((c, i) => (i === 0 ? null : c - closes[i - 1]!));
  const up = rma(change.map((d) => (d === null ? null : Math.max(d, 0))), length);
  const down = rma(change.map((d) => (d === null ? null : Math.max(-d, 0))), length);
  return up.map((u, i) => {
    const d = down[i];
    if (u === null || d === null || d === undefined) return null;
    if (d === 0) return 100;
    if (u === 0) return 0;
    return 100 - 100 / (1 + u / d);
  });
}

/**
 * MACD (TradingView's, by default): the fast EMA of the closes less the slow one (`macd`), its EMA over `signalLength` (`signal`), and
 * their difference (`histogram`).
 */
export function macd(closes: readonly number[], fast: number, slow: number, signalLength: number): { macd: Series; signal: Series; histogram: Series } {
  const f = ema(closes, fast);
  const s = ema(closes, slow);
  const line: Series = f.map((v, i) => (v === null || s[i] === null ? null : v - s[i]!));
  const signal = ema(line, signalLength);
  const histogram: Series = line.map((v, i) => (v === null || signal[i] === null ? null : v - signal[i]!));
  return { macd: line, signal, histogram };
}
