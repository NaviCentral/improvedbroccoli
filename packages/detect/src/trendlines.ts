/**
 * Trendlines and channels (decision 55; docs/plan.md, "The detection phase, in detail", step 6), on step 4's swing points (`swings.ts`:
 * TradingView's pivots, 10 bars either side), with the rules of TradingView's built-in "Auto Trendlines" that its Help Center page
 * gives (read 2026-12-03) and that fit a detector deciding on closed bars and taking nothing back (171a):
 *
 * - **A falling trendline** runs through the latest two swing highs known when the later is lower (a lower high); **a rising one**
 *   through the latest two swing lows known when the later is higher (a higher low). TradingView's draws lines between Zig Zag pivots,
 *   5 and 25 bars either side, and keeps the best by touches, length, pivot size and slope; its page doesn't say which pairs it joins, so
 *   here one line a side, on the swings steps 4 and 5 use.
 * - **It counts** from the bar after its second swing is known, if no close from its first swing to then is beyond it (a line the price
 *   has closed through is no trendline), until the next swing of its side is known or it has run twice its base (TradingView's: the
 *   stretch past the second point may not exceed twice the stretch between the two).
 * - **Its break** is TradingView's: three closes in a row beyond it ("Bars to Breakout", 3 by default), the first while it counts.
 *   Marked at the first, from the line's first swing, known at the third. One or two closes beyond it and back, or a wick, is no break;
 *   a line breaks once. A falling line broken upward is a Falling Trendline Break (bullish), a rising one broken downward a Rising
 *   Trendline Break (bearish).
 * - **A channel** is a trendline and its parallel through the bar farthest beyond it on the other side between its two swings (the
 *   highest high above a rising line, the lowest low under a falling one): improvedbroccoli's own, as TradingView's chart patterns have
 *   none. It counts as its trendline does, if no close is beyond either line before; its break is three closes in a row beyond either:
 *   above the top a Channel Breakout (bullish), under the bottom a Channel Breakdown (bearish).
 * - **Lines**, while the detector is shown: each from its first swing to its break's third close, the bar its next swing replaced it
 *   at, the last bar it counted at, or the last bar; a falling trendline and a channel's top in the bearish colour, a rising one and a
 *   channel's bottom in the bullish one. A line whose run of closes beyond it began in its time reaches on to the last bar while the
 *   run goes on, so it may reach a bar past its time and come back to it if the run stops short of a break: a drawing, not a hit.
 * - **On the line:** a close is beyond a line only by more than a billionth of its price, since the line's arithmetic can land an ulp
 *   or so off a swing it runs through, and a close at that swing's own high is on its line.
 */
import type { Bar } from './bar';
import type { DetectorDef, DetectorLine, Direction, Hit, PatternSpec } from './detector';
import { byKnown, peaks, SWING_RIGHT, upright, upsideDown, type View } from './swings';

/** TradingView's "Bars to Breakout" default: the closes in a row beyond a line that break it. */
const BARS_TO_BREAKOUT = 3;
/** TradingView's: a line counts until the stretch past its second point is this many times the stretch between its points. */
const EXTEND_TIMES = 2;
/** A close is beyond a line only by more than this fraction of the line's price (or of 1, for a price under 1): less is rounding. */
const ON_LINE = 1e-9;

/** Whether `d`, a close less a line's price `at` (or the line's less a close), puts the close beyond the line. */
const past = (d: number, at: number): boolean => d > ON_LINE * Math.max(1, Math.abs(at));

/**
 * A line of `v` through two of its tops, the first `a`, the later lower (a falling trendline, or a rising one when `v` is upside
 * down), its parallel `offset` under it (0 for a trendline alone), and its life: the bar it ends at, and its break if it broke.
 */
interface Trend {
  a: number;
  at: (k: number) => number;
  offset: number;
  end: number;
  /** The break: the bar of its first close, and the edge broken (1 the line, -1 its parallel). */
  broke?: { at: number; edge: 1 | -1 };
}

/** The trendlines of `v` (with their channels' parallels when `channel`) that count, oldest first. */
function trendsOf(v: View, channel: boolean): Trend[] {
  const out: Trend[] = [];
  const tops = peaks(v.top);
  const last = v.close.length - 1;
  for (let p = 1; p < tops.length; p++) {
    const a = tops[p - 1]!;
    const b = tops[p]!;
    if (v.top[b]! >= v.top[a]!) continue;
    const slope = (v.top[b]! - v.top[a]!) / (b - a);
    const at = (k: number) => v.top[a]! + slope * (k - a);
    let offset = 0;
    if (channel) for (let k = a; k <= b; k++) offset = Math.min(offset, v.bottom[k]! - at(k));
    const beyond = (k: number): 0 | 1 | -1 => (past(v.close[k]! - at(k), at(k)) ? 1 : channel && past(at(k) + offset - v.close[k]!, at(k)) ? -1 : 0);
    const known = b + SWING_RIGHT;
    let valid = true;
    for (let k = a; valid && k <= known; k++) valid = beyond(k) === 0;
    if (!valid) continue;
    const next = tops[p + 1];
    const until = Math.min(next === undefined ? last : next + SWING_RIGHT, b + EXTEND_TIMES * (b - a), last);
    out.push({ a, at, offset, ...life(beyond, known + 1, until, last) });
  }
  return out;
}

