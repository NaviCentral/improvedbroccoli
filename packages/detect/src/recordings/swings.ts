/**
 * The hand-marked recording for swing structure (`recording.ts`): 480 one-minute bars, eight hours, in legs up and down, with each swing
 * point labelled, a double top and bottom, a head and shoulders and an inverse one, and look-alikes of them.
 *
 * How it is built: each bar moves its close by 1 from the open (the close before), its shadows half a point either side, so every true
 * range is 2 and the 14-bar ATR is 2 throughout: the swing rules' 1 ATR is 2 and their 3 ATRs 6. Every leg is at least 10 bars, so each
 * turn is a swing point, at the leg's last bar (the next bar's high, or low, equals it, and the first of equals is the swing), known 10
 * bars later; no other bar is one. A top's high is its close plus a half, a bottom's low its close less a half. No two swings in a row
 * differ by exactly 2, the edge of "alike". The series ends at its first open, 100, so the simulated Kalshi's cycles join.
 */
import type { Bar } from '../bar';
import type { Recording } from './recording';

/** 2026-01-01 00:00 UTC: the series' first bar (the simulated Kalshi moves it to its own times). */
const T0 = 1_767_225_600;

function build(): Recording {
  const bars: Bar[] = [];
  const marks: { index: number; pattern: string; known?: number }[] = [];
  const nearMisses: { index: number; why: string; pattern?: string }[] = [];
  let close = 100;
  /** `n` bars moving by `dir` each; the index of the last, the turn. */
  const leg = (n: number, dir: 1 | -1): number => {
    for (let k = 0; k < n; k++) {
      const o = close;
      close = o + dir;
      bars.push({ time: T0 + bars.length * 60, open: o, high: Math.max(o, close) + 0.5, low: Math.min(o, close) - 0.5, close, volume: 10 });
    }
    return bars.length - 1;
  };
  /** A swing point at `index`, known 10 bars later. */
  const swing = (index: number, pattern: string): number => {
    marks.push({ index, pattern, known: index + 10 });
    return index;
  };
  const mark = (index: number, pattern: string, known: number): void => void marks.push({ index, pattern, known });
  const miss = (index: number, pattern: string, why: string): void => void nearMisses.push({ index, pattern, why });

  // ---- The first swings, and a double top ----
  swing(leg(12, -1), 'Swing Low'); // 11: 87.5, the first
  swing(leg(20, 1), 'Swing High'); // 31: 108.5, the first
  swing(leg(11, -1), 'Higher Low'); // 42: 96.5, the rise into the double top starts here, under its valley
  swing(leg(14, 1), 'Higher High'); // 56: 111.5, the first top
  swing(leg(10, -1), 'Higher Low'); // 66: 100.5, the valley, 11 under the tops
  const top2 = swing(leg(10, 1), 'Equal High'); // 76: 111.5
  swing(leg(16, -1), 'Lower Low'); // 92: 94.5; the close at 87 (100) is the first under the valley, 11 bars after the second top
  mark(top2, 'Double Top', 87);

  // ---- A head and shoulders ----
  swing(leg(12, 1), 'Lower High'); // 104: 107.5
  swing(leg(15, -1), 'Lower Low'); // 119: 91.5, the rise into the pattern starts under both armpits
  swing(leg(21, 1), 'Higher High'); // 140: 113.5, the left shoulder
  swing(leg(10, -1), 'Higher Low'); // 150: 102.5, the left armpit
  swing(leg(15, 1), 'Higher High'); // 165: 118.5, the head, 5 over the shoulders and 16 over the armpits
  const rightPit = swing(leg(15, -1), 'Equal Low'); // 180: 102.5, the right armpit: the neckline is flat
  const rightShoulder = swing(leg(10, 1), 'Lower High'); // 190: 113.5, the right shoulder, 25 bars from the head as the left
  swing(leg(16, -1), 'Lower Low'); // 206: 96.5; the close at 201 (102) is the first under the neckline
  mark(rightShoulder, 'Head and Shoulders', 201);
  miss(rightPit, 'Double Bottom', 'two equal lows (the armpits) under a deep peak, but the fall into the first came from a swing high under that peak, and no close goes over it');

  // ---- A double bottom, right after: the fall into it came from the right shoulder (113.5), over its peak ----
  swing(leg(13, 1), 'Lower High'); // 219: 110.5, the peak between the bottoms, 14 over them
  const bottom2 = swing(leg(13, -1), 'Equal Low'); // 232: 96.5, as the low at 206
  swing(leg(16, 1), 'Higher High'); // 248: 113.5; the close at 246 (111) is the first over the peak, 14 bars after the second bottom
  mark(bottom2, 'Double Bottom', 246);

  // ---- An inverse head and shoulders: the fall into it comes from 113.5, over both armpits ----
  swing(leg(20, -1), 'Lower Low'); // 268: 92.5, the left shoulder
  swing(leg(10, 1), 'Lower High'); // 278: 103.5, the left armpit
  swing(leg(15, -1), 'Lower Low'); // 293: 87.5, the head, 5 under the shoulders and 16 under the armpits
  const highPit = swing(leg(15, 1), 'Equal High'); // 308: 103.5, the right armpit: the neckline is flat
  const shoulder = swing(leg(10, -1), 'Higher Low'); // 318: 92.5, the right shoulder
  swing(leg(16, 1), 'Higher High'); // 334: 109.5; the close at 329 (104) is the first over the neckline
  mark(shoulder, 'Inverse Head and Shoulders', 329);
  miss(highPit, 'Double Top', 'two equal highs (the armpits) over a deep low, but the rise into the first came from a swing low over that low, and no close goes under it');

  // ---- A head and shoulders with its shoulders 3 apart, over 1 ATR ----
  swing(leg(12, -1), 'Higher Low'); // 346: 96.5
  swing(leg(16, 1), 'Higher High'); // 362: 113.5, the left shoulder
  swing(leg(10, -1), 'Higher Low'); // 372: 102.5
  swing(leg(17, 1), 'Higher High'); // 389: 120.5, the head
  const pit = swing(leg(17, -1), 'Equal Low'); // 406: 102.5
  const uneven = swing(leg(13, 1), 'Lower High'); // 419: 116.5, the right shoulder, 3 over the left; the close at 433 (102) breaks the neckline
  miss(uneven, 'Head and Shoulders', 'its shoulders 3 apart, more than 1 ATR (2), though the neckline breaks');
  miss(pit, 'Double Bottom', 'two equal lows (the armpits) under a deep peak, but the fall into the first came from a swing high under that peak, and no close goes over it');

  // ---- Back to the start ----
  swing(leg(16, -1), 'Lower Low'); // 435: 99.5
  swing(leg(22, 1), 'Higher High'); // 457: 122.5
  leg(22, -1); // 479: 100, the last bar; no swing in the recording

  return { name: 'Swing structure', interval: 1, bars, marks, nearMisses };
}

export const SWING_RECORDING: Recording = build();
