/**
 * The divergence detectors (decision 55; divergences.ts): every divergence each claims, positive and negative, on the hand-marked
 * recording (with its look-alikes: hidden divergences, highs and lows the oscillator confirms, equal highs and lows) and on reference bars
 * (the pivots' range, their 5 bars either side and RSI's 14 bars, each case upside down too), with their lines; and the replay test, that a run over the bars as they close finds
 * what a run over the whole history finds, each divergence 5 bars after its later pivot.
 */
import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import type { DetectorDef } from './detector';
import { DIVERGENCE_DETECTORS, MACD_DIVERGENCE, RSI_DIVERGENCE } from './divergences';
import { DIVERGENCE_RECORDING } from './recordings/divergences';
import { flipped, found, legs } from './test-support/legs';

/** Each line as the bar indices of its ends, with its name and its prices there. */
const drawn = (d: DetectorDef, bars: readonly Bar[]) => {
  const at = (t: number) => bars.findIndex((b) => b.time === t);
  return d.lines!(bars).map((l) => [l.name, at(l.from.time), l.from.price, at(l.to.time), l.to.price]);
};

describe('the hand-marked recording', () => {
  const { bars, marks, nearMisses } = DIVERGENCE_RECORDING;

  it('each detector finds exactly the marks of its divergences, each from the earlier pivot, and none of the look-alikes', () => {
    expect(found(RSI_DIVERGENCE, bars)).toEqual([
      { pattern: 'RSI Bearish Divergence', index: 63, from: 45, known: 68 },
      { pattern: 'RSI Bullish Divergence', index: 107, from: 89, known: 112 },
    ]);
    expect(found(MACD_DIVERGENCE, bars)).toEqual([
      { pattern: 'MACD Bearish Divergence', index: 64, from: 45, known: 69 },
      { pattern: 'MACD Bullish Divergence', index: 108, from: 90, known: 113 },
    ]);
    const all = DIVERGENCE_DETECTORS.flatMap((d) => found(d, bars)).map(({ pattern, index, known }) => ({ index, pattern, known }));
    expect(all.sort((a, b) => a.index - b.index)).toEqual([...marks].sort((a, b) => a.index - b.index));
    const hits = DIVERGENCE_DETECTORS.flatMap((d) => d.detect(bars));
    for (const n of nearMisses) expect(hits.filter((h) => h.time === bars[n.index]!.time && h.pattern.name === n.pattern), n.why).toEqual([]);
  });

  it("draws each divergence's line on the candles, low to low or high to high, in its direction's colour", () => {
    expect(drawn(RSI_DIVERGENCE, bars)).toEqual([
      ['RSI Bearish Divergence', 45, 126.5, 63, 128.5],
      ['RSI Bullish Divergence', 89, 101.5, 107, 99.5],
    ]);
    expect(drawn(MACD_DIVERGENCE, bars)).toEqual([
      ['MACD Bearish Divergence', 45, 126.5, 64, 128.5],
      ['MACD Bullish Divergence', 90, 101.5, 108, 99.5],
    ]);
    for (const d of DIVERGENCE_DETECTORS) for (const l of d.lines!(bars)) expect(l.direction, l.name).toBe(l.name.includes('Bullish') ? 'bullish' : 'bearish');
  });

  it('is 230 bars long', () => {
    expect(bars.length).toBe(230);
  });
});

describe('the replay (171a)', () => {
  it('finds, bar by bar as they close, what the run over the whole history finds, and draws each line once its divergence is known', () => {
    const { bars } = DIVERGENCE_RECORDING;
    for (const d of DIVERGENCE_DETECTORS) {
      const whole = d.detect(bars);
      const lines = d.lines!(bars);
      const live: typeof whole = [];
      for (let k = 1; k <= bars.length; k++) {
        const last = bars[k - 1]!.time;
        const known = d.detect(bars.slice(0, k));
        expect(known, `${d.name} over ${k} bars`).toEqual(whole.filter((h) => h.knownAt <= last));
        live.push(...known.filter((h) => h.knownAt === last));
        // A divergence is known 5 bars (minutes) after its later pivot, the line's end.
        expect(d.lines!(bars.slice(0, k)), `${d.name}: lines over ${k} bars`).toEqual(lines.filter((l) => l.to.time + 300 <= last));
      }
      expect(live, d.name).toEqual(whole);
    }
  });
});

