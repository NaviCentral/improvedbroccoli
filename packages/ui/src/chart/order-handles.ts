/**
 * The handles on the owner's lines on the event chart (docs/plan.md, "Orders from the chart (events), in detail", step 6; fluffyfiesta's decision 29
 * point 2): where a press lands, and the boxes it lands on. The hit-testing is pure, so it is tested in Node; `OrderHandles` only draws
 * what it decides, and `CandleChart.tsx` turns a hit into an action.
 *
 * - **A line is grabbed** within `HANDLE_TOL_PX` of its y, the nearest one winning (`hitLine`). Any line can be grabbed, its orders placed
 *   elsewhere and the position included: whether a drag may move it is the caller's rule (fluffyfiesta's decision 29 point 2: refused for a merged line,
 *   a stale account view, an order placed elsewhere), not this module's. **Armed, a press in reach of a line grabs it** (`lineGrab`), the
 *   nearest line of own orders first, and is never a click, so it never places a new order beside a line. The reach is 8 px each side, wide
 *   enough to grab a line drawn 2 px thick without aiming at it (the owner's note on the gate's run, 2026-11-29: at 4 px a line was hard to
 *   grab, and a press that missed it was a click). **The cursor says what a press would do** (`hoverCursor`): a hand over a box, up and down
 *   arrows over a line a drag may move (one own order, the account view fresh), and not-allowed where a press acts on none or a drag would be
 *   refused (overlapping boxes, or armed near a line it can't move: the position, an order placed elsewhere, a line merging several orders, or
 *   any line while the account view is stale). The cursor follows the pointer's moves; the press is always judged against the lines as they are.
 * - **A line of the owner's own orders has a cancel ✕** (it cancels them all, armed or not); **the position has a Close box only while
 *   One-click is armed** (the chart's Close works only then); **a line of orders placed elsewhere has none** (improvedbroccoli holds no key
 *   for them: they are cancelled on Kalshi's site). Each box is `HANDLE_SIZE_PX` square, centred on its line's y, its left side 2 px in
 *   from the pane's left edge (the library draws each price line's label at the right edge, over anything there).
 * - **A press inside two or more boxes acts on none** (`overlap`, whatever their kinds), and the chart notes it. The boxes of two lines
 *   within `HANDLE_SIZE_PX` of each other overlap, and the draw paints later lines over earlier ones, so the box on top need not be the
 *   one a nearest-line rule picks: `ownerLines` puts the position before an order at its price, and an order's ✕ drawn over the Close
 *   would have sent the Close. Only boxes that are shown count (the Close only while armed, none for lines placed elsewhere).
 * - **A line off the pane** (`toY` answers null) is neither grabbed nor has a box, so nothing out of sight can be hit.
 */
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, PrimitiveHoveredItem, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import { canvasColors, type CanvasColors } from '../theme/theme';
import type { OwnerLine } from './owner-lines';

/** A line is grabbed within this many pixels of its y. */
export const HANDLE_TOL_PX = 8;
/** The side of a handle's box, in CSS pixels. */
export const HANDLE_SIZE_PX = 14;
/** The gap between a box's left side and the pane's left edge. */
const HANDLE_INSET_PX = 2;
/** The ✕'s inset from its box's sides. */
const CROSS_INSET_PX = 4;

/** What a press on the handles hits: one line's cancel or Close, or `overlap` when it is inside two or more boxes (it acts on none). */
export type HandleTarget = { kind: 'cancel' | 'close'; lineKey: string } | { kind: 'overlap' };

/** The handle a line has, or null: a cancel for a line of own orders, the Close for the position while armed, none for the rest. */
function handleOf(line: OwnerLine, armed: boolean): 'cancel' | 'close' | null {
  if (line.tone === 'position') return armed ? 'close' : null;
  return !line.elsewhere && line.orderKeys.length > 0 ? 'cancel' : null;
}

/**
 * The pane's x span of every box: its left side `HANDLE_INSET_PX` in from the left edge. Not at the right edge: the library draws each price line's
 * label there, on top of the primitives, so a box there would sit under the label. `plotWidth` is kept so a caller passes the pane as it is.
 */
function boxSpan(_plotWidth: number): { left: number; right: number } {
  const left = HANDLE_INSET_PX;
  return { left, right: left + HANDLE_SIZE_PX };
}

