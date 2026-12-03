/**
 * The candlestick detectors (decision 55; TradingView's built-in pattern definitions, candlesticks.ts): every pattern each claims, positive
 * and negative, on reference bars (each case a trend's context and the pattern's bars, and the same with one rule broken) and on the
 * hand-marked recording; and the replay test, that a run over the bars as they close finds what a run over the whole history finds.
 */
import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import { CANDLESTICK_DETECTORS, DOJIS, ENGULFING, HAMMERS, SHOOTING_STARS, STARS } from './candlesticks';
import type { DetectorDef } from './detector';
import { CANDLESTICK_RECORDING } from './recordings/candlesticks';

type Ohlc = [open: number, high: number, low: number, close: number];

/** 55 plain bars falling (or rising) by 2 from `from`, each with a shadow of 1 either side, then the case's bars; times a minute apart. */
function series(dir: 1 | -1, from: number, tail: readonly Ohlc[]): Bar[] {
  const out: Bar[] = [];
  let close = from;
  const push = ([open, high, low, c]: Ohlc) => {
    out.push({ time: 60 * (out.length + 1), open, high, low, close: c, volume: 1 });
    close = c;
  };
  for (let k = 0; k < 55; k++) push([close, Math.max(close, close + 2 * dir) + 1, Math.min(close, close + 2 * dir) - 1, close + 2 * dir]);
  for (const b of tail) push(b);
  return out;
}

/** The names of the hits at the last bar. */
const lastHits = (d: DetectorDef, bars: readonly Bar[]): string[] => d.detect(bars).filter((h) => h.time === bars[bars.length - 1]!.time).map((h) => h.pattern.name);

// Each case: its detector, the trend's direction and start, the pattern's bars, the pattern expected, and the same bars with one rule broken.
const DOWN = { dir: -1 as const, from: 300 }; // ends at 190
const UP = { dir: 1 as const, from: 150 }; // ends at 260
const CASES: { pattern: string; d: DetectorDef; trend: typeof DOWN | typeof UP; bars: Ohlc[]; broken: { why: string; bars: Ohlc[] } }[] = [
  {
    pattern: 'Bullish Engulfing', d: ENGULFING, trend: DOWN,
    bars: [[190, 190.5, 188.5, 189], [188.5, 191.5, 188, 191]],
    broken: { why: "its close short of the first body's open", bars: [[190, 190.5, 188.5, 189], [187, 190, 186.5, 189.5]] },
  },
  {
    pattern: 'Bearish Engulfing', d: ENGULFING, trend: UP,
    bars: [[260, 261.5, 259.5, 261], [261.5, 262, 258.5, 259]],
    broken: { why: 'the first body long, not small', bars: [[260, 263.5, 259.5, 263], [263.5, 264, 258.5, 259]] },
  },
  {
    pattern: 'Hammer', d: HAMMERS, trend: DOWN,
    bars: [[190, 190.5, 188, 190.5]],
    broken: { why: 'its lower shadow under twice its body (0.75 against 0.5)', bars: [[190, 190.5, 189.25, 190.5]] },
  },
  {
    pattern: 'Hanging Man', d: HAMMERS, trend: UP,
    bars: [[260, 260.5, 258, 260.5]],
    broken: { why: 'an upper shadow', bars: [[260, 261, 258, 260.5]] },
  },
  {
    pattern: 'Shooting Star', d: SHOOTING_STARS, trend: UP,
    bars: [[260.5, 263, 260, 260]],
    broken: { why: 'a lower shadow', bars: [[260.5, 263, 259.5, 260]] },
  },
  {
    pattern: 'Inverted Hammer', d: SHOOTING_STARS, trend: DOWN,
    bars: [[190, 192.5, 190, 190.5]],
    broken: { why: 'its body not small (as long as the bars before)', bars: [[190, 196, 190, 192]] },
  },
  {
    pattern: 'Doji', d: DOJIS, trend: UP,
    bars: [[260, 261, 259, 260]],
    broken: { why: 'its body over 5% of its range', bars: [[260, 261, 259, 260.25]] },
  },
  {
    pattern: 'Dragonfly Doji', d: DOJIS, trend: DOWN,
    bars: [[190, 190, 188, 190]],
    broken: { why: 'no range at all', bars: [[190, 190, 190, 190]] },
  },
  {
    pattern: 'Gravestone Doji', d: DOJIS, trend: UP,
    bars: [[260, 262, 260, 260]],
    broken: { why: 'its body over 5% of its range', bars: [[260, 262, 260, 260.25]] },
  },
  {
    pattern: 'Morning Star', d: STARS, trend: DOWN,
    bars: [[190, 190.5, 184.5, 185], [183.5, 184, 182.5, 183], [184, 188.5, 183.5, 188]],
    broken: { why: 'the third body short of the first body\'s middle', bars: [[190, 190.5, 184.5, 185], [183.5, 184, 182.5, 183], [184, 187, 183.5, 187]] },
  },
  {
    pattern: 'Evening Star', d: STARS, trend: UP,
    bars: [[260, 265.5, 259.5, 265], [266, 267, 265.5, 266.5], [265.5, 266, 261, 261.5]],
    broken: { why: 'the third body closing under the first body', bars: [[260, 265.5, 259.5, 265], [266, 267, 265.5, 266.5], [265.5, 266, 259, 259.5]] },
  },
];

