/**
 * Support and resistance (decision 55; docs/plan.md, "The detection phase, in detail", step 5): the levels of the swing points, and their
 * breaks. improvedbroccoli's own rule, on step 4's swing points (`swings.ts`: TradingView's pivots, 10 bars either side). TradingView's
 * built-in "Auto Trendlines" draws support and resistance lines between Zig Zag pivots, ranked by their touches (its Help Center page,
 * read 2026-12-03), and is step 6's reference; no TradingView built-in of horizontal levels from swings was found (unverified that none
 * exists), so a break here is the textbook one, the first close beyond the level:
 *
 * - **Resistance** is the high of the latest swing high known: from the bar after the one that proves the swing (10 bars after it) until
 *   it breaks or the next swing high is known, whichever comes first. **Support** is the low of the latest swing low known, the same way.
 * - **A break** is the first close above the resistance (a Resistance Break, bullish, marked under its bar) or below the support (a Support
 *   Break, bearish, marked over it), from the swing, known at its own bar. A close equal to the level, or a wick through it with the
 *   close back inside, is no break. A level breaks once. A level replaced before it broke is gone, so a close beyond it later is no break.
 *   No bar before a swing is known can close beyond it: it would have been the swing.
 * - **Lines**, while the detector is shown: each level from its swing to the bar it broke at, the bar the next swing of its side replaced
 *   it at (that bar is still judged against it), or the last bar; a resistance in the bearish colour, a support in the bullish one.
 */
import type { Bar } from './bar';
import type { Direction, DetectorDef, DetectorLine, Hit, PatternSpec } from './detector';
import { byKnown, peaks, SWING_RIGHT, upright, upsideDown, type View } from './swings';

const RESISTANCE_BREAK: PatternSpec = { name: 'Resistance Break', label: 'RB', direction: 'bullish' };
const SUPPORT_BREAK: PatternSpec = { name: 'Support Break', label: 'SB', direction: 'bearish' };

/** A level: its swing's bar, the bar it ended at (its break, its replacement or the last bar), and whether it broke there. */
interface Level {
  swing: number;
  end: number;
  broke: boolean;
}

/** The resistances of `v` (the supports when it is upside down), oldest first. */
function levelsOf(v: View): Level[] {
  const tops = peaks(v.top);
  return tops.map((j, p) => {
    const next = tops[p + 1];
    const until = next === undefined ? v.top.length - 1 : next + SWING_RIGHT;
    for (let k = j + SWING_RIGHT + 1; k <= until; k++) if (v.close[k]! > v.top[j]!) return { swing: j, end: k, broke: true };
    return { swing: j, end: until, broke: false };
  });
}

const SIDES = [
  { view: upright, pattern: RESISTANCE_BREAK, line: 'Resistance', direction: 'bearish', price: (b: Bar) => b.high },
  { view: upsideDown, pattern: SUPPORT_BREAK, line: 'Support', direction: 'bullish', price: (b: Bar) => b.low },
] as const satisfies readonly { view: (bars: readonly Bar[]) => View; pattern: PatternSpec; line: string; direction: Direction; price: (b: Bar) => number }[];

export const LEVELS: DetectorDef = {
  kind: 'levels',
  name: 'Swing levels',
  family: 'Support and resistance',
  patterns: [RESISTANCE_BREAK, SUPPORT_BREAK],
  detect(bars) {
    const out: Hit[] = [];
    for (const s of SIDES) {
      for (const l of levelsOf(s.view(bars))) {
        if (l.broke) out.push({ pattern: s.pattern, time: bars[l.end]!.time, from: bars[l.swing]!.time, knownAt: bars[l.end]!.time });
      }
    }
    return out.sort(byKnown);
  },
  /** Every level's line, by its swing's time (a resistance before a support on one bar). */
  lines(bars) {
    const out: DetectorLine[] = [];
    for (const s of SIDES) {
      for (const l of levelsOf(s.view(bars))) {
        const price = s.price(bars[l.swing]!);
        out.push({ name: s.line, direction: s.direction, from: { time: bars[l.swing]!.time, price }, to: { time: bars[l.end]!.time, price } });
      }
    }
    return out.sort((a, b) => a.from.time - b.from.time);
  },
};

export const LEVEL_DETECTORS: readonly DetectorDef[] = [LEVELS];
