/**
 * The squeeze and range-breakout detectors (decision 55; breakouts.ts): every pattern each claims, positive and negative, on the
 * hand-marked recording (with its look-alikes: band breaks with no squeeze or after its break, box breaks with ADX over 18, wicks
 * through the box, closes beyond a box already closed beyond) and on reference bars (the drill on its own, too short for its first
 * squeeze; a squeeze's waiting, its start as BandWidth reaches its lowest and a price standing still twice; the recording upside down),
 * with the boxes' lines; and the replay test, that a run over the bars as they close finds what a run over the whole history finds.
 */
import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import { BREAKOUT_DETECTORS, RANGE_BREAKOUTS, SQUEEZES } from './breakouts';
import { BREAKOUT_RECORDING } from './recordings/breakouts';
import { BREAKOUT_DRILL } from './recordings/drills';
import { flipped, found, legs } from './test-support/legs';

/** A warm-up of trending legs from 100, 130 bars: BandWidth wide throughout, so a quieter stretch after it is at its lowest. */
const WARM: [number, number][] = [[20, 1], [8, -1], [14, 1], [6, -1], [15, -1], [10, 1], [5, -1], [12, 1], [30, -1], [10, 1]];
/** `k` zigzags of 2 bars up by `step` and 2 down. */
const zigzags = (k: number, step = 1): [number, number][] => Array.from({ length: k }, (): [number, number][] => [[2, step], [2, -step]]).flat();

/** Each line as the bar indices of its ends, with its name and its price. */
const drawn = (bars: readonly Bar[]) => {
  const at = (t: number) => bars.findIndex((b) => b.time === t);
  return RANGE_BREAKOUTS.lines!(bars).map((l) => [l.name, at(l.from.time), at(l.to.time), l.from.price, l.to.price]);
};

describe('the hand-marked recording', () => {
  const { bars, marks, nearMisses } = BREAKOUT_RECORDING;

  it('each detector finds exactly the marks, a break from its squeeze or its box, and none of the look-alikes', () => {
    expect(found(SQUEEZES, bars)).toEqual([
      { pattern: 'Squeeze', index: 197, from: 197, known: 197 },
      { pattern: 'Squeeze Breakout', index: 257, from: 197, known: 257 },
      { pattern: 'Squeeze', index: 303, from: 303, known: 303 },
      { pattern: 'Squeeze Breakdown', index: 355, from: 303, known: 355 },
    ]);
    expect(found(RANGE_BREAKOUTS, bars)).toEqual([
      { pattern: 'Range Breakout', index: 259, from: 239, known: 259 },
      { pattern: 'Range Breakdown', index: 356, from: 336, known: 356 },
    ]);
    const all = BREAKOUT_DETECTORS.flatMap((d) => found(d, bars)).map(({ pattern, index }) => ({ index, pattern }));
    const order = (a: { index: number; pattern: string }, b: { index: number; pattern: string }) => a.index - b.index || a.pattern.localeCompare(b.pattern);
    expect(all.sort(order)).toEqual([...marks].sort(order));
    const hits = BREAKOUT_DETECTORS.flatMap((d) => d.detect(bars));
    for (const n of nearMisses) expect(hits.filter((h) => h.time === bars[n.index]!.time && h.pattern.name === n.pattern), n.why).toEqual([]);
  });

  it("draws each range break's box, its top and its bottom from the box's first bar to the break", () => {
    expect(drawn(bars)).toEqual([
      ['Range Top', 239, 259, 129.5, 129.5],
      ['Range Bottom', 239, 259, 124.5, 124.5],
      ['Range Top', 336, 356, 127.5, 127.5],
      ['Range Bottom', 336, 356, 122.5, 122.5],
    ]);
    expect(RANGE_BREAKOUTS.lines!(bars).map((l) => l.direction)).toEqual(['bearish', 'bullish', 'bearish', 'bullish']);
  });

  it('is 369 bars long', () => {
    expect(bars.length).toBe(369);
  });
});