describe('the candlestick patterns on reference bars', () => {
  it('cover every pattern the candlestick detectors claim', () => {
    expect(CASES.map((c) => c.pattern).sort()).toEqual(CANDLESTICK_DETECTORS.flatMap((d) => d.patterns.map((p) => p.name)).sort());
  });

  for (const c of CASES) {
    it(`${c.pattern}: found at its last bar; not with ${c.broken.why}`, () => {
      expect(lastHits(c.d, series(c.trend.dir, c.trend.from, c.bars))).toEqual([c.pattern]);
      expect(lastHits(c.d, series(c.trend.dir, c.trend.from, c.broken.bars))).toEqual([]);
    });
  }

  it("a shooting star's upper shadow under twice its body (0.75 against 0.5) is none", () => {
    expect(lastHits(SHOOTING_STARS, series(1, 150, [[260.5, 261.25, 260, 260]]))).toEqual([]);
  });

  // The patterns that need a trend, in the other one: each bullish pattern in an up trend, each bearish one in a down trend.
  const TRENDED = CASES.filter((c) => c.d !== DOJIS);
  it('need their trend: every pattern that needs one finds nothing in the other', () => {
    for (const c of TRENDED) {
      const shift = c.trend === DOWN ? 70 : -70;
      const other = c.trend === DOWN ? UP : DOWN;
      const bars = series(other.dir, other.from, c.bars.map(([o, h, l, x]) => [o + shift, h + shift, l + shift, x + shift] as Ohlc));
      expect(lastHits(c.d, bars), c.pattern).not.toContain(c.pattern);
    }
  });

  it('find nothing before the trend has its 50 bars, except the doji family, which needs none', () => {
    for (const c of TRENDED) expect(lastHits(c.d, series(c.trend.dir, c.trend.from, c.bars).slice(20)), c.pattern).toEqual([]);
    expect(lastHits(DOJIS, series(-1, 300, [[190, 190, 188, 190]]).slice(20))).toEqual(['Dragonfly Doji']);
  });
});

describe('the hand-marked recording', () => {
  const { bars, marks, nearMisses } = CANDLESTICK_RECORDING;
  const all = CANDLESTICK_DETECTORS.flatMap((d) => d.detect(bars));

  it('each detector finds exactly the marks of its patterns, each known at its own bar', () => {
    for (const d of CANDLESTICK_DETECTORS) {
      const names = new Set(d.patterns.map((p) => p.name));
      const expected = marks.filter((m) => names.has(m.pattern)).map((m) => ({ time: bars[m.index]!.time, pattern: m.pattern }));
      expect(
        d.detect(bars).map((h) => ({ time: h.time, pattern: h.pattern.name })),
        d.name,
      ).toEqual(expected);
    }
    for (const h of all) expect(h.knownAt).toBe(h.time);
  });

  it('every pattern is marked in it, and its look-alikes find nothing', () => {
    expect(new Set(marks.map((m) => m.pattern))).toEqual(new Set(CANDLESTICK_DETECTORS.flatMap((d) => d.patterns.map((p) => p.name))));
    for (const n of nearMisses) expect(all.filter((h) => h.time === bars[n.index]!.time), n.why).toEqual([]);
  });

  it('a three-bar star starts two bars before its mark, an engulfing one bar before', () => {
    const star = STARS.detect(bars)[0]!;
    expect((star.time - star.from) / 60).toBe(2);
    const engulfing = ENGULFING.detect(bars)[0]!;
    expect((engulfing.time - engulfing.from) / 60).toBe(1);
  });
});

describe('the replay (171a)', () => {
  it('finds, bar by bar as they close, what the run over the whole history finds, each hit when its bar closes', () => {
    const { bars } = CANDLESTICK_RECORDING;
    for (const d of CANDLESTICK_DETECTORS) {
      const whole = d.detect(bars);
      const live: typeof whole = [];
      for (let k = 1; k <= bars.length; k++) {
        const known = d.detect(bars.slice(0, k));
        // A run over the first k bars finds no hit the whole run doesn't, and takes none back.
        expect(known, `${d.name} over ${k} bars`).toEqual(whole.filter((h) => h.knownAt <= bars[k - 1]!.time));
        live.push(...known.filter((h) => h.knownAt === bars[k - 1]!.time));
      }
      expect(live, d.name).toEqual(whole);
    }
  });
});
