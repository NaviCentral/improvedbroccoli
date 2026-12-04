/**
 * The hand-marked recording for trendlines and channels (`recording.ts`): 210 one-minute bars, an up trend and a down trend in regular
 * legs, each channel touched at its swings, then broken: the up trend's channel upward by a longer rally, its trendline downward after a
 * close or two under it and back; the down trend's channel downward by a longer fall, its trendline upward the same way.
 *
 * How it is built, as the swing recording is: each leg's bar moves its close by 1 from the open (the close before), its shadows half a
 * point either side; a few bars are given whole, for the look-alikes. The swings, each known 10 bars after it:
 *
 * - the up trend: lows at 11 (87.5), 35 (91.5), 59 (95.5) on one line rising 1/6 a bar, then 89 (105.5); highs at 25, 49, 79 and 101,
 *   each higher. The rising lines through 11 and 35, and 35 and 59, are the same line; their channels' tops pass through the highs at 25
 *   and 49. The line through 59 and 89 rises 1/3 a bar, its channel's top through the high at 79.
 * - the down trend: highs at 101 (118.5), 135 (110), 159 (104) on one line falling 1/4 a bar; lows at 125, 150 and 184, each lower.
 *   The channel through 101 and 135 has its bottom through the low at 125, the one through 135 and 159 through the low at 150.
 *
 * Each line's life, to the bar it ends at: rising 11–35 to 69, replaced; 35–59 to 99, replaced, its channel broken out at 74; 59–89 and
 * its channel broken at 112 (known 114); falling 101–135 to 169, replaced; 135–159 broken at 204 (known 206), its channel at 175 (known
 * 177).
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
  const push = (open: number, high: number, low: number, c: number): number => {
    bars.push({ time: T0 + bars.length * 60, open, high, low, close: c, volume: 10 });
    close = c;
    return bars.length - 1;
  };
  /** `n` bars moving by `dir` each; the index of the last. */
  const leg = (n: number, dir: 1 | -1): number => {
    for (let k = 0; k < n; k++) push(close, Math.max(close, close + dir) + 0.5, Math.min(close, close + dir) - 0.5, close + dir);
    return bars.length - 1;
  };
  /** A break, marked at its first close beyond the line and known at its third. */
  const mark = (index: number, pattern: string): void => void marks.push({ index, pattern, known: index + 2 });
  const miss = (index: number, pattern: string, why: string): void => void nearMisses.push({ index, pattern, why });

  // ---- The up trend: lows rising 4 every 24 bars, on one line, and highs on one parallel ----
  leg(12, -1); // 11: 87.5
  leg(14, 1); // 25: 102.5, the channel's top
  leg(10, -1); // 35: 91.5; the rising line through 11 and 35 counts from 46, its channel's top 12 2/3 over it
  miss(leg(14, 1), 'Channel Breakout', "the high on the channel's top (106.5), its close under it"); // 49
  miss(leg(10, -1), 'Rising Trendline Break', 'the low on the rising line (95.5), its close over it'); // 59: the line through 35 and 59 is the same
  const rally = leg(20, 1); // 79: 116.5, a longer rally
  miss(rally - 6, 'Channel Breakout', "the high on the channel's top (110.5), its close under it"); // 73
  mark(rally - 5, 'Channel Breakout'); // 74: 111, over the top (110 2/3), and 112 and 113 after it
  leg(10, -1); // 89: 105.5; the line through 59 and 89 rises 1/3 a bar from 95.5; its channel's top through 79, 14 1/3 over it
  leg(12, 1); // 101: 118.5, the top
  leg(7, -1); // 108: 111
  miss(bars.length - 1, 'Rising Trendline Break', 'a close under the rising line (111 5/6), and the next, the third back over it');
  miss(bars.length - 1, 'Channel Breakdown', "a close under the channel's bottom, and the next, the third back over it");
  leg(1, -1); // 109: 110
  push(110, 113.5, 109.5, 113); // 110: back over the line (112.5)
  miss(push(113, 114, 111.5, 113.5), 'Rising Trendline Break', 'a wick under the rising line (112 5/6), its close over it'); // 111
  mark(leg(1, -1), 'Rising Trendline Break'); // 112: 112.5, under the line (113 1/6), and 111.5 and 110.5 after it
  mark(bars.length - 1, 'Channel Breakdown');
  leg(2, -1); // 114: 110.5

  // ---- The down trend: highs falling 6 every 24 bars, on one line; the lows on parallels under it ----
  leg(11, -1); // 125: 99, the first channel's bottom
  leg(10, 1); // 135: 110; the falling line through 101 and 135 counts from 146, its channel's bottom 13.5 under it
  leg(15, -1); // 150: 94, the second channel's bottom, 12.25 under the line
  miss(leg(9, 1), 'Falling Trendline Break', 'the high on the falling line (104), its close under it'); // 159: the line through 135 and 159 is the same
  const fall = leg(25, -1); // 184: 78, a longer fall
  mark(fall - 9, 'Channel Breakdown'); // 175: 87.5, under the bottom (87.75), and 86.5 and 85.5 after it
  leg(17, 1); // 201: 95.5
  miss(bars.length - 2, 'Falling Trendline Break', 'a close over the falling line (93.75), and the next, the third back under it'); // 200
  push(95.5, 96, 92.25, 92.75); // 202: back under the line (93.25)
  miss(push(92.75, 94.5, 91.75, 92.25), 'Falling Trendline Break', 'a wick over the falling line (93), its close under it'); // 203
  mark(leg(1, 1), 'Falling Trendline Break'); // 204: 93.25, over the line (92.75), and 94.25 and 95.25 after it
  leg(5, 1); // 209: 98.25
  return { name: 'Trendlines and channels', interval: 1, bars, marks, nearMisses };
}

export const TRENDLINE_RECORDING: Recording = build();