/**
 * A line's life over the bars it counts at (`from` to `until`): its break, the first run of `BARS_TO_BREAKOUT` closes beyond one edge
 * starting then; or, with a run still going at the last bar, no break yet and the line reaching on; or none, the line ending at `until`.
 */
function life(beyond: (k: number) => 0 | 1 | -1, from: number, until: number, last: number): Pick<Trend, 'end' | 'broke'> {
  for (let k = from; k <= until; k++) {
    const e = beyond(k);
    if (e === 0) continue;
    let n = 1;
    while (n < BARS_TO_BREAKOUT && k + n <= last && beyond(k + n) === e) n++;
    if (n === BARS_TO_BREAKOUT) return { end: k + n - 1, broke: { at: k, edge: e } };
    if (k + n > last) return { end: last };
  }
  return { end: until };
}

const FALLING_TRENDLINE_BREAK: PatternSpec = { name: 'Falling Trendline Break', label: 'FTB', direction: 'bullish' };
const RISING_TRENDLINE_BREAK: PatternSpec = { name: 'Rising Trendline Break', label: 'RTB', direction: 'bearish' };
const CHANNEL_BREAKOUT: PatternSpec = { name: 'Channel Breakout', label: 'CB', direction: 'bullish' };
const CHANNEL_BREAKDOWN: PatternSpec = { name: 'Channel Breakdown', label: 'CD', direction: 'bearish' };

/** An edge drawn: its name and colour, and what a break of it is. */
interface Edge {
  name: string;
  direction: Direction;
  pattern: PatternSpec;
}

/** A side: its view of the bars, the price of a view's value, its line's edge and, for a channel, its parallel's. */
interface Side {
  view: (bars: readonly Bar[]) => View;
  price: (x: number) => number;
  line: Edge;
  parallel?: Edge;
}

const FALLING = { view: upright, price: (x: number) => x } as const;
const RISING = { view: upsideDown, price: (x: number) => -x } as const;
const TOP: Edge = { name: 'Channel Top', direction: 'bearish', pattern: CHANNEL_BREAKOUT };
const BOTTOM: Edge = { name: 'Channel Bottom', direction: 'bullish', pattern: CHANNEL_BREAKDOWN };

function detector(kind: string, name: string, patterns: PatternSpec[], sides: readonly Side[]): DetectorDef {
  const each = (bars: readonly Bar[]) => sides.flatMap((s) => trendsOf(s.view(bars), s.parallel !== undefined).map((t) => ({ s, t })));
  return {
    kind,
    name,
    family: 'Trendlines and channels',
    patterns,
    detect(bars) {
      const out: Hit[] = [];
      for (const { s, t } of each(bars)) {
        if (t.broke) out.push({ pattern: (t.broke.edge === 1 ? s.line : s.parallel!).pattern, time: bars[t.broke.at]!.time, from: bars[t.a]!.time, knownAt: bars[t.end]!.time });
      }
      return out.sort(byKnown);
    },
    /** Each line (a channel's top before its bottom), by its first swing's time. */
    lines(bars) {
      const out: DetectorLine[] = [];
      for (const { s, t } of each(bars)) {
        for (const [edge, offset] of [[s.line, 0], ...(s.parallel ? [[s.parallel, t.offset] as const] : [])] as const) {
          const at = (k: number) => ({ time: bars[k]!.time, price: s.price(t.at(k) + offset) });
          out.push({ name: edge.name, direction: edge.direction, from: at(t.a), to: at(t.end) });
        }
      }
      return out.sort((x, y) => x.from.time - y.from.time || Number(x.name === BOTTOM.name) - Number(y.name === BOTTOM.name));
    },
  };
}

export const TRENDLINES = detector('trendlines', 'Trendlines', [FALLING_TRENDLINE_BREAK, RISING_TRENDLINE_BREAK], [
  { ...FALLING, line: { name: 'Falling Trendline', direction: 'bearish', pattern: FALLING_TRENDLINE_BREAK } },
  { ...RISING, line: { name: 'Rising Trendline', direction: 'bullish', pattern: RISING_TRENDLINE_BREAK } },
]);
export const CHANNELS = detector('channels', 'Channels', [CHANNEL_BREAKOUT, CHANNEL_BREAKDOWN], [
  { ...FALLING, line: TOP, parallel: BOTTOM },
  { ...RISING, line: BOTTOM, parallel: TOP },
]);

export const TRENDLINE_DETECTORS: readonly DetectorDef[] = [TRENDLINES, CHANNELS];
