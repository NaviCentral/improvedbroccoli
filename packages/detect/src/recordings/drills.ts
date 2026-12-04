/**
 * The drills (`recording.ts`): short hand-marked loops of 1-minute bars that the simulated Kalshi replays as its recorded perps, so the
 * owner sees every pattern fire within minutes of the app starting, and again every loop (the owner, 2026-12-03: "there's no reason to
 * make them many minutes long if we're just testing alerting fires"). Each ends at its first open, so its loops join, and its marks are
 * what its detectors find in one loop once the loops before it are history (a mark's `known` past the loop's last bar is in the next).
 * They have no look-alikes: the hand-marked recordings (`candlesticks.ts`, `swings.ts`) are what the detectors are tested on.
 */
import type { Bar } from '../bar';
import { DIVERGENCE_RECORDING } from './divergences';
import type { Recording } from './recording';

/** 2026-01-01 00:00 UTC: a drill's first bar (the simulated Kalshi moves it to its own times). */
const T0 = 1_767_225_600;

/** A drill's builder: bars from `start`, and the marks. */
function builder(start: number) {
  const bars: Bar[] = [];
  const marks: { index: number; pattern: string; known: number }[] = [];
  let close = start;
  /** A bar given by its open, high, low and close less the close before it; its index. */
  const rel = (open: number, high: number, low: number, c: number): number => {
    bars.push({ time: T0 + bars.length * 60, open: close + open, high: close + high, low: close + low, close: close + c, volume: 10 });
    close += c;
    return bars.length - 1;
  };
  return { bars, marks, rel, close: () => close };
}

/**
 * The candlestick drill: 73 bars from 200, each of the 11 patterns once a loop. Plain bars move by 2, each opening at the close before,
 * with a shadow of 1 either side; the pattern bars are the hand-marked recording's, by their shapes. A fall of 14 bars puts the close
 * under its 50-bar average for the bullish patterns, a rise of 13 over it for the bearish ones; the dojis need no trend.
 */
function candlestickDrill(): Recording {
  const { bars, marks, rel, close } = builder(200);
  const trend = (n: number, dir: 1 | -1): void => {
    for (let k = 0; k < n; k++) rel(0, dir > 0 ? 3 : 1, dir > 0 ? -1 : -3, 2 * dir);
  };
  const mark = (index: number, pattern: string): void => void marks.push({ index, pattern, known: index });

  trend(14, -1);
  rel(0, 0.5, -1.5, -1); // a small black body
  mark(rel(-0.5, 2.5, -1, 2), 'Bullish Engulfing'); // a long white body opening under it and closing over it
  trend(5, -1);
  mark(rel(0, 0.5, -2, 0.5), 'Hammer'); // a small body at the top, a lower shadow four times it, no upper shadow
  trend(3, -1);
  mark(rel(0, 2.5, 0, 0.5), 'Inverted Hammer'); // a small body at the bottom, an upper shadow four times it, no lower shadow
  trend(3, -1);
  rel(0, 0.5, -5.5, -5); // a long black body
  rel(-1.5, -1, -2.5, -2); // a small body gapping under it
  mark(rel(1, 5.5, 0.5, 5), 'Morning Star'); // a long white body over the first's middle, gapping over the small one
  trend(3, -1);

  trend(13, 1);
  rel(0, 1.5, -0.5, 1); // a small white body
  mark(rel(0.5, 1, -2.5, -2), 'Bearish Engulfing');
  trend(3, 1);
  mark(rel(0, 3, -1, -1), 'Shooting Star'); // a small body at the bottom, an upper shadow four times it, no lower shadow
  trend(3, 1);
  mark(rel(0, 0.5, -2, 0.5), 'Hanging Man'); // the hammer's shape in an up trend
  trend(3, 1);
  rel(0, 5.5, -0.5, 5); // a long white body
  rel(1, 2, 0.5, 1.5); // a small body gapping over it
  mark(rel(-1, -0.5, -5.5, -5), 'Evening Star');
  trend(3, 1);

  mark(rel(0, 1, -1, 0), 'Doji'); // no body, equal shadows
  trend(1, 1);
  mark(rel(0, 0, -2, 0), 'Dragonfly Doji'); // no body, no upper shadow
  trend(1, 1);
  mark(rel(0, 2, 0, 0), 'Gravestone Doji'); // no body, no lower shadow
  trend(1, 1);
  if (close() !== 200) throw new Error('the candlestick drill does not end at its first open');
  return { name: 'Candlestick drill', interval: 1, bars, marks, nearMisses: [] };
}

