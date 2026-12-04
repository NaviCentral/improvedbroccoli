/**
 * Swing structure (decision 55; docs/plan.md, "The detection phase, in detail", step 4): swing highs and lows, each named against the one
 * before it, double tops and bottoms, and head and shoulders. improvedbroccoli's own code, to these rules:
 *
 * - **A swing high** is the pivot high of TradingView's built-in "Pivot points high low" (`ta.pivothigh(10, 10)`, its defaults; its Pine
 *   v6 source, version 13, read from pine-facade.tradingview.com on 2026-12-03): a bar whose high is above the highs of the 10 bars before
 *   it and of the 10 after it, known when the 10th after it closes. A swing low the same with the lows, below. Of equal highs in a row the
 *   first is the swing: a high above every high before it in the window and at least every one after it. Unconfirmed against Pine, whose
 *   reference doesn't say how `ta.pivothigh` breaks a tie.
 * - **Higher, lower or equal:** each swing high against the swing high before it (HH, LH, EH), each swing low against the swing low before
 *   it (HL, LL, EL); the first of each in the bars is a plain swing high or low (SH, SL). A swing high is marked as a turn down (bearish,
 *   above the bar) and a swing low as a turn up (bullish, below it), as TradingView's pivots are labelled.
 * - **Double tops and bottoms, head and shoulders:** Bulkowski's identification guidelines (thepatternsite.com, "Adam & Adam Double Top",
 *   "Head-and-Shoulders Top" and "Head-and-Shoulders Bottom", read 2026-12-03) on the swing points. His percentages are for daily stock
 *   charts, so they are read as multiples of the 14-bar ATR (Wilder's, `atr`) at the pattern's last peak, which a minute's bars and a
 *   day's both have. A daily stock's ATR is about 2.5% to 3% of its price, so his tops "near the same price" ("usually less than 3%")
 *   are within 1 ATR, and his valley "at least 10%" is at least 3 ATRs (the lower of three to four). TradingView's own chart patterns
 *   aren't open source, so they are no reference here.
 *
 * - **A double top:** two swing highs in a row within 1 ATR of each other (no bar between two swing highs in a row stands above both: it
 *   would be a swing high itself); the lowest low between them, the valley, at least 3 ATRs under the lower top; a rise into the pattern
 *   (the swing low before the first top under the valley). Confirmed by the first close under the valley after the second top, before any
 *   high above the higher top, within as many bars after the second top as lie between the tops.
 * - **A head and shoulders:** three swing highs in a row, the middle one (the head) more than 1 ATR above the others (the shoulders), the
 *   shoulders within 1 ATR of each other, and neither more than twice as far from the head as the other (Bulkowski's "not lopsided"); the
 *   armpits, the lowest lows between a shoulder and the head, the head at least 3 ATRs over the higher; the swing low before the left
 *   shoulder under both armpits. Confirmed by the first close after the right shoulder under the neckline through the armpits where it
 *   slopes up, or under the right armpit where it slopes down (Bulkowski's rule), before any high above the head, within as many bars
 *   after the right shoulder as the pattern spans.
 * - **The bottoms** are the same upside down. Each pattern is marked at its last peak (the second top, the right shoulder), from its first,
 *   and known at its confirming close, or at the bar that proves its last peak a swing if that comes later.
 */
import type { Bar } from './bar';
import type { DetectorDef, Hit, PatternSpec } from './detector';
import { atr } from './volatility';

/** TradingView's pivot lengths: the bars a swing must stand above before it and after it (a swing is known `SWING_RIGHT` bars after it). */
const SWING_LEFT = 10;
export const SWING_RIGHT = 10;
const ATR_LENGTH = 14;
/** Two tops (or shoulders) are alike within this many ATRs; a head stands above its shoulders by more. */
const ALIKE_ATR = 1;
/** A double top's valley, and a head over its higher armpit, at least this many ATRs. */
const DEPTH_ATR = 3;

/**
 * The bars seen from one side: a top's way up (`high`) or a bottom's turned over (`-low`), so one rule finds both. `top` is what peaks,
 * `bottom` what a valley is made of, `close` the closes the same way up.
 */
export interface View {
  top: number[];
  bottom: number[];
  close: number[];
}

export const upright = (bars: readonly Bar[]): View => ({ top: bars.map((b) => b.high), bottom: bars.map((b) => b.low), close: bars.map((b) => b.close) });
export const upsideDown = (bars: readonly Bar[]): View => ({ top: bars.map((b) => -b.low), bottom: bars.map((b) => -b.high), close: bars.map((b) => -b.close) });

