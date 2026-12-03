/**
 * The swing structure detectors (decision 55; swings.ts): every pattern each claims, positive and negative, on reference bars (legs up and
 * down, each case with one rule broken) and on the hand-marked recording; and the replay test, that a run over the bars as they close finds
 * what a run over the whole history finds, each hit when the bar that proves it closes.
 */
import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import type { DetectorDef, Hit } from './detector';
import { SWING_RECORDING } from './recordings/swings';
import { DOUBLES, HEAD_SHOULDERS, SWING_DETECTORS, SWINGS } from './swings';

/**
 * Bars from 100 in legs of `[bars, step]`: each bar moves its close by the step from the open (the close before), with shadows that make
 * its true range 2 (a step of 0 is a flat bar 1 either side), so the 14-bar ATR is 2 throughout.
 */
function legs(...spec: [n: number, step: number][]): Bar[] {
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
const flipped = (bars: readonly Bar[]): Bar[] => bars.map((b) => ({ ...b, open: 200 - b.open, close: 200 - b.close, high: 200 - b.low, low: 200 - b.high }));

/** Each hit as the bar indices of its mark, its first bar and the bar it's known at, with its pattern. */
const found = (d: DetectorDef, bars: readonly Bar[]) => {
  const at = (t: number) => bars.findIndex((b) => b.time === t);
  return d.detect(bars).map((h: Hit) => ({ pattern: h.pattern.name, index: at(h.time), from: at(h.from), known: at(h.knownAt) }));
};

describe('the hand-marked recording', () => {
  const { bars, marks, nearMisses } = SWING_RECORDING;

  it('each detector finds exactly the marks of its patterns, each known at the bar marked', () => {
    for (const d of SWING_DETECTORS) {
      const names = new Set(d.patterns.map((p) => p.name));
      const expected = marks.filter((m) => names.has(m.pattern)).sort((a, b) => a.known! - b.known! || a.index - b.index);
      expect(
        found(d, bars).map(({ pattern, index, known }) => ({ index, pattern, known })),
        d.name,
      ).toEqual(expected.map(({ index, pattern, known }) => ({ index, pattern, known })));
    }
  });

  it('every pattern is marked in it, and its look-alikes are not found', () => {
    expect(new Set(marks.map((m) => m.pattern))).toEqual(new Set(SWING_DETECTORS.flatMap((d) => d.patterns.map((p) => p.name))));
    const all = SWING_DETECTORS.flatMap((d) => d.detect(bars));
    for (const n of nearMisses) expect(all.filter((h) => h.time === bars[n.index]!.time && h.pattern.name === n.pattern), n.why).toEqual([]);
  });

  it('closes the cycle where it opened, twelve hours long, with an ATR of 2 throughout', () => {
    expect([bars.length, bars[0]!.open, bars.at(-1)!.close]).toEqual([720, 100, 100]);
    expect(bars.every((b, i) => b.high - b.low === 2 && (i === 0 || b.open === bars[i - 1]!.close))).toBe(true);
  });
});

describe('the replay (171a)', () => {
  it('finds, bar by bar as they close, what the run over the whole history finds, each hit when the bar that proves it closes', () => {
    const { bars } = SWING_RECORDING;
    for (const d of SWING_DETECTORS) {
      const whole = d.detect(bars);
      const live: typeof whole = [];
      for (let k = 1; k <= bars.length; k++) {
        const known = d.detect(bars.slice(0, k));
        expect(known, `${d.name} over ${k} bars`).toEqual(whole.filter((h) => h.knownAt <= bars[k - 1]!.time));
        live.push(...known.filter((h) => h.knownAt === bars[k - 1]!.time));
      }
      expect(live, d.name).toEqual(whole);
    }
  });
});

describe('swing highs and lows on reference bars', () => {
  it('label each swing against the one before it, the first plain, each known 10 bars after it', () => {
    // Closes 88, 108, 98, 110, 100, 110, 100, 108, 96, then up: a top's high is its close plus a half, a bottom's low its close less a half.
    const bars = legs([12, -1], [20, 1], [10, -1], [12, 1], [10, -1], [10, 1], [10, -1], [8, 1], [12, -1], [12, 1]);
    expect(found(SWINGS, bars)).toEqual(
      [
        [11, 'Swing Low'],
        [31, 'Swing High'],
        [41, 'Higher Low'],
        [53, 'Higher High'],
        [63, 'Higher Low'],
        [73, 'Equal High'],
        [83, 'Equal Low'],
        [91, 'Lower High'],
        [103, 'Lower Low'],
      ].map(([index, pattern]) => ({ pattern, index, from: index, known: (index as number) + 10 })),
    );
  });

  it('need 10 bars after the turn, and none of the 10 before it above it', () => {
    expect(found(SWINGS, legs([12, -1], [20, 1], [9, -1])).map((h) => h.index)).toEqual([11]); // the top at 31 has only 9 bars after it
    // A dip of 5 and a rise of 4 after the top at 31: the new top at 40 has the higher one within its 10 bars before.
    expect(found(SWINGS, legs([12, -1], [20, 1], [5, -1], [4, 1], [12, -1])).map((h) => [h.index, h.pattern])).toEqual([
      [11, 'Swing Low'],
      [31, 'Swing High'],
    ]);
  });

  it('take the first of equal highs, or lows, in a row', () => {
    const bars = legs([12, -1], [20, 1], [3, 0], [12, -1]); // three flat bars at 108, their highs 109, over the rise's 108.5
    expect(found(SWINGS, bars).map((h) => [h.index, h.pattern])).toEqual([
      [11, 'Swing Low'],
      [32, 'Swing High'],
    ]);
    expect(found(SWINGS, flipped(bars)).map((h) => [h.index, h.pattern])).toEqual([
      [11, 'Swing High'],
      [32, 'Swing Low'],
    ]);
  });
});

// Each case: its bars, and what the detector finds (the bar indices of the mark, its first bar and the bar it's known at), or nothing.
type Case = { why: string; bars: Bar[]; hit?: { index: number; from: number; known: number } };

const DOUBLE_TOPS: Case[] = [
  // Closes 88 (the rise's start), 102 (the first top), 92 (the valley, 91.5), 102 (the second), then down: 91 at 56 is under the valley.
  { why: 'two equal tops over a valley 11 deep, after a rise, broken 11 bars after the second', bars: legs([12, -1], [14, 1], [10, -1], [10, 1], [12, -1]), hit: { index: 45, from: 25, known: 56 } },
  { why: 'its tops 3 apart, over 1 ATR', bars: legs([12, -1], [14, 1], [10, -1], [13, 1], [15, -1]) },
  { why: 'its valley 5.5 under its tops, under 3 ATRs', bars: legs([12, -1], [12, 1], [2, 0.5], [8, -0.5], [8, 0.5], [1, -0.5], [14, -1]) },
  { why: 'no rise into it: the swing low before the first top (99.5) is over the valley (96.5)', bars: legs([12, 1], [12, -1], [12, 1], [15, -1], [15, 1], [17, -1]) },
  { why: 'a high over its tops (113.5) before the close under the valley', bars: legs([12, -1], [22, 1], [20, -1], [20, 1], [5, -1], [8, 1], [30, -1]) },
  { why: 'the close under the valley 31 bars after the second top, the tops 20 apart', bars: legs([12, -1], [14, 1], [10, -1], [10, 1], [5, -1], [20, 0], [12, -1]) },
];

const HEADS: Case[] = [
  // Closes 88, 102 (the left shoulder), 92 (91.5), 109 (the head), 92 (91.5), 102 (the right shoulder), then down: 91 at 90.
  { why: 'a head 7 over equal shoulders, 18 over a flat neckline, after a rise, broken 11 bars after the right shoulder', bars: legs([12, -1], [14, 1], [10, -1], [17, 1], [17, -1], [10, 1], [12, -1]), hit: { index: 79, from: 25, known: 90 } },
  // The armpits 91.5 then 95.5: at 85 the close (98) is under the rising neckline (98.17), though over the right armpit.
  { why: 'its neckline sloping up, broken under it', bars: legs([12, -1], [14, 1], [10, -1], [17, 1], [13, -1], [6, 1], [3, -1], [10, 0], [16, -1]), hit: { index: 71, from: 25, known: 85 } },
  // The armpits 95.5 then 91.5: the close (91) at 92 is the first under the right armpit, though over the falling neckline (87.4).
  { why: 'its neckline sloping down, broken under the right armpit', bars: legs([12, -1], [14, 1], [6, -1], [13, 1], [17, -1], [10, 1], [3, -1], [10, 0], [16, -1]), hit: { index: 71, from: 25, known: 92 } },
  { why: 'its head 1 over its shoulders, not over 1 ATR', bars: legs([12, -1], [14, 1], [10, -1], [11, 1], [11, -1], [10, 1], [12, -1]) },
  { why: 'its shoulders 3 apart, over 1 ATR', bars: legs([12, -1], [14, 1], [10, -1], [17, 1], [17, -1], [13, 1], [15, -1]) },
  { why: 'lopsided: its right shoulder 57 bars from the head, the left 27', bars: legs([12, -1], [14, 1], [10, -1], [17, 1], [17, -1], [30, 0], [10, 1], [12, -1]) },
  { why: 'its head 5.625 over the higher armpit, under 3 ATRs', bars: legs([12, -1], [12, 1], [2, 0.125], [10, -0.125], [30, 0.125], [30, -0.125], [10, 0.125], [1, -0.125], [12, -1]) },
  { why: 'no rise into it: the swing low before the left shoulder (99.5) is over the armpits (96.5)', bars: legs([12, 1], [12, -1], [12, 1], [15, -1], [20, 1], [20, -1], [15, 1], [17, -1]) },
  { why: 'a high over its head (110.5) before the close under the neckline', bars: legs([12, -1], [14, 1], [10, -1], [17, 1], [17, -1], [10, 1], [5, -1], [13, 1], [30, -1]) },
  { why: 'the close under the neckline 71 bars after the right shoulder, the pattern 54 wide', bars: legs([12, -1], [14, 1], [10, -1], [17, 1], [17, -1], [10, 1], [5, -1], [60, 0], [12, -1]) },
];

describe('double tops and bottoms, heads and shoulders, on reference bars', () => {
  const cases: [DetectorDef, string, string, Case[]][] = [
    [DOUBLES, 'Double Top', 'Double Bottom', DOUBLE_TOPS],
    [HEAD_SHOULDERS, 'Head and Shoulders', 'Inverse Head and Shoulders', HEADS],
  ];
  for (const [d, top, bottom, list] of cases) {
    for (const c of list) {
      it(`${top}, and upside down ${bottom}: ${c.why}`, () => {
        expect(found(d, c.bars)).toEqual(c.hit ? [{ pattern: top, ...c.hit }] : []);
        expect(found(d, flipped(c.bars))).toEqual(c.hit ? [{ pattern: bottom, ...c.hit }] : []);
      });
    }
  }
});
