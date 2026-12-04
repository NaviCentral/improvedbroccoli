/**
 * What a detector is (decision 55; docs/plan.md, "The detection phase, in detail", step 3): it reads closed bars and returns its hits. A
 * hit is decided on closed bars and never taken back (171a): it uses only the bars up to the one it became known at (`knownAt`), so a run
 * over the bars as they close, one at a time, finds the same hits as a run over the whole history, each when its `knownAt` bar closes.
 * The bar still forming is never given to a detector. A pattern proven only by later bars (a swing point, in step 4) is known at the bar
 * that proves it and marks the bar where it formed (`time`). A detector may also draw lines while it is shown (step 5's levels): drawings
 * of what the bars show so far, not hits, so the last one may reach on as bars close.
 */
import type { Bar } from './bar';

export type Direction = 'bullish' | 'bearish' | 'neutral';

/** A pattern a detector finds: its name ("Bullish Engulfing"), the short label marked on the chart ("BE") and its direction. */
export interface PatternSpec {
  name: string;
  label: string;
  direction: Direction;
}

/** A pattern found. */
export interface Hit {
  pattern: PatternSpec;
  /** The open time of the bar it marks: its last bar. */
  time: number;
  /** The open time of its first bar (a three-bar star's starts two bars before `time`). */
  from: number;
  /** The open time of the closed bar it became known at: `time` for a candlestick pattern, a later bar for one later bars prove. */
  knownAt: number;
}

/** A line a shown detector draws, from one bar to another (their open times), at a price at each end; `name` says what it is ("Resistance"). */
export interface DetectorLine {
  name: string;
  /** Its colour: a support's is the bullish one, a resistance's the bearish one. */
  direction: Direction;
  from: { time: number; price: number };
  to: { time: number; price: number };
}

export interface DetectorDef {
  kind: string;
  /** Its name in the Detections section ("Engulfing"). */
  name: string;
  /** Its family, the section's heading ("Candlestick patterns"). */
  family: string;
  /** What it finds, each pattern once. */
  patterns: readonly PatternSpec[];
  /** Every hit over `bars` (closed bars, oldest first), in the order of their `knownAt`, then their `time`. */
  detect(bars: readonly Bar[]): Hit[];
  /** The lines it draws over `bars` while it is shown, if it draws any. */
  lines?(bars: readonly Bar[]): DetectorLine[];
}