/** The peaks of `v` (indices, ascending): above each of the `SWING_LEFT` values before and at least each of the `SWING_RIGHT` after. */
export function peaks(v: readonly number[]): number[] {
  const out: number[] = [];
  for (let j = SWING_LEFT; j + SWING_RIGHT < v.length; j++) {
    let ok = true;
    for (let k = j - SWING_LEFT; ok && k < j; k++) ok = v[j]! > v[k]!;
    for (let k = j + 1; ok && k <= j + SWING_RIGHT; k++) ok = v[j]! >= v[k]!;
    if (ok) out.push(j);
  }
  return out;
}

/** The valleys of `v`, as `peaks` finds them in `v` turned over. */
const valleys = (v: readonly number[]): number[] => peaks(v.map((x) => -x));

/** The index of the lowest value of `v` strictly between `from` and `to` (the first of equals). */
function lowestBetween(v: readonly number[], from: number, to: number): number {
  let at = from + 1;
  for (let k = from + 2; k < to; k++) if (v[k]! < v[at]!) at = k;
  return at;
}

/** The last valley of `troughs` before `index`, or undefined. */
function valleyBefore(troughs: readonly number[], index: number): number | undefined {
  let found: number | undefined;
  for (const t of troughs) if (t < index) found = t;
  return found;
}

/**
 * The confirming bar after `last` (the pattern's last peak): the first, within `span` bars, whose close is under `line(k)`, unless a top
 * above `ceiling` comes first (or on it). Undefined when none.
 */
function confirmation(v: View, last: number, span: number, ceiling: number, line: (k: number) => number): number | undefined {
  for (let k = last + 1; k <= last + span && k < v.top.length; k++) {
    if (v.top[k]! > ceiling) return undefined;
    if (v.close[k]! < line(k)) return k;
  }
  return undefined;
}

export const byKnown = (a: Hit, b: Hit): number => a.knownAt - b.knownAt || a.time - b.time;

const HIGHER_HIGH: PatternSpec = { name: 'Higher High', label: 'HH', direction: 'bearish' };
const LOWER_HIGH: PatternSpec = { name: 'Lower High', label: 'LH', direction: 'bearish' };
const EQUAL_HIGH: PatternSpec = { name: 'Equal High', label: 'EH', direction: 'bearish' };
const SWING_HIGH: PatternSpec = { name: 'Swing High', label: 'SH', direction: 'bearish' };
const HIGHER_LOW: PatternSpec = { name: 'Higher Low', label: 'HL', direction: 'bullish' };
const LOWER_LOW: PatternSpec = { name: 'Lower Low', label: 'LL', direction: 'bullish' };
const EQUAL_LOW: PatternSpec = { name: 'Equal Low', label: 'EL', direction: 'bullish' };
const SWING_LOW: PatternSpec = { name: 'Swing Low', label: 'SL', direction: 'bullish' };
const DOUBLE_TOP: PatternSpec = { name: 'Double Top', label: 'DT', direction: 'bearish' };
const DOUBLE_BOTTOM: PatternSpec = { name: 'Double Bottom', label: 'DB', direction: 'bullish' };
const HEAD_AND_SHOULDERS: PatternSpec = { name: 'Head and Shoulders', label: 'HS', direction: 'bearish' };
const INVERSE_HEAD_AND_SHOULDERS: PatternSpec = { name: 'Inverse Head and Shoulders', label: 'IHS', direction: 'bullish' };

const FAMILY = 'Swing structure';

export const SWINGS: DetectorDef = {
  kind: 'swings',
  name: 'Swing highs and lows',
  family: FAMILY,
  patterns: [HIGHER_HIGH, LOWER_HIGH, EQUAL_HIGH, SWING_HIGH, HIGHER_LOW, LOWER_LOW, EQUAL_LOW, SWING_LOW],
  detect(bars) {
    const out: Hit[] = [];
    const side = (v: View, named: { higher: PatternSpec; lower: PatternSpec; equal: PatternSpec; first: PatternSpec }, price: (i: number) => number) => {
      let before: number | undefined;
      for (const j of peaks(v.top)) {
        const p = price(j);
        const pattern = before === undefined ? named.first : p > before ? named.higher : p < before ? named.lower : named.equal;
        out.push({ pattern, time: bars[j]!.time, from: bars[j]!.time, knownAt: bars[j + SWING_RIGHT]!.time });
        before = p;
      }
    };
    side(upright(bars), { higher: HIGHER_HIGH, lower: LOWER_HIGH, equal: EQUAL_HIGH, first: SWING_HIGH }, (i) => bars[i]!.high);
    side(upsideDown(bars), { higher: HIGHER_LOW, lower: LOWER_LOW, equal: EQUAL_LOW, first: SWING_LOW }, (i) => bars[i]!.low);
    return out.sort(byKnown);
  },
};

