/**
 * The probability chart's first view, and the check a frame after it. Pure, so it is tested in Node.
 *
 * Fitting is showing every point: when the chart gets a new set of markets, its view is fitted to the whole of it (`fitContent`).
 * Lightweight Charts applies a fit on its next animation frame, against the points it holds then, and keeps that view (its bar spacing
 * and its distance from the newest point) when more points arrive later. A pop-out window can also have been given its real size only
 * by then. So a frame after a fit, the points the chart holds are compared with those the fit was made on, and if they changed in
 * between (fewer, more, or shifted on either side), the fit is made again on what the chart holds now. It is made again at most
 * `MAX_REFITS` times in a row, so points that change every frame cannot keep it going. (The chart's own check for a change of width
 * is in `ProbabilityChart.tsx`.)
 */

/** What a fit was made on: how many points the chart held, and the time of the first and the newest. */
export interface FitBasis {
  count: number;
  first: number | undefined;
  last: number | undefined;
}

export const fitBasis = (points: readonly { time: number }[]): FitBasis => ({ count: points.length, first: points[0]?.time, last: points.at(-1)?.time });

/** How many times in a row a fit is made again because the points changed before it was applied. */
export const MAX_REFITS = 3;

/**
 * A frame after a fit: whether to make it again, because the points the chart holds now are not those the fit was made on (fewer, or
 * more on either side, which moves the points the range was counted on). `refits` is how many times it was made again already. A chart
 * that holds nothing is not fitted again.
 */
export function refitAfterFrame(fittedOn: FitBasis, holds: FitBasis, refits: number): boolean {
  if (refits >= MAX_REFITS || holds.count === 0) return false;
  return holds.count !== fittedOn.count || holds.first !== fittedOn.first || holds.last !== fittedOn.last;
}
