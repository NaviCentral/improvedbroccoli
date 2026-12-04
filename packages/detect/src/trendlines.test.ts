/**
 * The trendline and channel detectors (decision 55; trendlines.ts): every break each claims, positive and negative, on reference bars
 * (legs up and down, each case upside down too) and on the hand-marked recording, with their lines; and the replay test, that a run over
 * the bars as they close finds what a run over the whole history finds, each break when its third close comes, and draws the lines the
 * bars so far show.
 */
import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import type { DetectorDef } from './detector';
import { TRENDLINE_RECORDING } from './recordings/trendlines';
import { flipped, found, legs, whole } from './test-support/legs';
import { CHANNELS, TRENDLINE_DETECTORS, TRENDLINES } from './trendlines';

/** Each line as the bar indices of its ends, with its name and its prices there, to 4 places. */
const drawn = (d: DetectorDef, bars: readonly Bar[]) => {
  const at = (t: number) => bars.findIndex((b) => b.time === t);
  const p = (x: number) => Math.round(x * 1e4) / 1e4;
  return d.lines!(bars).map((l) => [l.name, at(l.from.time), p(l.from.price), at(l.to.time), p(l.to.price)]);
};

describe('the hand-marked recording', () => {
  const { bars, marks, nearMisses } = TRENDLINE_RECORDING;

  it('each detector finds exactly the marks of its breaks, each from the line’s first swing, and none of the look-alikes', () => {
    expect(found(TRENDLINES, bars)).toEqual([
      { pattern: 'Rising Trendline Break', index: 112, from: 59, known: 114 },
      { pattern: 'Falling Trendline Break', index: 204, from: 135, known: 206 },
    ]);
    expect(found(CHANNELS, bars)).toEqual([
      { pattern: 'Channel Breakout', index: 74, from: 35, known: 76 },
      { pattern: 'Channel Breakdown', index: 112, from: 59, known: 114 },
      { pattern: 'Channel Breakdown', index: 175, from: 135, known: 177 },
    ]);
    const all = TRENDLINE_DETECTORS.flatMap((d) => found(d, bars)).map(({ pattern, index, known }) => ({ index, pattern, known }));
    const order = (a: { index: number; pattern: string }, b: { index: number; pattern: string }) => a.index - b.index || a.pattern.localeCompare(b.pattern);
    expect(all.sort(order)).toEqual([...marks].sort(order));
    const hits = TRENDLINE_DETECTORS.flatMap((d) => d.detect(bars));
    for (const n of nearMisses) expect(hits.filter((h) => h.time === bars[n.index]!.time && h.pattern.name === n.pattern), n.why).toEqual([]);
  });

  it("draws each line from its first swing to its break's third close, its replacement or the end of its time, as the notes give them", () => {
    expect(drawn(TRENDLINES, bars)).toEqual([
      ['Rising Trendline', 11, 87.5, 69, 97.1667],
      ['Rising Trendline', 35, 91.5, 99, 102.1667],
      ['Rising Trendline', 59, 95.5, 114, 113.8333],
      ['Falling Trendline', 101, 118.5, 169, 101.5],
      ['Falling Trendline', 135, 110, 206, 92.25],
    ]);
    expect(drawn(CHANNELS, bars)).toEqual([
      ['Channel Top', 11, 100.1667, 69, 109.8333],
      ['Channel Bottom', 11, 87.5, 69, 97.1667],
      ['Channel Top', 35, 104.1667, 76, 111],
      ['Channel Bottom', 35, 91.5, 76, 98.3333],
      ['Channel Top', 59, 109.8333, 114, 128.1667],
      ['Channel Bottom', 59, 95.5, 114, 113.8333],
      ['Channel Top', 101, 118.5, 169, 101.5],
      ['Channel Bottom', 101, 105, 169, 88],
      ['Channel Top', 135, 110, 177, 99.5],
      ['Channel Bottom', 135, 97.75, 177, 87.25],
    ]);
    for (const d of TRENDLINE_DETECTORS) {
      for (const l of d.lines!(bars)) expect(l.direction, l.name).toBe(l.name === 'Falling Trendline' || l.name === 'Channel Top' ? 'bearish' : 'bullish');
    }
  });

  it('is 210 bars long', () => {
    expect(bars.length).toBe(210);
  });
});

