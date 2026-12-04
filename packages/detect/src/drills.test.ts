/**
 * The drills the simulated Kalshi loops (`recordings/drills.ts`): each ends at its first open, so its loops join, and in a loop with
 * loops before it its detectors find exactly its hand marks, every pattern they claim among them (but a chart's first swing, SH or SL).
 */
import { describe, expect, it } from 'vitest';
import { BREAKOUT_DETECTORS } from './breakouts';
import { CANDLESTICK_DETECTORS } from './candlesticks';
import { DIVERGENCE_DETECTORS } from './divergences';
import { LEVEL_DETECTORS } from './levels';
import { BREAKOUT_DRILL, CANDLESTICK_DRILL, DIVERGENCE_DRILL, SWING_DRILL } from './recordings/drills';
import { SWING_DETECTORS } from './swings';
import { TRENDLINE_DETECTORS } from './trendlines';

type Found = { index: number; pattern: string; known: number };
const order = (a: Found, b: Found): number => a.index - b.index || a.pattern.localeCompare(b.pattern);

describe('the drills', () => {
  for (const [drill, detectors] of [
    [CANDLESTICK_DRILL, CANDLESTICK_DETECTORS],
    [SWING_DRILL, [...SWING_DETECTORS, ...LEVEL_DETECTORS, ...TRENDLINE_DETECTORS]],
    [DIVERGENCE_DRILL, DIVERGENCE_DETECTORS],
    [BREAKOUT_DRILL, BREAKOUT_DETECTORS],
  ] as const) {
    it(`${drill.name}: a loop after loops finds exactly its marks, every pattern among them, and ends at its first open`, () => {
      const n = drill.bars.length;
      expect(drill.bars.at(-1)!.close).toBe(drill.bars[0]!.open);
      const loops = [0, 1, 2].flatMap((k) => drill.bars.map((b) => ({ ...b, time: b.time + k * n * 60 })));
      const at = new Map(loops.map((b, i) => [b.time, i]));
      const second = detectors
        .flatMap((d) => d.detect(loops))
        .map((h) => ({ index: at.get(h.time)! - n, pattern: h.pattern.name, known: at.get(h.knownAt)! - n }))
        .filter((h) => h.index >= 0 && h.index < n);
      expect(second.sort(order)).toEqual(drill.marks.map(({ index, pattern, known }) => ({ index, pattern, known: known ?? index })).sort(order));
      const claimed = detectors.flatMap((d) => d.patterns.map((p) => p.name)).filter((p) => p !== 'Swing High' && p !== 'Swing Low');
      expect(new Set(drill.marks.map((m) => m.pattern))).toEqual(new Set(claimed));
    });
  }
});