describe('the replay (171a)', () => {
  it('finds, bar by bar as they close, what the run over the whole history finds, and draws each box once it breaks', () => {
    const { bars } = BREAKOUT_RECORDING;
    for (const d of BREAKOUT_DETECTORS) {
      const whole = d.detect(bars);
      const lines = d.lines?.(bars) ?? [];
      const live: typeof whole = [];
      for (let k = 1; k <= bars.length; k++) {
        const last = bars[k - 1]!.time;
        const known = d.detect(bars.slice(0, k));
        expect(known, `${d.name} over ${k} bars`).toEqual(whole.filter((h) => h.knownAt <= last));
        live.push(...known.filter((h) => h.knownAt === last));
        expect(d.lines?.(bars.slice(0, k)) ?? [], `${d.name}: lines over ${k} bars`).toEqual(lines.filter((l) => l.to.time <= last));
      }
      expect(live, d.name).toEqual(whole);
    }
  });
});

describe('on reference bars', () => {
  it("finds no squeeze until 125 BandWidths stand to compare: the drill on its own, its first range too early, its second's found", () => {
    expect(found(SQUEEZES, BREAKOUT_DRILL.bars)).toEqual([
      { pattern: 'Squeeze', index: 143, from: 143, known: 143 },
      { pattern: 'Squeeze Breakdown', index: 172, from: 143, known: 172 },
    ]);
  });

  it('a squeeze waits for its break: BandWidth up off its lowest and back to it, the closes inside the bands, begins no other', () => {
    // A range of zigzags 1 a bar, a stretch of them 1.25 a bar (BandWidth up, no close through a band), the range again (BandWidth at
    // its lowest again at 188), then a rise through the upper band.
    expect(found(SQUEEZES, legs(...WARM, ...zigzags(8), ...zigzags(2, 1.25), ...zigzags(12), [3, 1]))).toEqual([
      { pattern: 'Squeeze', index: 144, from: 144, known: 144 },
      { pattern: 'Squeeze Breakout', index: 220, from: 144, known: 220 },
    ]);
  });

  it('a squeeze begins as BandWidth reaches its lowest, not while it stays there: a break as it falls begins none on the bar after', () => {
    // A trend stalls flat (BandWidth falling as the trend's bars leave its 20); a jump of 2 at 154 closes under the upper band (114
    // under 114.082), and the flat close after it over the falling band (114 over 113.988) breaks the squeeze at 155. BandWidth is at
    // its lowest still at 156; it reaches a new lowest again at 169, as the bars before the jump leave.
    expect(found(SQUEEZES, legs(...WARM, [10, 1], [14, 0], [1, 2], [20, 0]))).toEqual([
      { pattern: 'Squeeze', index: 152, from: 152, known: 152 },
      { pattern: 'Squeeze Breakout', index: 155, from: 152, known: 155 },
      { pattern: 'Squeeze', index: 169, from: 169, known: 169 },
    ]);
  });

  it('a price standing still twice is two squeezes: BandWidth 0 the first time, and the second but for its rounding', () => {
    // Flat at 112 (BandWidth exactly 0), a step of 0.1 through the upper band, flat at 112.1 (BandWidth 3e-13, the running sums').
    expect(found(SQUEEZES, legs(...WARM, [10, 1], [20, 0], [1, 0.1], [20, 0]))).toEqual([
      { pattern: 'Squeeze', index: 152, from: 152, known: 152 },
      { pattern: 'Squeeze Breakout', index: 160, from: 152, known: 160 },
      { pattern: 'Squeeze', index: 179, from: 179, known: 179 },
    ]);
  });

  it('upside down, the range breaks are the other way, at the same bars and from the same boxes', () => {
    const other = { 'Range Breakout': 'Range Breakdown', 'Range Breakdown': 'Range Breakout' } as const;
    const upright = found(RANGE_BREAKOUTS, BREAKOUT_RECORDING.bars);
    expect(found(RANGE_BREAKOUTS, flipped(BREAKOUT_RECORDING.bars))).toEqual(upright.map((h) => ({ ...h, pattern: other[h.pattern as keyof typeof other] })));
  });
});