describe('the replay (171a)', () => {
  it('finds, bar by bar as they close, what the run over the whole history finds, and draws the lines known so far to the bar last closed', () => {
    const { bars } = TRENDLINE_RECORDING;
    for (const d of TRENDLINE_DETECTORS) {
      const whole = d.detect(bars);
      const lines = d.lines!(bars);
      const live: typeof whole = [];
      const knownAt = new Map(lines.map((l) => [l, 0]));
      for (let k = 1; k <= bars.length; k++) {
        const last = bars[k - 1]!.time;
        const known = d.detect(bars.slice(0, k));
        expect(known, `${d.name} over ${k} bars`).toEqual(whole.filter((h) => h.knownAt <= last));
        live.push(...known.filter((h) => h.knownAt === last));
        // Each line of the whole run, once known, is drawn so far to the bar last closed, or to its end if that came first. (A line
        // whose run of closes beyond it began at its last counting bar would reach a bar past it while the run went on, and come back
        // if the run stopped short: this recording has none.)
        const sofar = d.lines!(bars.slice(0, k));
        for (const l of sofar) {
          const same = lines.find((w) => w.name === l.name && w.from.time === l.from.time)!;
          expect(same, `${d.name}: a line over ${k} bars`).toBeDefined();
          expect(l.to.time, `${d.name}: ${l.name} from ${l.from.time} over ${k} bars`).toBe(Math.min(same.to.time, last));
          knownAt.set(same, knownAt.get(same) || k);
        }
      }
      expect(live, d.name).toEqual(whole);
      expect([...knownAt.values()].every((k) => k > 0), `${d.name}: every line drawn`).toBe(true);
    }
  });
});

// Each case: its bars, and the break each detector finds (the bar indices of the mark, the line's first swing and the bar it's known
// at), none where it isn't given; upside down, the same with the other side's names.
type Found = { index: number; from: number; known: number };
type ChannelBreak = 'Channel Breakout' | 'Channel Breakdown';
type Case = { why: string; bars: Bar[]; trendline?: Found; channel?: Found & { pattern: ChannelBreak } };
const MIRROR: Record<ChannelBreak, ChannelBreak> = { 'Channel Breakout': 'Channel Breakdown', 'Channel Breakdown': 'Channel Breakout' };

const CASES: Case[] = [
  // Lows at 11 (87.5) and 35 (91.5): the line rises 1/6 a bar; the channel's top through the high at 25 touches the high at 49. The
  // fall from 49 closes under the line at 60 (95 under 95 2/3), 61 and 62.
  {
    why: "three closes under a rising line break it, marked at the first and known at the third, and its channel's bottom",
    bars: legs([12, -1], [14, 1], [10, -1], [14, 1], [20, -1]),
    trendline: { index: 60, from: 11, known: 62 },
    channel: { pattern: 'Channel Breakdown', index: 60, from: 11, known: 62 },
  },
  // The same fall stops at 61, two closes under the line; 62 closes back over it (96.5 over 96).
  { why: 'two closes under it, the third back over it, are no break', bars: legs([12, -1], [14, 1], [10, -1], [14, 1], [12, -1], whole(94, 97, 93.5, 96.5), [10, 1]) },
  // The bars after the low at 11 hold at 88.5 while the line to the low at 34 (94) rises over them: it is closed through before it is
  // known, so the fall from 48, which would break it at 57, finds nothing.
  {
    why: 'a line closed through between its swings is no line, and three closes through it later no break',
    bars: legs([12, -1], whole(88, 89, 87.5, 88.5), ...Array.from({ length: 4 }, () => whole(88.5, 89, 88, 88.5)), [12, 1], [6, -1], [14, 1], [20, -1]),
  },
  // The rising line through 11 and 35 counts until 83, twice its base after 35; the rally from 35 closes over the channel's top at 50
  // (107 over 106 2/3), 51 and 52; the fall from 75 closes under the line only from 105.
  {
    why: "three closes over a rising channel's top break it upward; its line, having run twice its base, is no longer broken by the fall",
    bars: legs([12, -1], [14, 1], [10, -1], [40, 1], [33, -1]),
    channel: { pattern: 'Channel Breakout', index: 50, from: 11, known: 52 },
  },
  // The low at 55 (99.5), known at 65, replaces the line through 11 and 35 with a steeper one through 35 and 55 (0.4 a bar): the fall
  // from 63 closes under the new line at 67 (104 under 104.3), and would have closed under the old one only from 74.
  {
    why: 'a line replaced by the next swing of its side counts no more: the break is the new line’s, from its first swing',
    bars: legs([12, -1], [14, 1], [10, -1], [14, 1], [6, -1], [8, 1], [24, -1]),
    trendline: { index: 67, from: 35, known: 69 },
    channel: { pattern: 'Channel Breakdown', index: 67, from: 35, known: 69 },
  },
  // Case A with the bar after the low at 35 closing at 91.6, under the line (91 2/3), its low and the next bar's no lower than 35's:
  // the line, closed through before its second swing is known, doesn't count, so the fall from 49, closing under it from 59, finds
  // nothing.
  {
    why: 'a close through the line after its second swing, before that swing is known, is no line either',
    bars: legs([12, -1], [14, 1], [10, -1], whole(92, 92.5, 91.5, 91.6), whole(91.6, 93.1, 91.5, 92.6), [12, 1], [20, -1]),
  },
  // Lows at 11 and 35 on the line, then 59 (95.7) just over it, known at 69: the line through 11 and 35 is judged at 69 still, and
  // the drop to 96.5 there, under it (97 1/6), and the two closes after break it; the line through 35 and 59, steeper, is closed
  // through at 69 before it counts.
  {
    why: 'the bar the next swing of its side is known at is judged against the line it replaces',
    bars: legs([12, -1], [14, 1], [10, -1], [14, 1], [9, -1], whole(97, 97.5, 95.7, 96.2), [9, 1], whole(105.2, 105.7, 96, 96.5), [2, -1]),
    trendline: { index: 69, from: 11, known: 71 },
    channel: { pattern: 'Channel Breakdown', index: 69, from: 11, known: 71 },
  },
];

