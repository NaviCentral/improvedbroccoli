/**
 * What the indicators and the detectors read (decision 55): bars in the chart's values, oldest first. A perp's are in the underlying's
 * terms and an event's in the side shown, as the chart draws them; a slot with no trade is no bar (the chart's blank slot), so the series
 * runs over the bars there are, as TradingView's does over a market's sessions.
 */

/** A bar: its open time in Unix seconds (strictly ascending along a series), its prices and its volume. */
export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Open interest at the bar's end, in contracts, where the market gives it (the Open Interest indicator's). */
  openInterest?: number;
  /** A perp's funding rate in percent: the last funding's at or before the bar's open (the Funding Rate indicator's). */
  funding?: number;
  /** A perp's premium index in percent at the bar's last minute held (the Premium Index indicator's). */
  premium?: number;
}

/** An indicator's output: one value per bar, at the bar's index, null where it has none (its first bars, before it has enough of them). */
export type Series = (number | null)[];
