/**
 * Divergences between price and RSI or MACD (decision 55; docs/plan.md, "The detection phase, in detail", step 7), with the rules of
 * TradingView's built-in "RSI Divergence Indicator" at its defaults (its Pine v6 source, version 37, read from pine-facade.tradingview.com
 * on 2026-12-03; its RSI's own "Calculate Divergence" option, off by default, takes the same parameters, unconfirmed that it finds the
 * same: its range check sits in a lazily evaluated `and`):
 *
 * - **The oscillator's pivots:** a pivot low is a bar whose oscillator value is below those of the 5 bars before it and not above those
 *   of the 5 after (`ta.pivotlow(osc, 5, 5)`; ties as `swings.ts` takes them), known when the 5th after closes; a pivot high the same,
 *   above. Values within a billionth of each other (of 1, for values under 1) are equal: unchanged closes hold an oscillator still in
 *   exact arithmetic, and its rounding mustn't make pivots of a flat stretch (unconfirmed how Pine's rounding falls there).
 * - **A bullish divergence** (regular): a pivot low whose oscillator value is above the pivot low's just before it while its bar's low is
 *   below that bar's low: the price makes a lower low and the oscillator a higher one. **A bearish divergence:** a pivot high whose value
 *   is below the one's just before it while its bar's high is above that bar's high. The two at most 61 bars apart (TradingView's range,
 *   5 to 60 bars from the bar after the earlier was known; two pivots of a kind are never fewer than 6 apart). An equal low or high is
 *   none.
 * - **Marked** at the later pivot, from the earlier, known 5 bars after the later. TradingView's hidden divergences (off by default: a
 *   higher low in price with a lower one in the oscillator, a lower high with a higher one) are not found.
 * - **RSI** of the closes over 14 bars, TradingView's default. **MACD:** its line, the 12-bar EMA of the closes less the 26-bar one.
 *   TradingView's MACD draws no divergences, so the MACD's are improvedbroccoli's own: the same rules on its line.
 * - **Lines**, while the detector is shown: each divergence's, on the candles, from the earlier pivot's low to the later's (bullish) or
 *   high to high (bearish), in its direction's colour, as the indicator draws its own between the oscillator's pivots.
 */
import type { Bar, Series } from './bar';
import type { DetectorDef, DetectorLine, Hit, PatternSpec } from './detector';
import { macd, rsi } from './momentum';
import { byKnown } from './swings';

/** TradingView's pivot lookbacks: the bars a pivot stands beyond before it and after it (it is known this many bars after it). */
const PIVOT = 5;
/** TradingView's range: the later pivot 5 to 60 bars after the bar after the earlier was known. */
const MAX_APART = 61;
/** Values within this fraction of each other (or of 1, for values under 1) are equal. */
const SAME = 1e-9;

const above = (x: number, y: number): boolean => x - y > SAME * Math.max(1, Math.abs(x), Math.abs(y));

/** The pivot highs of `osc` (indices, ascending): none where a value in its window is missing (an oscillator's first bars). */
function pivotHighs(osc: Series): number[] {
  const out: number[] = [];
  for (let j = PIVOT; j + PIVOT < osc.length; j++) {
    const x = osc[j];
    if (x == null) continue;
    let ok = true;
    for (let k = j - PIVOT; ok && k <= j + PIVOT; k++) {
      const y = osc[k];
      ok = k === j || (y != null && (k < j ? above(x, y) : !above(y, x)));
    }
    if (ok) out.push(j);
  }
  return out;
}

/** A divergence: its earlier pivot's bar and its later's, and which way. */
interface Divergence {
  from: number;
  to: number;
  bullish: boolean;
}

/** The divergences of the bars' prices with `osc`, oldest first. */
function divergencesOf(bars: readonly Bar[], osc: Series): Divergence[] {
  const out: Divergence[] = [];
  // Each side seen as a top's: the lows and the oscillator turned over for the bullish one, so one rule finds both.
  for (const bullish of [true, false]) {
    const sign = bullish ? -1 : 1;
    const v = osc.map((x) => (x === null ? null : sign * x));
    const price = (k: number) => sign * (bullish ? bars[k]!.low : bars[k]!.high);
    const p = pivotHighs(v);
    for (let i = 1; i < p.length; i++) {
      const [a, b] = [p[i - 1]!, p[i]!];
      if (b - a <= MAX_APART && above(v[a]!, v[b]!) && price(b) > price(a)) out.push({ from: a, to: b, bullish });
    }
  }
  return out.sort((x, y) => x.to - y.to);
}

function detector(kind: string, name: string, label: string, oscillator: (closes: readonly number[]) => Series): DetectorDef {
  const bullish: PatternSpec = { name: `${name} Bullish Divergence`, label, direction: 'bullish' };
  const bearish: PatternSpec = { name: `${name} Bearish Divergence`, label, direction: 'bearish' };
  const each = (bars: readonly Bar[]) => divergencesOf(bars, oscillator(bars.map((b) => b.close)));
  return {
    kind,
    name: `${name} divergence`,
    family: 'Divergences',
    patterns: [bullish, bearish],
    detect(bars) {
      const out: Hit[] = each(bars).map((d) => ({ pattern: d.bullish ? bullish : bearish, time: bars[d.to]!.time, from: bars[d.from]!.time, knownAt: bars[d.to + PIVOT]!.time }));
      return out.sort(byKnown);
    },
    /** Each divergence's line, by its later pivot's time. */
    lines(bars) {
      return each(bars).map((d): DetectorLine => {
        const at = (k: number) => ({ time: bars[k]!.time, price: d.bullish ? bars[k]!.low : bars[k]!.high });
        const p = d.bullish ? bullish : bearish;
        return { name: p.name, direction: p.direction, from: at(d.from), to: at(d.to) };
      });
    },
  };
}

export const RSI_DIVERGENCE = detector('rsiDivergence', 'RSI', 'RD', (closes) => rsi(closes, 14));
export const MACD_DIVERGENCE = detector('macdDivergence', 'MACD', 'MD', (closes) => macd(closes, 12, 26, 9).macd);

export const DIVERGENCE_DETECTORS: readonly DetectorDef[] = [RSI_DIVERGENCE, MACD_DIVERGENCE];