describe('trendline and channel breaks on reference bars', () => {
  for (const c of CASES) {
    it(`Rising Trendline Break and the channels' breaks, and upside down their mirrors: ${c.why}`, () => {
      expect(found(TRENDLINES, c.bars)).toEqual(c.trendline ? [{ pattern: 'Rising Trendline Break', ...c.trendline }] : []);
      expect(found(TRENDLINES, flipped(c.bars))).toEqual(c.trendline ? [{ pattern: 'Falling Trendline Break', ...c.trendline }] : []);
      expect(found(CHANNELS, c.bars)).toEqual(c.channel ? [c.channel] : []);
      expect(found(CHANNELS, flipped(c.bars))).toEqual(c.channel ? [{ ...c.channel, pattern: MIRROR[c.channel.pattern] }] : []);
    });
  }

  it('draws a broken line and its channel to the third close, and nothing for a line closed through before it is known', () => {
    expect(drawn(TRENDLINES, CASES[0]!.bars)).toEqual([['Rising Trendline', 11, 87.5, 62, 96]]);
    expect(drawn(CHANNELS, CASES[0]!.bars)).toEqual([
      ['Channel Top', 11, 100.1667, 62, 108.6667],
      ['Channel Bottom', 11, 87.5, 62, 96],
    ]);
    expect(drawn(TRENDLINES, flipped(CASES[0]!.bars))).toEqual([['Falling Trendline', 11, 112.5, 62, 104]]);
    expect(drawn(TRENDLINES, CASES[2]!.bars)).toEqual([]);
    expect(drawn(CHANNELS, CASES[2]!.bars)).toEqual([]);
  });

  // Highs at 10 (21) and 95 (10): the line falls 11/85 a bar, and 21 - 11/85 * 85 comes out as 9.999999999999998. Bar 95 closes at its
  // high, on the line; the closes at 12 from 116 are over it (7 2/7).
  it("takes a close at the second swing's own high as on the line, though the line's arithmetic lands an ulp under it", () => {
    const bar = (high: number, close: number) => whole(close, high, close - 0.5, close);
    const bars = legs(
      ...Array.from({ length: 10 }, (_, k) => bar(11 + k, 10.5 + k)),
      bar(21, 20),
      ...Array.from({ length: 74 }, (_, k) => bar(19.9 - (k * 10.9) / 73, 19.4 - (k * 10.9) / 73)),
      ...Array.from({ length: 10 }, () => bar(9, 8.5)),
      bar(10, 10),
      ...Array.from({ length: 20 }, () => bar(7.2, 7)),
      ...Array.from({ length: 3 }, () => bar(12.5, 12)),
    );
    expect(found(TRENDLINES, bars)).toEqual([{ pattern: 'Falling Trendline Break', index: 116, from: 10, known: 118 }]);
  });
});