/**
 * The swing drill: 188 bars from 100 in 16 legs of 10 to 14 bars, a head and shoulders, an inverse one, a double top and a double bottom
 * a loop, each swing point a turn, known 10 bars after it. Each bar moves its close by 1, its shadows half a point either side (an ATR
 * of 2, as the swing recording's): shoulders and tops are equal, heads 3 over their shoulders, valleys and armpits 10 or more deep, and
 * each pattern's break is the close 11 bars after its last peak. The same legs break a resistance three times a loop and a support three
 * times (`levels.ts`): each the first close beyond the latest swing high, or low, known. And they break two falling trendlines and two
 * rising ones a loop, each with its channel (`trendlines.ts`): three closes in a row beyond the line.
 */
function swingDrill(): Recording {
  const { bars, marks, rel } = builder(100);
  /** `n` bars moving by `dir` each, the last a swing point labelled `label`; its index. */
  const leg = (n: number, dir: 1 | -1, label: string): number => {
    for (let k = 0; k < n; k++) rel(0, (dir > 0 ? 1 : 0) + 0.5, (dir > 0 ? 0 : -1) - 0.5, dir);
    const turn = bars.length - 1;
    marks.push({ index: turn, pattern: label, known: turn + 10 });
    return turn;
  };
  const pattern = (index: number, name: string): void => void marks.push({ index, pattern: name, known: index + 11 });

  leg(14, 1, 'Higher High'); // 13: 114.5, the left shoulder, over the double bottom's peak (110.5) in the loop before
  leg(10, -1, 'Higher Low'); // 23: 103.5, the left armpit
  leg(13, 1, 'Higher High'); // 36: 117.5, the head
  leg(13, -1, 'Equal Low'); // 49: 103.5, the right armpit
  pattern(leg(10, 1, 'Lower High'), 'Head and Shoulders'); // 59: 114.5, the right shoulder; the close at 70 (103) breaks the neckline
  leg(14, -1, 'Lower Low'); // 73: 99.5, the inverse's left shoulder
  leg(10, 1, 'Lower High'); // 83: 110.5
  leg(13, -1, 'Lower Low'); // 96: 96.5, the head
  leg(13, 1, 'Equal High'); // 109: 110.5
  pattern(leg(10, -1, 'Higher Low'), 'Inverse Head and Shoulders'); // 119: 99.5; the close at 130 (111) breaks the neckline
  leg(14, 1, 'Higher High'); // 133: 114.5, the first top
  leg(10, -1, 'Higher Low'); // 143: 103.5, the valley
  pattern(leg(10, 1, 'Equal High'), 'Double Top'); // 153: 114.5; the close at 164 (103) is under the valley
  leg(14, -1, 'Lower Low'); // 167: 99.5, the first bottom
  leg(10, 1, 'Lower High'); // 177: 110.5, the peak
  pattern(leg(10, -1, 'Equal Low'), 'Double Bottom'); // 187: 99.5; the close at 198, the next loop's 10 (111), is over the peak
  // The resistances broken: the loop before's 177 (110.5) at 10, 13 (114.5) at 34, 109 (110.5) at 130; 36, 59, 83, 133 and 153 are
  // replaced unbroken. The supports broken: 49 (103.5) at 70, 73 (99.5) at 94, 143 (103.5) at 164; the rest replaced unbroken.
  for (const index of [10, 34, 130]) marks.push({ index, pattern: 'Resistance Break', known: index });
  for (const index of [70, 94, 164]) marks.push({ index, pattern: 'Support Break', known: index });
  // The falling lines broken: the loop before's 153 and 177 (1/6 a bar) at 7, over 107.5; 59 and 83 (1/6 a bar) at 106, over 106 2/3;
  // 36 and 59 is replaced at 93 unbroken. The rising ones: the loop before's 187 and 23 (1/6 a bar) at 46, under 107 1/3; 119 and 143
  // (1/6 a bar) at 161, under 106.5; 96 and 119 is replaced at 153 unbroken. Each channel breaks with its line, on the same side.
  for (const index of [7, 106]) marks.push({ index, pattern: 'Falling Trendline Break', known: index + 2 }, { index, pattern: 'Channel Breakout', known: index + 2 });
  for (const index of [46, 161]) marks.push({ index, pattern: 'Rising Trendline Break', known: index + 2 }, { index, pattern: 'Channel Breakdown', known: index + 2 });
  return { name: 'Swing drill', interval: 1, bars, marks, nearMisses: [] };
}