// Each case: its bars, and the divergence each detector finds (the bar indices of the mark, the earlier pivot and the bar it's known
// at), none where it isn't given; upside down, the same bearish.
type Found = { index: number; from: number; known: number };
type Case = { why: string; bars: Bar[]; rsi?: Found; macd?: Found };

// A fall of 20 bars to 90 (its low 89.5 at 29): RSI's pivot low there (21.15), MACD's a bar after (-4.88, the low 89). Then `flat`
// bars, unchanged, which hold RSI still and make no pivot; a rise of 3 bars by 2 and a fall of 4 by 2, to a lower low (88 at the fall's
// end, 88.5 two bars on): RSI's pivot low there (36.4), MACD's two bars after (-0.05), each higher. The pivots are 7 + `flat` bars
// apart for RSI, 8 + `flat` for MACD.
const range = (flat: number): Bar[] => legs([10, 1], [20, -1], [flat, 0], [3, 2], [4, -2], [8, 1]);

const CASES: Case[] = [
  { why: 'a lower low with a higher low in the oscillator, 60 bars on (RSI) or 61 (MACD), is a divergence', bars: range(53), rsi: { index: 89, from: 29, known: 94 }, macd: { index: 91, from: 30, known: 96 } },
  { why: '61 bars on is in range (RSI); 62 is not (MACD)', bars: range(54), rsi: { index: 90, from: 29, known: 95 } },
  { why: '62 bars on is not (RSI)', bars: range(55) },
  // The fall to 88 at 46, 4 bars up by 0.25, and a drop of 2 at 51 to 87: RSI and MACD lower there than at 46, 5 bars after it.
  {
    why: 'a low beaten 5 bars after it is no pivot: the divergence is at the lower low that beat it',
    bars: legs([10, 1], [20, -1], [10, 0], [3, 2], [4, -2], [4, 0.25], [1, -2], [8, 1]),
    rsi: { index: 51, from: 29, known: 56 },
    macd: { index: 51, from: 30, known: 56 },
  },
  // A top at 42 (96, RSI's pivot high), a dip, and 4 bars up by 0.25 to a higher high at 47 (96.875) with RSI lower.
  { why: "two highs 5 bars apart are no divergence: the earlier is among the later's 5 bars before", bars: legs([10, 1], [20, -1], [10, 0], [3, 2], [1, -1], [4, 0.25], [1, -4], [8, 1]) },
  // Lower lows (85 and 85.75 under 89.5) whose RSI is within a point of 29's: which side of it is RSI's length's.
  { why: "RSI's 14 bars: 21.82 at 36 over 29's 21.15 is a divergence (over 15 bars, 22.78 under 22.84, none)", bars: legs([10, 1], [20, -1], [3, 1], [4, -2], [8, 1]), rsi: { index: 36, from: 29, known: 41 } },
  { why: "RSI's 14 bars: 21.10 at 35 under 29's 21.15 is none (over 13 bars, 19.91 over 19.24, a divergence)", bars: legs([10, 1], [20, -1], [2, 1], [4, -1.5], [8, 1]) },
];

describe('divergences on reference bars', () => {
  for (const c of CASES) {
    it(`the bullish divergences, and upside down the bearish: ${c.why}`, () => {
      expect(found(RSI_DIVERGENCE, c.bars)).toEqual(c.rsi ? [{ pattern: 'RSI Bullish Divergence', ...c.rsi }] : []);
      expect(found(RSI_DIVERGENCE, flipped(c.bars))).toEqual(c.rsi ? [{ pattern: 'RSI Bearish Divergence', ...c.rsi }] : []);
      expect(found(MACD_DIVERGENCE, c.bars)).toEqual(c.macd ? [{ pattern: 'MACD Bullish Divergence', ...c.macd }] : []);
      expect(found(MACD_DIVERGENCE, flipped(c.bars))).toEqual(c.macd ? [{ pattern: 'MACD Bearish Divergence', ...c.macd }] : []);
    });
  }
});
