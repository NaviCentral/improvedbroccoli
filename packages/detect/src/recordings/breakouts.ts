/**
 * The hand-marked recording for squeezes and range breakouts (`recording.ts`): 369 one-minute bars, a warm-up of trending legs (Bollinger
 * BandWidth wide, ADX high), then two ranges at 125 to 127, each a squeeze broken out of: the first upward, the second downward. Each
 * break comes in two bars, a close through the band first, inside the box (a wick in the range stretched it), then a close through the
 * box. The look-alikes: band breaks with no squeeze, or after the squeeze's break; box breaks with ADX over 18, wicks through the box,
 * and closes beyond a box the close before was already beyond.
 *
 * How it is built: each leg's bar moves its close by its step from the open (the close before), its shadows half a point either side;
 * a range is zigzags of 2 bars up and 2 down, closes 125 to 127, BandWidth 2.245 over 20 of its bars; a few bars are given whole. The
 * values, worked out with the package's Bollinger bands and ADX as the legs were laid (BandWidth and the bands to three places, ADX to
 * two):
 *
 * - **The first squeeze**, 197: BandWidth 7.418 as the first range begins, under the warm-up's lowest of the 125 bars (7.543). Its
 *   break, 257: a close at 128 over the upper band (127.761), under the box's top (129, the wick at 243). The box broken at 259: a close
 *   at 130 over 129.5 (the high of 258), ADX 15.54; the box 239 to 258, 124.5 to 129.5.
 * - **The second squeeze**, 303: BandWidth 2.245, the first range's, again (within the 125 bars). Its break, 355: a close at 123 under
 *   the lower band (123.924), over the box's bottom (122.5, the wick at 342). The box broken at 356: a close at 122 under 122.5, ADX
 *   16.56; the box 336 to 355, 122.5 to 127.5.
 */
import type { Bar } from '../bar';
import type { Recording } from './recording';

/** 2026-01-01 00:00 UTC: the series' first bar. */
const T0 = 1_767_225_600;

function build(): Recording {
  const bars: Bar[] = [];
  const marks: { index: number; pattern: string; known?: number }[] = [];
  const nearMisses: { index: number; why: string; pattern?: string }[] = [];
  let close = 100;
  /** A bar given by its open, high, low and close less the close before; its index. */
  const rel = (open: number, high: number, low: number, c: number): number => {
    bars.push({ time: T0 + bars.length * 60, open: close + open, high: close + high, low: close + low, close: close + c, volume: 10 });
    close += c;
    return bars.length - 1;
  };
  /** `n` bars moving by `step` each; the index of the last. */
  const leg = (n: number, step: number): number => {
    for (let k = 0; k < n; k++) rel(0, Math.max(0, step) + 0.5, Math.min(0, step) - 0.5, step);
    return bars.length - 1;
  };
  /** `k` zigzags of 2 bars up and 2 down; the index of the last. */
  const range = (k: number): number => {
    for (let j = 0; j < k; j++) {
      leg(2, 1);
      leg(2, -1);
    }
    return bars.length - 1;
  };
  const mark = (index: number, pattern: string): void => void marks.push({ index, pattern });
  const miss = (index: number, pattern: string, why: string): void => void nearMisses.push({ index, pattern, why });

  // ---- The warm-up: trending legs, BandWidth 7.5 and over, ADX mostly over 18 ----
  leg(20, 1); // 19: 120
  leg(8, -1); // 27: 112
  leg(14, 1); // 41: 126
  leg(6, -1); // 47: 120
  const spike = leg(3, 3); // 50: 129
  miss(spike, 'Squeeze Breakout', 'a close over the upper band (129 over 128.606) with no squeeze before it');
  leg(15, -1); // 65: 114
  leg(10, 1); // 75: 124
  leg(5, -1); // 80: 119
  miss(leg(6, 1), 'Range Breakout', "a close over the box's top (125 over 124.5) with ADX at 19.19, over 18: a trend, not a range"); // 86
  leg(6, 1); // 92: 131
  leg(30, -1); // 122: 101
  leg(10, 1); // 132: 111
  leg(4, -1); // 136: 107
  leg(8, 1); // 144: 115
  leg(15, -1); // 159: 100

  // ---- The first range, and its squeeze broken upward ----
  leg(25, 1); // 184: 125
  range(3); // 196
  mark(rel(0, 1.5, -0.5, 1), 'Squeeze'); // 197, the fourth zigzag's first bar: BandWidth 7.418, the lowest of its 125 bars
  leg(1, 1);
  leg(2, -1); // 200: 125
  range(10); // 240: 125
  leg(2, 1); // 242: 127
  miss(rel(0, 2, -1.5, -1), 'Range Breakout', "a wick over the box's top (129 over 127.5), its close inside"); // 243: 126
  leg(1, -1); // 244: 125
  range(3); // 256: 125
  const up = rel(0, 3.5, -0.5, 3); // 257: 128, over the upper band, under the box's top (129)
  mark(up, 'Squeeze Breakout');
  miss(up, 'Range Breakout', "a close over the upper band (128), under the box's top (129)");
  miss(leg(1, 1), 'Squeeze Breakout', 'a second close over the upper band, the squeeze of 197 already broken'); // 258: 129
  mark(leg(1, 1), 'Range Breakout'); // 259: 130, over the box's top (129.5), ADX 15.54
  miss(leg(1, 1), 'Range Breakout', 'a second close over the box (131 over 130.5), the one before already over it'); // 260
  leg(10, 1); // 270: 141

  // ---- The second range, and its squeeze broken downward ----
  miss(leg(11, -1), 'Range Breakdown', "a close under the box's bottom (130 under 130.5) with ADX at 33.52: a trend, not a range"); // 281
  leg(5, -1); // 286: 125
  range(4); // 302
  mark(303, 'Squeeze'); // BandWidth 2.245, the first range's again
  range(9); // 338: 125
  leg(2, 1); // 340: 127
  leg(1, -1); // 341: 126
  miss(rel(0, 0.5, -3.5, -1), 'Range Breakdown', "a wick under the box's bottom (122.5 under 124.5), its close inside"); // 342: 125
  range(3); // 354: 125
  const down = rel(0, 0.5, -2.5, -2); // 355: 123, under the lower band, over the box's bottom (122.5)
  mark(down, 'Squeeze Breakdown');
  miss(down, 'Range Breakdown', "a close under the lower band (123), over the box's bottom (122.5)");
  mark(leg(1, -1), 'Range Breakdown'); // 356: 122, under the box's bottom (122.5), ADX 16.56
  miss(356, 'Squeeze Breakdown', 'a second close under the lower band, the squeeze of 303 already broken');
  miss(leg(1, -1), 'Range Breakdown', 'a second close under the box (121 under 121.5), the one before already under it, and ADX at 18.74'); // 357
  leg(11, -1); // 368: 110
  return { name: 'Squeezes and breakouts', interval: 1, bars, marks, nearMisses };
}

export const BREAKOUT_RECORDING: Recording = build();
