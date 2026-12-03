/**
 * A hand-marked recording (decision 55, 172a): a synthetic series of bars, built bar by bar around the patterns its detectors claim, with
 * look-alikes that must not be found, its marks written as it was built, before the detectors were run on it. The simulated Kalshi serves
 * each as a perp, for the owner's checkpoints and the gate's replay.
 */
import type { Bar } from '../bar';

export interface Recording {
  name: string;
  /** Minutes a bar. */
  interval: number;
  /** Oldest first, a bar a minute. */
  bars: readonly Bar[];
  /**
   * The patterns marked by hand: the bar each marks (its last bar), by index, and the pattern's name; `known`, the bar it becomes known
   * at, when later bars prove it (absent: its own bar).
   */
  marks: readonly { index: number; pattern: string; known?: number }[];
  /** The look-alikes: the bar, by index, and what makes it not the pattern; `pattern`, the one it looks like (absent: nothing is found at the bar). */
  nearMisses: readonly { index: number; why: string; pattern?: string }[];
}
