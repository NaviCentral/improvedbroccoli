/**
 * The bid and the ask with the trades (docs/plan.md, "The chart, read-only, in detail", step 2). Pure, so it is tested in Node.
 *
 * The grid's points (`bar-grid.ts`) carry each bar's closing bid and ask in the view's terms, an empty side absent (lesson 3). This turns
 * them into the points of two line series, one for the bid and one for the ask:
 *
 * - **One point per grid point,** at the candle's own time (lesson 1), so the lines and the candles share the time axis.
 * - **A quiet slot carries the line on** (the chart phase, 2026-11-27): a slot with no bar (lesson 2) takes each side's close from the last
 *   bar before it, as screen.md's lesson 2 notes a line carries the last price forward and as the event history's mids are drawn.
 *   Kalshi serves a 1-minute bar only for a minute with activity (196 of 1,440 for a liquid market), so without it the lines would hardly
 *   draw. The candles and the volume still leave a quiet slot blank.
 * - **An empty side in a bar, and every slot before the first bar, is whitespace** (a time with no `value`), and so is a quiet slot after
 *   a bar whose side was empty: never a price at 0 or 100%, never a quote carried over an empty book.
 * - **A gap is a gap.** Lightweight Charts joins a line's values across whitespace, drawing each segment in the colour of the point it
 *   leaves; a value whose next point has none on that side is therefore `gapAfter`, and the view draws the segment leaving it in no colour,
 *   so the line stops at the gap and starts again after it. A lone value between two gaps has no segment, so it draws nothing.
 *
 * The carry is the same however the points are read: `quoteLine` makes a whole line in one pass, and `quotePointAt` one point (the
 * views' tail updates, and the perp chart's), looking back to the last bar only when it isn't called for the point after the one before.
 */
import type { ChartPoint } from './bar-grid';

export type QuoteSide = 'bid' | 'ask';

/** A line's point: `value` (percent of the view) absent for whitespace. */
export interface QuotePoint {
  time: number;
  value?: number;
  /** The next point has no value on this side: the segment leaving this one is not drawn. */
  gapAfter?: true;
}

/** A slot with no bar: nothing traded or quoted in it, and not a bar's point marked as one (`bar`). */
export const isQuietSlot = (p: ChartPoint): boolean => p.candle === undefined && p.volume === 0 && p.bid === undefined && p.ask === undefined && p.bar !== true;

/** The side's value at `points[i]` given the value at `i - 1` (`before`): its own in a bar, the one before in a quiet slot. */
const stepped = (p: ChartPoint, side: QuoteSide, before: number | undefined): number | undefined => (isQuietSlot(p) ? before : p[side]);

/** The last value worked out by `quotePointAt`, by side: a point asked for right after it needs no look back. Only a cache. */
const last: Record<QuoteSide, { points: readonly ChartPoint[]; i: number; value: number | undefined } | undefined> = { bid: undefined, ask: undefined };

/** The side's value at index `i`: its own in a bar, else the last bar's before it (none before any bar). */
function valueAt(points: readonly ChartPoint[], i: number, side: QuoteSide): number | undefined {
  const p = points[i]!;
  const memo = last[side];
  let value: number | undefined;
  if (!isQuietSlot(p)) value = p[side];
  else if (memo && memo.points === points && (memo.i === i - 1 || memo.i === i)) value = memo.value;
  else {
    let j = i - 1;
    while (j >= 0 && isQuietSlot(points[j]!)) j--;
    value = j >= 0 ? points[j]![side] : undefined;
  }
  last[side] = { points, i, value };
  return value;
}

/** The point of a side whose value is `value`, given the next grid point (if any). */
function quotePoint(time: number, value: number | undefined, next: ChartPoint | undefined, side: QuoteSide): QuotePoint {
  if (value === undefined) return { time };
  return next !== undefined && stepped(next, side, value) === undefined ? { time, value, gapAfter: true } : { time, value };
}

/** The line point of the side at index `i` of the points (which must exist). */
export function quotePointAt(points: readonly ChartPoint[], i: number, side: QuoteSide): QuotePoint {
  return quotePoint(points[i]!.time, valueAt(points, i, side), points[i + 1], side);
}

/** The side's line, one point per grid point. */
export function quoteLine(points: readonly ChartPoint[], side: QuoteSide): QuotePoint[] {
  const out: QuotePoint[] = [];
  let value: number | undefined;
  for (let i = 0; i < points.length; i++) {
    value = stepped(points[i]!, side, value);
    out.push(quotePoint(points[i]!.time, value, points[i + 1], side));
  }
  return out;
}
