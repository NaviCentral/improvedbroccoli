/**
 * Reference bars for the swing and level detectors' tests (`swings.test.ts`, `levels.test.ts`): legs up and down from 100, the same bars
 * upside down, and a detector's hits as bar indices.
 */
import type { Bar } from '../bar';
import type { DetectorDef, Hit } from '../detector';

/**
 * Bars from 100 in legs of `[bars, step]`: each bar moves its close by the step from the open (the close before), with shadows that make
 * its true range 2 (a step of 0 is a flat bar 1 either side), so the 14-bar ATR is 2 throughout.
 */
export function legs(...spec: [n: number, step: number][]): Bar[] {
  const out: Bar[] = [];
  let close = 100;
  for (const [n, step] of spec) {
    for (let k = 0; k < n; k++) {
      const o = close;
      close = o + step;
      const shadow = (2 - Math.abs(step)) / 2;
      out.push({ time: 60 * (out.length + 1), open: o, high: Math.max(o, close) + shadow, low: Math.min(o, close) - shadow, close, volume: 1 });
    }
  }
  return out;
}

/** The bars upside down about 100 (a top becomes a bottom), so a top's case is a bottom's. */
export const flipped = (bars: readonly Bar[]): Bar[] => bars.map((b) => ({ ...b, open: 200 - b.open, close: 200 - b.close, high: 200 - b.low, low: 200 - b.high }));

/** Each hit as the bar indices of its mark, its first bar and the bar it's known at, with its pattern. */
export const found = (d: DetectorDef, bars: readonly Bar[]) => {
  const at = (t: number) => bars.findIndex((b) => b.time === t);
  return d.detect(bars).map((h: Hit) => ({ pattern: h.pattern.name, index: at(h.time), from: at(h.from), known: at(h.knownAt) }));
};
