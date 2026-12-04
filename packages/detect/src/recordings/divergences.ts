/**
 * The hand-marked recording for divergences (`recording.ts`): 230 one-minute bars in legs, a bearish and a bullish divergence with RSI
 * and with MACD, then their look-alikes: hidden divergences, highs and lows the oscillators confirm, and for RSI an equal high and an
 * equal low. Its first 136 bars are the divergence drill's (`drills.ts`).
 *
 * How it is built, as the trendline recording is: each leg's bar moves its close by its step from the open (the close before), its
 * shadows half a point either side, so a top's high is its close and half and the next bar's the same. The oscillators' pivots, each
 * known 5 bars after it (RSI to two places; the MACD line, 12 and 26, to two; each with the bar's high or low), worked out with the
 * package's RSI and MACD as the legs were laid:
 *
 * - RSI's pivot highs: 45 (91.90, 126.5), 63 (76.55, 128.5), 97 (50.89, 110.5), 115 (58.13, 108.5), 143 (71.87, 108.5), 159 (83.13,
 *   122.5), 181 (69.97, 120.5), 197 (66.40, 120.5), 215; its lows: 19, 53, 89 (11.15, 101.5), 107 (24.25, 99.5), 129 (20.60, 93.5), 149
 *   (46.07, 101.5), 171 (42.83, 109.5), 185, 207 (35.24, 109.5), 223 (35.48, 109.5).
 * - MACD's pivot highs: 45 (4.72, 126.5), 64 (2.65, 128.5), 101 (-1.70, 107.5), 118 (-0.47, 106.5), 145 (1.43, 107.5), 161 (4.73,
 *   121.5), 181, 199, 217; its lows: 57, 90 (-4.56, 101.5), 108 (-2.61, 99.5), 130 (-2.90, 93.5), 150 (0.74, 101.5), 174 (0.69, 111.5),
 *   189, 209.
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
  /** `n` bars moving by `step` each; the index of the last. */
  const leg = (n: number, step: number): number => {
    for (let k = 0; k < n; k++) {
      const open = close;
      close += step;
      bars.push({ time: T0 + bars.length * 60, open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume: 10 });
    }
    return bars.length - 1;
  };
  /** A divergence, marked at its later pivot and known 5 bars after it. */
  const mark = (index: number, pattern: string): void => void marks.push({ index, pattern, known: index + 5 });
  const miss = (index: number, pattern: string, why: string): void => void nearMisses.push({ index, pattern, why });

  // ---- The divergences: a higher high on a weaker rally, then a lower low on a weaker fall ----
  leg(10, 1); // 9: 110
  leg(10, -1); // 19: 100
  leg(26, 1); // 45: 126, a long rally: RSI 91.90, MACD 4.72
  leg(8, -1); // 53: 118
  const top = leg(10, 1); // 63: 128, a higher high (128.5 over 126.5) on a shorter rally
  mark(top, 'RSI Bearish Divergence'); // RSI 76.55 under 91.90
  mark(top + 1, 'MACD Bearish Divergence'); // 64, the bar after, its high 128.5 too: MACD 2.65 under 4.72
  leg(26, -1); // 89: 102, a long fall: RSI 11.15, MACD at 90 -4.56
  leg(8, 1); // 97: 110
  const low = leg(10, -1); // 107: 100, a lower low (99.5 under 101.5) on a shorter fall
  mark(low, 'RSI Bullish Divergence'); // RSI 24.25 over 11.15
  mark(low + 1, 'MACD Bullish Divergence'); // 108, its low 99.5 too: MACD -2.61 over -4.56
  const lowerHigh = leg(8, 1); // 115: 108
  miss(lowerHigh, 'RSI Bearish Divergence', 'a lower high (108.5 under 110.5) with a higher RSI high (58.13 over 50.89): a hidden divergence');
  miss(lowerHigh + 3, 'MACD Bearish Divergence', 'a lower high (106.5 under 107.5) with a higher MACD high (-0.47 over -1.70): a hidden divergence'); // 118
  const lowerLow = leg(14, -1); // 129: 94
  miss(lowerLow, 'RSI Bullish Divergence', 'a lower low (93.5 under 99.5) with a lower RSI low (20.60 under 24.25)');
  miss(lowerLow + 1, 'MACD Bullish Divergence', 'a lower low (93.5 under 99.5) with a lower MACD low (-2.90 under -2.61)'); // 130
  leg(6, 1); // 135: 100, the drill's last bar

  // ---- The look-alikes: a higher high on a steeper rally, a higher low on a sharper fall, an equal high and an equal low ----
  leg(8, 1); // 143: 108
  leg(6, -1); // 149: 102
  const higherHigh = leg(10, 2); // 159: 122
  miss(higherHigh, 'RSI Bearish Divergence', 'a higher high (122.5 over 108.5) with a higher RSI high (83.13 over 71.87)');
  miss(higherHigh + 2, 'MACD Bearish Divergence', 'a higher high (121.5 over 107.5) with a higher MACD high (4.73 over 1.43)'); // 161
  const higherLow = leg(12, -1); // 171: 110
  miss(higherLow, 'RSI Bullish Divergence', 'a higher low (109.5 over 101.5) with a lower RSI low (42.83 under 46.07): a hidden divergence');
  miss(higherLow + 3, 'MACD Bullish Divergence', 'a higher low (111.5 over 101.5) with a lower MACD low (0.69 under 0.74): a hidden divergence'); // 174
  leg(10, 1); // 181: 120
  leg(4, -3); // 185: 108
  miss(leg(12, 1), 'RSI Bearish Divergence', 'an equal high (120.5) with a lower RSI high (66.40 under 69.97)'); // 197: 120
  leg(10, -1); // 207: 110
  leg(8, 1); // 215: 118
  miss(leg(8, -1), 'RSI Bullish Divergence', 'an equal low (109.5) with a higher RSI low (35.48 over 35.24)'); // 223: 110
  leg(6, 1); // 229: 116
  return { name: 'Divergences', interval: 1, bars, marks, nearMisses };
}

export const DIVERGENCE_RECORDING: Recording = build();
