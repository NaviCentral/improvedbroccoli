/**
 * A hand-marked recording for the candlestick patterns (decision 55, 172a): a synthetic series of 1-minute bars, built bar by bar around
 * each pattern the candlestick detectors claim, with look-alikes that must find nothing, and its marks written as it was built, before the
 * detectors were run on it. The simulated Kalshi serves it as a perp, for the owner's checkpoints and the gate's replay.
 *
 * How it is built: between the patterns, plain bars move by 2 a bar, each opening at the close before, with a shadow of 1 either side; such
 * a bar has no pattern's shape (its shadows rule out a hammer's and a shooting star's, its body a doji's, the same colour as the bar before
 * rules out an engulfing, and no gap rules out a star), except right after a pattern's small body of the other colour, where a plain bar
 * has an engulfing's shape against the trend: those are listed as look-alikes. The prices are halves and quarters, exact in binary. The first 50 bars fall, so the
 * 50-bar trend (the candlestick rules' "SMA50") is down by the first bullish pattern; 60 rising bars make it up for the bearish ones.
 */
import type { Bar } from '../bar';

export interface Recording {
  name: string;
  /** Minutes a bar. */
  interval: number;
  /** Oldest first, a bar a minute. */
  bars: readonly Bar[];
  /** The patterns marked by hand: the bar each marks (its last bar), by index, and the pattern's name. */
  marks: readonly { index: number; pattern: string }[];
  /** The look-alikes, which find nothing: the bar, by index, and what makes it not the pattern. */
  nearMisses: readonly { index: number; why: string }[];
}

/** 2026-01-01 00:00 UTC: the series' first bar (the simulated Kalshi moves it to its own times). */
const T0 = 1_767_225_600;

function build(): Recording {
  const bars: Bar[] = [];
  const marks: { index: number; pattern: string }[] = [];
  const nearMisses: { index: number; why: string }[] = [];
  let close = 300;
  const bar = (open: number, high: number, low: number, c: number): number => {
    bars.push({ time: T0 + bars.length * 60, open, high, low, close: c, volume: 10 });
    close = c;
    return bars.length - 1;
  };
  const trend = (n: number, dir: 1 | -1): void => {
    for (let k = 0; k < n; k++) {
      const o = close;
      const c = o + 2 * dir;
      bar(o, Math.max(o, c) + 1, Math.min(o, c) - 1, c);
    }
  };
  const mark = (index: number, pattern: string): void => void marks.push({ index, pattern });
  const miss = (index: number, why: string): void => void nearMisses.push({ index, why });

  // ---- A down trend: the bullish patterns ----
  trend(55, -1); // 300 down to 190
  bar(190, 190.5, 188.5, 189); // a small black body
  mark(bar(188.5, 191.5, 188, 191), 'Bullish Engulfing'); // a long white body opening under it and closing over it
  trend(5, -1);
  mark(bar(181, 181.5, 179, 181.5), 'Hammer'); // a small body at the top, a lower shadow four times it, no upper shadow
  miss(bars.length, "a bearish engulfing's shape in a down trend (the plain bar after the hammer's small white body)");
  trend(3, -1);
  miss(bar(175.5, 176.5, 173.5, 176), "a hammer's shape with an upper shadow as long as its body");
  miss(bars.length, "a bearish engulfing's shape in a down trend");
  trend(3, -1);
  mark(bar(170, 172.5, 170, 170.5), 'Inverted Hammer'); // a small body at the bottom, an upper shadow four times it, no lower shadow
  miss(bars.length, "a bearish engulfing's shape in a down trend");
  trend(3, -1);
  bar(164.5, 165, 159, 159.5); // a long black body
  bar(158, 158.5, 157, 157.5); // a small body gapping under it
  mark(bar(158.5, 163, 158, 162.5), 'Morning Star'); // a long white body over the first's middle, gapping over the small one
  trend(3, -1);
  bar(156.5, 157, 151, 151.5);
  bar(151.5, 152, 150.5, 151);
  miss(bar(151.5, 156, 151, 155.5), "a morning star's three bodies with no gap either side of the small one");

  // ---- An up trend: the bearish patterns, and an engulfing in the wrong trend ----
  trend(60, 1); // 155.5 up to 275.5
  bar(275.5, 277, 275, 276.5); // a small white body
  mark(bar(277, 277.5, 274, 274.5), 'Bearish Engulfing');
  trend(3, 1);
  mark(bar(280.5, 283, 280, 280), 'Shooting Star');
  miss(bars.length, "a bullish engulfing's shape in an up trend (the plain bar after the shooting star's small black body)");
  trend(3, 1);
  mark(bar(286, 286.5, 284, 286.5), 'Hanging Man'); // the hammer's shape in an up trend
  bar(287.5, 288, 286.5, 287);
  miss(bar(286.5, 290, 286, 289.5), "a bullish engulfing's shape in an up trend");
  trend(3, 1);
  bar(295.5, 301, 295, 300.5); // a long white body
  bar(301.5, 302.5, 301, 302); // a small body gapping over it
  mark(bar(301, 301.5, 296.5, 297), 'Evening Star');
  trend(3, 1);

  // ---- The doji family, which needs no trend ----
  mark(bar(303, 304, 302, 303), 'Doji'); // no body, equal shadows
  trend(2, 1);
  mark(bar(307, 307, 305, 307), 'Dragonfly Doji'); // no body, no upper shadow
  trend(2, 1);
  mark(bar(311, 313, 311, 311), 'Gravestone Doji'); // no body, no lower shadow
  trend(2, 1);
  miss(bar(315, 316, 314, 315.25), "a body an eighth of the range, over a doji's 5%");
  miss(bar(315.25, 318.25, 314.75, 315.25), "a doji's body with one shadow six times the other, neither of them none");
  trend(5, 1);

  return { name: 'Candlestick patterns', interval: 1, bars, marks, nearMisses };
}

export const CANDLESTICK_RECORDING: Recording = build();