/** The line nearest `y` within `tolPx`, or null. `toY` maps a line's view percent to a y pixel, null when it is off the pane. Ties: the first in `lines`. */
export function hitLine(y: number, lines: readonly OwnerLine[], toY: (price: number) => number | null, tolPx: number = HANDLE_TOL_PX): OwnerLine | null {
  let best: OwnerLine | null = null;
  let bestDistance = Infinity;
  for (const line of lines) {
    const ly = toY(line.price);
    if (ly === null) continue;
    const d = Math.abs(y - ly);
    // A NaN anywhere fails both tests, so it grabs nothing.
    if (d <= tolPx && d < bestDistance) {
      best = line;
      bestDistance = d;
    }
  }
  return best;
}

/** What an armed press at `y` grabs: the nearest line of own orders in reach (`movable`), else the nearest line in reach (held, moving nothing). */
export interface LineGrab {
  line: OwnerLine;
  movable: boolean;
}

/**
 * The line a press at `y` grabs, or null: none unless `armed` (unarmed, every press off a box is a click). The nearest line of own orders within
 * `HANDLE_TOL_PX` is grabbed to be dragged (one that merges several is refused at release, by chart-intent's `many-orders`); with none, the nearest
 * line in reach (placed elsewhere, or the position) is held, so its release past the slop is reported and refused (`not-own`), moving nothing.
 */
export function lineGrab(y: number, lines: readonly OwnerLine[], toY: (price: number) => number | null, armed: boolean): LineGrab | null {
  if (armed !== true) return null;
  const near = hitLine(y, lines, toY);
  if (near === null) return null;
  const own = hitLine(
    y,
    lines.filter((l) => l.orderKeys.length > 0),
    toY,
  );
  return own !== null ? { line: own, movable: true } : { line: near, movable: false };
}

/** What the pointer is over, for the library's hit test: an id (`cancel:<lineKey>`, `close:position`, `overlap` or `line:<lineKey>`) and its cursor. */
export interface HandleHover {
  id: string;
  cursor: 'pointer' | 'ns-resize' | 'not-allowed';
}

/**
 * What a press at (x, y) would do, as a cursor (`CandleChart.tsx` checks the boxes first, then the lines): a pointer over one box, not-allowed
 * where boxes overlap (a press acts on none); armed, up and down arrows within reach of a line a drag may move (one own order on it, and the
 * account view not `stale`: chart-intent refuses `many-orders` and `account-stale` at release), and not-allowed within reach of any other line
 * (the position, an order placed elsewhere, a merged line, or any while stale: a press there is held, never a click); null elsewhere (the
 * library's own cursor). `stale` is false when left out; any value but false counts as stale (fail closed, as chart-intent's `ownerStale`).
 */
export function hoverCursor(
  x: number,
  y: number,
  plotWidth: number,
  lines: readonly OwnerLine[],
  toY: (price: number) => number | null,
  armed: boolean,
  stale: boolean = false,
): HandleHover | null {
  const handle = hitHandle(x, y, plotWidth, lines, toY, armed);
  if (handle !== null) return handle.kind === 'overlap' ? { id: 'overlap', cursor: 'not-allowed' } : { id: `${handle.kind}:${handle.lineKey}`, cursor: 'pointer' };
  const grab = lineGrab(y, lines, toY, armed);
  if (grab === null) return null;
  const draggable = grab.movable && grab.line.orderKeys.length === 1 && stale === false;
  return { id: `line:${grab.line.key}`, cursor: draggable ? 'ns-resize' : 'not-allowed' };
}

/**
 * The handle under (x, y). Each line with own orders (`orderKeys.length > 0`, not elsewhere) has a cancel ✕ box of HANDLE_SIZE_PX, centred on its y,
 * at the pane's left edge (its left side 2 px in); the position line has a Close box at the same place while `armed`, and none when not
 * armed. Lines of orders placed elsewhere, and lines off the pane, have none. The box's edges count as inside. A point inside exactly one
 * box is that box's target; inside two or more, whatever their kinds, it is `overlap` (it acts on none); inside none, null.
 */
export function hitHandle(x: number, y: number, plotWidth: number, lines: readonly OwnerLine[], toY: (price: number) => number | null, armed: boolean): HandleTarget | null {
  const { left, right } = boxSpan(plotWidth);
  if (!(x >= left && x <= right)) return null;
  const half = HANDLE_SIZE_PX / 2;
  let hit: HandleTarget | null = null;
  for (const line of lines) {
    const kind = handleOf(line, armed);
    if (kind === null) continue;
    const ly = toY(line.price);
    if (ly === null) continue;
    // A NaN anywhere fails the test, so it is inside no box.
    if (!(Math.abs(y - ly) <= half)) continue;
    // A second box under the press: which one the owner meant can't be told, so it acts on none.
    if (hit !== null) return { kind: 'overlap' };
    hit = { kind, lineKey: line.key };
  }
  return hit;
}

