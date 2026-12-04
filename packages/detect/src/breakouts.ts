/**
 * Volatility squeezes and range breakouts (decision 55; docs/plan.md, "The detection phase, in detail", step 8), two detectors:
 *
 * - **Bollinger squeeze:** Bollinger's Squeeze as StockCharts ChartSchool's "Bollinger Band Squeeze" gives it (read 2026-12-03),
 *   BandWidth "near the low end of its six-month range", then "a subsequent band break signals the start of a new move", made exact by
 *   TradingView's built-in "Bollinger BandWidth" (its Pine v6 source, version 34, read 2026-12-03): BandWidth is the upper band less the
 *   lower, per 100 of the middle one, of the closes' bands at 20 bars and 2 deviations (`volatility.ts`), and its "Lowest Contraction"
 *   its lowest of the last 125 bars (Bollinger's six months of days).
 *   - **A Squeeze** (neutral) begins at a bar whose BandWidth is at its lowest of the last 125 bars when the bar before's wasn't, unless
 *     a squeeze is waiting for its break: 125 values to compare, so not before a chart's 144th bar (unconfirmed how TradingView's line
 *     starts). Values within a billionth of each other (of 1, for values under 1) are equal: a stretch repeated repeats its BandWidth
 *     but for its rounding (a price standing still, BandWidth 0, is a few trillionths the second time).
 *   - **Its break** is the first close after it above the upper band (a Squeeze Breakout, bullish) or under the lower one (a Squeeze
 *     Breakdown, bearish), from the squeeze. A squeeze breaks once: of Bollinger's "head fake", a break one way, then the other, the
 *     first is the break.
 * - **Range breakout:** TradingView's built-in strategy "Rob Booker – ADX breakout" at its defaults (its Pine source, version 24, read
 *   2026-12-03): a market is in a range while its ADX (14 and 14, `directional.ts`) is under 18; its box is the highest high and the
 *   lowest low of the 20 bars before. **A Range Breakout** (bullish) is a close over the box's top, the close before not over the box
 *   then, while ADX is under 18; **a Range Breakdown** (bearish) the same under its bottom. The strategy writes `cross` (either way) and
 *   enters only while it holds nothing; a detector takes the crossings out of the box. Its ADX, in an older Pine, counts a 0 for the
 *   first bar's moves where TradingView's DMI (v6) has none: the two differ over a chart's first bars only, as the averages forget it.
 * - Each is known at its own bar. **Lines**, while the range detector is shown: each break's box, its top (in the bearish colour) and
 *   its bottom (in the bullish one) from the box's first bar to the break.
 */
import type { Bar, Series } from './bar';
import type { DetectorDef, DetectorLine, Hit, PatternSpec } from './detector';
import { dmi } from './directional';
import { byKnown } from './swings';
import { bollinger } from './volatility';

/** Bollinger's and TradingView's bands: 20 bars, 2 deviations. */
const BB_LENGTH = 20;
const BB_MULT = 2;
/** TradingView's "Lowest Contraction Length": the bars BandWidth is at its lowest of. */
const CONTRACTION = 125;
/** The strategy's ADX lengths and level, and its box. */
const ADX_LENGTH = 14;
const ADX_LEVEL = 18;
const BOX = 20;
/** Values within this fraction of each other (or of 1, for values under 1) are equal. */
const SAME = 1e-9;

const above = (x: number, y: number): boolean => x - y > SAME * Math.max(1, Math.abs(x), Math.abs(y));

/** A squeeze: its bar, and its break if it broke. */
interface Squeeze {
  at: number;
  broke?: { at: number; up: boolean };
}

/** The squeezes over `bars`, oldest first. */
function squeezesOf(bars: readonly Bar[]): Squeeze[] {
  const closes = bars.map((b) => b.close);
  const { basis, upper, lower } = bollinger(closes, BB_LENGTH, BB_MULT);
  const width: Series = basis.map((b, i) => (b === null ? null : ((upper[i]! - lower[i]!) / b) * 100));
  const atLowest = (t: number): boolean => {
    const x = width[t];
    if (x == null || t < CONTRACTION - 1) return false;
    for (let k = t - CONTRACTION + 1; k < t; k++) {
      const y = width[k];
      if (y == null || above(x, y)) return false;
    }
    return true;
  };
  const out: Squeeze[] = [];
  let waiting: Squeeze | undefined;
  let lowBefore = false;
  for (let t = 0; t < bars.length; t++) {
    const low = atLowest(t);
    const c = closes[t]!;
    if (waiting && (c > upper[t]! || c < lower[t]!)) {
      waiting.broke = { at: t, up: c > upper[t]! };
      waiting = undefined;
    } else if (!waiting && low && !lowBefore) {
      waiting = { at: t };
      out.push(waiting);
    }
    lowBefore = low;
  }
  return out;
}

