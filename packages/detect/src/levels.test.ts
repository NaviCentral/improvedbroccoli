/**
 * The support and resistance detector (decision 55; levels.ts): both breaks, positive and negative, on reference bars (legs up and down,
 * each case upside down too) and on the hand-marked recording, with its lines; and the replay test, that a run over the bars as they close
 * finds what a run over the whole history finds, each break when its bar closes, and draws the lines the bars so far show.
 */
import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import { LEVELS } from './levels';
import { LEVEL_RECORDING } from './recordings/levels';
import { flipped, found, legs, whole } from './test-support/legs';

/** Each line as the bar indices of its ends, with its name and price. */
const drawn = (bars: readonly Bar[]) => {
  const at = (t: number) => bars.findIndex((b) => b.time === t);
  return LEVELS.lines!(bars).map((l) => ({ name: l.name, from: at(l.from.time), to: at(l.to.time), price: l.from.price, flat: l.to.price === l.from.price }));
};

describe('the hand-marked recording', () => {
  const { bars, marks, nearMisses } = LEVEL_RECORDING;

  it('finds exactly its marks, each from the swing whose level it breaks, and none of its look-alikes', () => {
    expect(found(LEVELS, bars)).toEqual([
      { pattern: 'Resistance Break', index: 59, from: 31, known: 59 },
      { pattern: 'Support Break', index: 106, from: 81, known: 106 },
      { pattern: 'Resistance Break', index: 136, from: 89, known: 136 },
      { pattern: 'Support Break', index: 171, from: 150, known: 171 },
    ]);
    expect(found(LEVELS, bars).map(({ pattern, index, known }) => ({ index, pattern, known }))).toEqual(marks);
    const all = LEVELS.detect(bars);
    for (const n of nearMisses) expect(all.filter((h) => h.time === bars[n.index]!.time), n.why).toEqual([]);
  });

  it("draws each level from its swing to its break, its replacement or the last bar, as the recording's notes give them", () => {
    const line = (name: string, from: number, to: number, price: number) => ({ name, from, to, price, flat: true });
    expect(drawn(bars)).toEqual([
      line('Support', 11, 51, 87.5),
      line('Resistance', 31, 59, 108.5),
      line('Support', 41, 91, 97.5),
      line('Resistance', 71, 99, 117.5),
      line('Support', 81, 106, 106.5),
      line('Resistance', 89, 136, 115.5),
      line('Support', 118, 160, 97.5),
      line('Resistance', 140, 170, 120.5),
      line('Support', 150, 171, 109.5),
      line('Resistance', 160, 208, 120.5),
      line('Support', 184, 208, 95.5),
      line('Resistance', 198, 208, 110.5),
    ]);
    expect(LEVELS.lines!(bars).map((l) => l.direction)).toEqual(drawn(bars).map((l) => (l.name === 'Support' ? 'bullish' : 'bearish')));
  });

  it('ends at its first open, 209 bars long', () => {
    expect([bars.length, bars[0]!.open, bars.at(-1)!.close]).toEqual([209, 100, 100]);
  });
});

describe('the replay (171a)', () => {
  it('finds, bar by bar as they close, what the run over the whole history finds, and draws the levels known so far to the bar last closed', () => {
    const { bars } = LEVEL_RECORDING;
    const whole = LEVELS.detect(bars);
    const lines = LEVELS.lines!(bars);
    const live: typeof whole = [];
    for (let k = 1; k <= bars.length; k++) {
      const last = bars[k - 1]!.time;
      const known = LEVELS.detect(bars.slice(0, k));
      expect(known, `over ${k} bars`).toEqual(whole.filter((h) => h.knownAt <= last));
      live.push(...known.filter((h) => h.knownAt === last));
      // A level is known 10 bars after its swing; one not ended by the bar last closed reaches to it.
      const sofar = lines.filter((l) => l.from.time + 600 <= last).map((l) => ({ ...l, to: { ...l.to, time: Math.min(l.to.time, last) } }));
      expect(LEVELS.lines!(bars.slice(0, k)), `lines over ${k} bars`).toEqual(sofar);
    }
    expect(live).toEqual(whole);
  });
});

// Each case: its bars, the break found (the bar indices of the mark, its swing and the bar it's known at) or none, and, where given, its lines.
type Case = { why: string; bars: Bar[]; hit?: { index: number; from: number; known: number }; lines?: [name: string, from: number, to: number, price: number][] };

const CASES: Case[] = [
  // Closes 88, 108 (the swing high, 108.5, known at 41), 98, then up: 109 at 52 is the first over it; 109 again at 56, after a dip.
  { why: 'the first close over the latest swing high breaks it, 11 bars after it is known, and the next close over it is no second break', bars: legs([12, -1], [20, 1], [10, -1], [11, 1], [2, -1], [4, 1]), hit: { index: 52, from: 31, known: 52 } },
  // The bar at 52 opens at 108 and closes at 108.5, its high 109.25.
  { why: 'a close equal to the level, its wick through it, is no break', bars: legs([12, -1], [20, 1], [10, -1], [10, 1], [1, 0.5], [8, -1]) },
  // The swing high at 47 (104.5), known at 57, replaces 31's (108.5): the close at 60 (105) breaks it, and the close at 64 (109) is over 31's.
  {
    why: 'a resistance replaced by a lower swing high before it broke is gone: the close over the new one breaks it, a later close over the old one nothing',
    bars: legs([12, -1], [20, 1], [10, -1], [6, 1], [6, -1], [14, 1]),
    hit: { index: 60, from: 47, known: 60 },
    lines: [
      ['Support', 11, 51, 87.5],
      ['Resistance', 31, 57, 108.5],
      ['Support', 41, 63, 97.5],
      ['Resistance', 47, 60, 104.5],
      ['Support', 53, 67, 97.5],
    ],
  },
  // The swing high at 52 (110), its close 108.5 on 31's level, is known at 62, which closes at 109: over 31's level, still judged
  // against it at the bar it is replaced at.
  {
    why: 'the bar the next swing high is known at is judged against the resistance it replaces',
    bars: legs([12, -1], [20, 1], [10, -1], [10, 1], whole(108, 110, 107.5, 108.5), [5, -1], [4, 1], whole(107.5, 109.5, 107, 109), [3, -1]),
    hit: { index: 62, from: 31, known: 62 },
  },
];

describe('breaks of support and resistance on reference bars', () => {
  for (const c of CASES) {
    it(`Resistance Break, and upside down Support Break: ${c.why}`, () => {
      expect(found(LEVELS, c.bars)).toEqual(c.hit ? [{ pattern: 'Resistance Break', ...c.hit }] : []);
      expect(found(LEVELS, flipped(c.bars))).toEqual(c.hit ? [{ pattern: 'Support Break', ...c.hit }] : []);
      if (c.lines) {
        const other = { Support: 'Resistance', Resistance: 'Support' } as const;
        expect(drawn(c.bars)).toEqual(c.lines.map(([name, from, to, price]) => ({ name, from, to, price, flat: true })));
        expect(drawn(flipped(c.bars))).toEqual(c.lines.map(([name, from, to, price]) => ({ name: other[name as keyof typeof other], from, to, price: 200 - price, flat: true })));
      }
    });
  }
});