/** A line's y on a pane `height` tall, from its series, or null when it is off the pane (or the series has no scale yet). */
function paneY(series: ISeriesApi<SeriesType, Time>, height: number): (price: number) => number | null {
  return (price) => {
    const y = series.priceToCoordinate(price);
    return y !== null && y >= 0 && y <= height ? y : null;
  };
}

/** A line's colour, as `CandleChart.tsx` draws the line itself. */
const toneColor = (tone: OwnerLine['tone'], c: CanvasColors): string => (tone === 'bid' ? c.bid : tone === 'ask' ? c.ask : c.textSecondary);

/**
 * The handles' boxes, a primitive of the candle series: a ✕ in a thin border of the line's colour on the chart's background, at each box
 * `hitHandle` answers for, the Close box with the word "Close" to its right (the word is a label, outside the box that is hit). It draws on
 * the top layer, over the series, and answers the library's own hit test with `hoverCursor`'s cursor: over a box (its `externalId` is
 * `cancel:<lineKey>` or `close:position`, or `overlap` where boxes overlap), and, while armed, within reach of a line (`line:<lineKey>`). `update`
 * redraws.
 */
export class OrderHandles implements ISeriesPrimitive<Time> {
  private lines: readonly OwnerLine[] = [];
  private armed = false;
  private stale = true;
  private params: SeriesAttachedParameter<Time, SeriesType> | undefined;
  private readonly views: IPrimitivePaneView[] = [{ zOrder: () => 'top', renderer: () => ({ draw: (target) => this.draw(target) }) }];

  attached(params: SeriesAttachedParameter<Time, SeriesType>): void {
    this.params = params;
  }

  detached(): void {
    this.params = undefined;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  /** `stale`: the account view is out of date, so a drag would be refused (the cursor shows not-allowed over every line). */
  update(lines: readonly OwnerLine[], armed: boolean, stale: boolean): void {
    this.lines = lines;
    this.armed = armed;
    this.stale = stale;
    this.params?.requestUpdate();
  }

  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    const params = this.params;
    if (!params) return null;
    const { width, height } = params.chart.paneSize();
    const hover = hoverCursor(x, y, width, this.lines, paneY(params.series, height), this.armed, this.stale);
    return hover === null ? null : { externalId: hover.id, zOrder: 'top', cursorStyle: hover.cursor };
  }

  private draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
    const params = this.params;
    if (!params || this.lines.length === 0) return;
    const c = canvasColors();
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const toY = paneY(params.series, mediaSize.height);
      const left = Math.round(boxSpan(mediaSize.width).left);
      const size = HANDLE_SIZE_PX;
      for (const line of this.lines) {
        const kind = handleOf(line, this.armed);
        if (kind === null) continue;
        const y = toY(line.price);
        if (y === null) continue;
        const top = Math.round(y - size / 2);
        const color = toneColor(line.tone, c);
        context.fillStyle = c.bg;
        context.fillRect(left, top, size, size);
        context.lineWidth = 1;
        context.strokeStyle = color;
        context.strokeRect(left + 0.5, top + 0.5, size - 1, size - 1);
        context.lineWidth = 1.5;
        context.beginPath();
        context.moveTo(left + CROSS_INSET_PX, top + CROSS_INSET_PX);
        context.lineTo(left + size - CROSS_INSET_PX, top + size - CROSS_INSET_PX);
        context.moveTo(left + size - CROSS_INSET_PX, top + CROSS_INSET_PX);
        context.lineTo(left + CROSS_INSET_PX, top + size - CROSS_INSET_PX);
        context.stroke();
        if (kind === 'close') {
          context.font = `11px ${c.font || 'sans-serif'}`;
          context.textAlign = 'left';
          context.textBaseline = 'middle';
          const word = 'Close';
          const w = Math.ceil(context.measureText(word).width) + 6;
          context.fillStyle = c.bg;
          context.fillRect(left + size + 2, top, w, size);
          context.fillStyle = color;
          context.fillText(word, left + size + 5, top + size / 2);
        }
      }
    });
  }
}
