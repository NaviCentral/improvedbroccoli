/**
 * The hand-marked recording for support and resistance (`recording.ts`): 209 one-minute bars in legs up and down, with a break of each
 * side twice, levels replaced before they broke, and the look-alikes of a break: a close equal to the level, a wick through it with the
 * close back inside, a second close beyond a level already broken, and a close beyond a level replaced before it broke.
 *
 * How it is built, as the swing recording is: each leg's bar moves its close by 1 from the open (the close before), its shadows half a
 * point either side, so a top's high is its close plus a half and a bottom's low its close less a half; a few bars are given whole, for the
 * look-alikes. The swings, each known 10 bars after it: highs at 31 (108.5), 71 (117.5), 89 (115.5), 140 (120.5), 160 (120.5) and 198
 * (110.5); lows at 11 (87.5), 41 (97.5), 81 (106.5), 118 (97.5), 150 (109.5) and 184 (95.5). Each level's life, to the bar it ends at:
 *
 * - resistance 31 to its break at 59; 71 to 99, replaced by the lower 89; 89 to its break at 136; 140 to 170, replaced by 160; 160 to
 *   208, replaced by 198; 198 to 208, the last bar;
 * - support 11 to 51, replaced by 41; 41 to 91, replaced by the higher 81; 81 to its break at 106; 118 to 160, replaced by 150; 150 to its
 *   break at 171; 184 to 208.
 *
 * The series ends at its first open, 100.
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
  const mark = (index: number, pattern: string): void => void marks.push({ index, pattern, known: index });
  const miss = (index: number, pattern: string, why: string): void => void nearMisses.push({ index, pattern, why });

  // ---- The first levels; a resistance tested, then broken ----
  leg(12, -1); // 11: 87.5, the first support, known at 21
  leg(20, 1); // 31: 108.5, the first resistance, known at 41
  leg(10, -1); // 41: 97.5, support known at 51, replacing 11's
  leg(9, 1); // 50: 107
  miss(push(107, 108.5, 106.5, 108.5), 'Resistance Break', 'a close equal to the resistance (108.5), not above it'); // 51
  miss(push(108.5, 109.25, 107.5, 108), 'Resistance Break', 'a wick through the resistance, the close back under it'); // 52, under 59's high, so no swing
  leg(3, -1); // 55: 105, too short a dip to be a swing (the low at 45 is within its 10 bars before)
  mark(leg(4, 1), 'Resistance Break'); // 59: 109, the first close over 108.5
  leg(2, -1); // 61: 107, back under it
  miss(leg(2, 1), 'Resistance Break', 'a second close over a resistance already broken'); // 63: 109
  leg(8, 1); // 71: 117.5, the next resistance, known at 81

  // ---- A resistance replaced by a lower one; a support replaced by a higher one, tested, then broken ----
  leg(10, -1); // 81: 106.5, support known at 91, replacing 41's (97.5), never broken
  leg(8, 1); // 89: 115.5, resistance known at 99, replacing 71's (117.5), never broken
  leg(8, -1); // 97: 107
  miss(push(107, 107.5, 106.5, 106.5), 'Support Break', 'a close equal to the support (106.5), not under it'); // 98
  miss(push(106.5, 107.5, 105.75, 107), 'Support Break', 'a wick through the support, the close back over it'); // 99, over 106's low, so no swing
  leg(3, 1); // 102: 110, too short a rally to be a swing (the high at 92 is within its 10 bars before)
  mark(leg(4, -1), 'Support Break'); // 106: 106, the first close under 106.5
  leg(2, 1); // 108: 108, back over it
  miss(leg(2, -1), 'Support Break', 'a second close under a support already broken'); // 110: 106
  leg(8, -1); // 118: 97.5, the next support, known at 128

  // ---- A close over a resistance replaced before it broke ----
  const rise = leg(22, 1); // 140: 120.5, resistance known at 150
  mark(rise - 4, 'Resistance Break'); // 136: 116, the first close over 89's 115.5
  miss(rise - 2, 'Resistance Break', "a close (118) over 71's resistance (117.5), replaced by 89's before it broke, 89's already broken"); // 138

  // ---- A support replaced by a higher one; a close under it later ----
  leg(10, -1); // 150: 109.5, support known at 160, replacing 118's (97.5), never broken
  leg(10, 1); // 160: 120.5, resistance known at 170, replacing 140's at the same price, never broken
  const fall = leg(24, -1); // 184: 95.5, support known at 194
  mark(fall - 13, 'Support Break'); // 171: 109, the first close under 150's 109.5
  miss(fall - 1, 'Support Break', "a close (97) under 118's support (97.5), replaced by 150's before it broke, 150's already broken"); // 183

  // ---- Back to the first open ----
  leg(14, 1); // 198: 110.5, resistance known at 208, the last bar
  leg(10, -1); // 208: 100
  return { name: 'Support and resistance', interval: 1, bars, marks, nearMisses };
}

export const LEVEL_RECORDING: Recording = build();
