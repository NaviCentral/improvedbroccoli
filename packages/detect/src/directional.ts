/**
 * Directional movement (decision 55: TradingView's definitions): Wilder's directional indicators and the average directional index, as
 * TradingView's built-in "Directional movement index" (DMI) and "Average directional index" (ADX) compute them (their Pine v6 sources,
 * versions 34 and 32, read 2026-12-03). Each value at index i uses only the bars up to i.
 */
import { rma } from './average';
import type { Bar, Series } from './bar';
import { trueRange } from './volatility';

/**
 * +DI, -DI and ADX: each bar's move up (its high less the high before) is its +DM when it is larger than its move down (the low before
 * less its low) and above 0, else 0, and the move down its -DM the same way; the first bar has neither. Their Wilder's averages over
 * `diLength` bars, per 100 of the true range's (`ta.tr`, none on the first bar), are +DI and -DI; while the true range's average is 0,
 * each keeps its last value (Pine's `fixnan`). ADX is 100 times Wilder's average over `adxLength` bars of |+DI - -DI| / (+DI + -DI)
 * (over 1 when both are 0). With 14 and 14, +DI and -DI start at index 14 and ADX at 27.
 */
export function dmi(bars: readonly Bar[], diLength: number, adxLength: number): { plus: Series; minus: Series; adx: Series } {
  const up: Series = bars.map((b, i) => (i === 0 ? null : b.high - bars[i - 1]!.high));
  const down: Series = bars.map((b, i) => (i === 0 ? null : bars[i - 1]!.low - b.low));
  const plusDM = up.map((u, i) => (u === null ? null : u > down[i]! && u > 0 ? u : 0));
  const minusDM = down.map((d, i) => (d === null ? null : d > up[i]! && d > 0 ? d : 0));
  const range = rma(trueRange(bars).map((t, i) => (i === 0 ? null : t)), diLength);
  const [p, m] = [rma(plusDM, diLength), rma(minusDM, diLength)];
  const plus: Series = [];
  const minus: Series = [];
  let last: [number, number] | null = null;
  for (let i = 0; i < bars.length; i++) {
    const r = range[i];
    if (r != null && r !== 0) last = [(100 * p[i]!) / r, (100 * m[i]!) / r];
    plus.push(r == null ? null : (last?.[0] ?? null));
    minus.push(r == null ? null : (last?.[1] ?? null));
  }
  const dx: Series = plus.map((pl, i) => {
    const mi = minus[i];
    if (pl === null || mi == null) return null;
    const sum = pl + mi;
    return Math.abs(pl - mi) / (sum === 0 ? 1 : sum);
  });
  return { plus, minus, adx: rma(dx, adxLength).map((x) => (x === null ? null : 100 * x)) };
}