const SQUEEZE: PatternSpec = { name: 'Squeeze', label: 'SQ', direction: 'neutral' };
const SQUEEZE_BREAKOUT: PatternSpec = { name: 'Squeeze Breakout', label: 'SBO', direction: 'bullish' };
const SQUEEZE_BREAKDOWN: PatternSpec = { name: 'Squeeze Breakdown', label: 'SBD', direction: 'bearish' };
const RANGE_BREAKOUT: PatternSpec = { name: 'Range Breakout', label: 'RBO', direction: 'bullish' };
const RANGE_BREAKDOWN: PatternSpec = { name: 'Range Breakdown', label: 'RBD', direction: 'bearish' };

const FAMILY = 'Squeezes and breakouts';

export const SQUEEZES: DetectorDef = {
  kind: 'squeeze',
  name: 'Bollinger squeeze',
  family: FAMILY,
  patterns: [SQUEEZE, SQUEEZE_BREAKOUT, SQUEEZE_BREAKDOWN],
  detect(bars) {
    const out: Hit[] = [];
    for (const s of squeezesOf(bars)) {
      const at = bars[s.at]!.time;
      out.push({ pattern: SQUEEZE, time: at, from: at, knownAt: at });
      if (s.broke) {
        const t = bars[s.broke.at]!.time;
        out.push({ pattern: s.broke.up ? SQUEEZE_BREAKOUT : SQUEEZE_BREAKDOWN, time: t, from: at, knownAt: t });
      }
    }
    return out.sort(byKnown);
  },
};

/** A range's break: its bar, its box (the 20 bars before), and which way. */
interface RangeBreak {
  at: number;
  top: number;
  bottom: number;
  up: boolean;
}

/** The range breaks over `bars`, oldest first. */
function rangeBreaksOf(bars: readonly Bar[]): RangeBreak[] {
  const { adx } = dmi(bars, ADX_LENGTH, ADX_LENGTH);
  const box = (t: number) => {
    let [top, bottom] = [-Infinity, Infinity];
    for (let k = t - BOX; k < t; k++) [top, bottom] = [Math.max(top, bars[k]!.high), Math.min(bottom, bars[k]!.low)];
    return { top, bottom };
  };
  const out: RangeBreak[] = [];
  for (let t = BOX + 1; t < bars.length; t++) {
    const a = adx[t];
    if (a == null || !(a < ADX_LEVEL)) continue;
    const [now, before] = [box(t), box(t - 1)];
    const [c, p] = [bars[t]!.close, bars[t - 1]!.close];
    if (c > now.top && p <= before.top) out.push({ at: t, ...now, up: true });
    else if (c < now.bottom && p >= before.bottom) out.push({ at: t, ...now, up: false });
  }
  return out;
}

export const RANGE_BREAKOUTS: DetectorDef = {
  kind: 'rangeBreakout',
  name: 'Range breakout',
  family: FAMILY,
  patterns: [RANGE_BREAKOUT, RANGE_BREAKDOWN],
  detect(bars) {
    return rangeBreaksOf(bars)
      .map((r): Hit => ({ pattern: r.up ? RANGE_BREAKOUT : RANGE_BREAKDOWN, time: bars[r.at]!.time, from: bars[r.at - BOX]!.time, knownAt: bars[r.at]!.time }))
      .sort(byKnown);
  },
  /** Each break's box, its top before its bottom, by the break's time. */
  lines(bars) {
    return rangeBreaksOf(bars).flatMap((r): DetectorLine[] => {
      const [from, to] = [bars[r.at - BOX]!.time, bars[r.at]!.time];
      return [
        { name: 'Range Top', direction: 'bearish', from: { time: from, price: r.top }, to: { time: to, price: r.top } },
        { name: 'Range Bottom', direction: 'bullish', from: { time: from, price: r.bottom }, to: { time: to, price: r.bottom } },
      ];
    });
  },
};

export const BREAKOUT_DETECTORS: readonly DetectorDef[] = [SQUEEZES, RANGE_BREAKOUTS];