/** The double tops of `v` (the double bottoms when it is upside down), as `pattern`. */
function doubles(bars: readonly Bar[], v: View, ranges: readonly (number | null)[], pattern: PatternSpec): Hit[] {
  const out: Hit[] = [];
  const tops = peaks(v.top);
  const troughs = valleys(v.bottom);
  for (let p = 1; p < tops.length; p++) {
    const i = tops[p - 1]!;
    const j = tops[p]!;
    const a = ranges[j];
    if (a == null) continue;
    const lower = Math.min(v.top[i]!, v.top[j]!);
    if (Math.abs(v.top[i]! - v.top[j]!) > ALIKE_ATR * a) continue;
    const valley = v.bottom[lowestBetween(v.bottom, i, j)]!;
    if (lower - valley < DEPTH_ATR * a) continue;
    const prior = valleyBefore(troughs, i);
    if (prior === undefined || v.bottom[prior]! >= valley) continue;
    const k = confirmation(v, j, j - i, Math.max(v.top[i]!, v.top[j]!), () => valley);
    if (k === undefined) continue;
    out.push({ pattern, time: bars[j]!.time, from: bars[i]!.time, knownAt: bars[Math.max(k, j + SWING_RIGHT)]!.time });
  }
  return out;
}

export const DOUBLES: DetectorDef = {
  kind: 'doubleTop',
  name: 'Double Top and Bottom',
  family: FAMILY,
  patterns: [DOUBLE_TOP, DOUBLE_BOTTOM],
  detect(bars) {
    const ranges = atr(bars, ATR_LENGTH);
    return [...doubles(bars, upright(bars), ranges, DOUBLE_TOP), ...doubles(bars, upsideDown(bars), ranges, DOUBLE_BOTTOM)].sort(byKnown);
  },
};

/** The heads and shoulders of `v` (the inverse ones when it is upside down), as `pattern`. */
function headsAndShoulders(bars: readonly Bar[], v: View, ranges: readonly (number | null)[], pattern: PatternSpec): Hit[] {
  const out: Hit[] = [];
  const tops = peaks(v.top);
  const troughs = valleys(v.bottom);
  for (let p = 2; p < tops.length; p++) {
    const l = tops[p - 2]!;
    const h = tops[p - 1]!;
    const r = tops[p]!;
    const a = ranges[r];
    if (a == null) continue;
    const [left, head, right] = [v.top[l]!, v.top[h]!, v.top[r]!];
    if (head - Math.max(left, right) <= ALIKE_ATR * a) continue;
    if (Math.abs(left - right) > ALIKE_ATR * a) continue;
    if (h - l > 2 * (r - h) || r - h > 2 * (h - l)) continue;
    const la = lowestBetween(v.bottom, l, h);
    const ra = lowestBetween(v.bottom, h, r);
    const [leftPit, rightPit] = [v.bottom[la]!, v.bottom[ra]!];
    if (head - Math.max(leftPit, rightPit) < DEPTH_ATR * a) continue;
    const prior = valleyBefore(troughs, l);
    if (prior === undefined || v.bottom[prior]! >= Math.min(leftPit, rightPit)) continue;
    // Bulkowski's break: under the neckline where it slopes up, under the right armpit where it slopes down (the higher of the two).
    const neckline = (t: number) => leftPit + ((rightPit - leftPit) * (t - la)) / (ra - la);
    const k = confirmation(v, r, r - l, head, (t) => Math.max(neckline(t), rightPit));
    if (k === undefined) continue;
    out.push({ pattern, time: bars[r]!.time, from: bars[l]!.time, knownAt: bars[Math.max(k, r + SWING_RIGHT)]!.time });
  }
  return out;
}

export const HEAD_SHOULDERS: DetectorDef = {
  kind: 'headShoulders',
  name: 'Head and Shoulders',
  family: FAMILY,
  patterns: [HEAD_AND_SHOULDERS, INVERSE_HEAD_AND_SHOULDERS],
  detect(bars) {
    const ranges = atr(bars, ATR_LENGTH);
    return [...headsAndShoulders(bars, upright(bars), ranges, HEAD_AND_SHOULDERS), ...headsAndShoulders(bars, upsideDown(bars), ranges, INVERSE_HEAD_AND_SHOULDERS)].sort(byKnown);
  },
};

export const SWING_DETECTORS: readonly DetectorDef[] = [SWINGS, DOUBLES, HEAD_SHOULDERS];