/**
 * The divergence drill: the divergence recording's first 136 bars, from 100 back to 100 (`divergences.ts`), with its marks: a bearish
 * and a bullish divergence with RSI and with MACD a loop. The loops before move the oscillators' values a little and add pivots before
 * the first marked, and change none of the marks.
 */
function divergenceDrill(): Recording {
  const n = 136;
  return { name: 'Divergence drill', interval: 1, bars: DIVERGENCE_RECORDING.bars.slice(0, n), marks: DIVERGENCE_RECORDING.marks.filter((m) => m.index < n), nearMisses: [] };
}

/**
 * The breakout drill: 192 bars from 100, a range at 125 to 127 after a rise and another after a fall, each a squeeze broken out of
 * (`breakouts.ts`), upward the first, through the band and the box's top at once, downward the second. Each bar moves its close by its
 * step, its shadows half a point either side; a range is 14 zigzags of 2 bars up and 2 down, long enough for ADX to fall under 18
 * after the moves into it. The two ranges are alike, so each squeeze's BandWidth ties the other's within the 125 bars, and each loop's
 * squeezes are found again in the next.
 */
function breakoutDrill(): Recording {
  const { bars, marks, rel, close } = builder(100);
  const leg = (n: number, step: number): void => {
    for (let k = 0; k < n; k++) rel(0, Math.max(0, step) + 0.5, Math.min(0, step) - 0.5, step);
  };
  const range = (): void => {
    for (let j = 0; j < 14; j++) {
      leg(2, 1);
      leg(2, -1);
    }
  };
  leg(25, 1); // 24: 125
  range(); // 25 to 80; its squeeze at 43, its BandWidth back at the loop before's second range's
  leg(5, 2); // 85: 135; 82 closes at 129, over the upper band and the box's top (127.5), ADX about 12
  leg(10, 1); // 95: 145
  leg(20, -1); // 115: 125
  range(); // 116 to 171; its squeeze at 132
  leg(5, -2); // 176: 115; 172 closes at 123, under the lower band and the box's bottom (124.5), ADX about 11
  leg(15, -1); // 191: 100
  const found = [[43, 'Squeeze'], [82, 'Squeeze Breakout'], [82, 'Range Breakout'], [132, 'Squeeze'], [172, 'Squeeze Breakdown'], [172, 'Range Breakdown']] as const;
  for (const [index, pattern] of found) marks.push({ index, pattern, known: index });
  if (close() !== 100) throw new Error('the breakout drill does not end at its first open');
  return { name: 'Breakout drill', interval: 1, bars, marks, nearMisses: [] };
}

export const CANDLESTICK_DRILL: Recording = candlestickDrill();
export const SWING_DRILL: Recording = swingDrill();
export const DIVERGENCE_DRILL: Recording = divergenceDrill();
export const BREAKOUT_DRILL: Recording = breakoutDrill();
