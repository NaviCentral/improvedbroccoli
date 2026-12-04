/**
 * The drawings on a chart (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1, step 1), pure: the tools, a drawing
 * placed click by click, a price as the chart shows it (an event market's NO view turns the YES price kept over), each drawing's line
 * on the pane, and its words. A drawing belongs to its instrument, so every tab and interval showing the instrument shows it; its
 * anchors are times and prices, and the chart places them on whatever bars it shows (`candle-model.ts`'s `logicalOf`). No React, no I/O.
 */
import { DRAWING_ANCHORS, type Drawing, type DrawingKind, type DrawingPoint } from '@improvedbroccoli/protocol';

/** The cursor, or a kind being drawn. */
export type DrawingTool = 'cursor' | DrawingKind;

/** The toolbar's tools, in its order, each with its name and its key with Alt (TradingView's). */
export const TOOLS: readonly { tool: DrawingTool; name: string; key?: string }[] = [
  { tool: 'cursor', name: 'Cursor' },
  { tool: 'horizontalLine', name: 'Horizontal line', key: 'H' },
  { tool: 'trendLine', name: 'Trend line', key: 'T' },
];

const NAMES: Readonly<Record<DrawingKind, string>> = { horizontalLine: 'Horizontal line', trendLine: 'Trend line' };

/**
 * The tool a key picks, or null: Alt+H the horizontal line, Alt+T the trend line (TradingView's keys), with no other modifier and not
 * typed into a field.
 */
export function toolForKey(e: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, target: unknown): DrawingTool | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  const el = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  const tag = typeof el?.tagName === 'string' ? el.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable === true) return null;
  return TOOLS.find((t) => t.key !== undefined && t.key === e.key.toUpperCase())?.tool ?? null;
}

/** A drawing under way: its kind and the anchors placed so far, fewer than its kind takes. */
export interface Placing {
  kind: DrawingKind;
  points: DrawingPoint[];
}

/**
 * A click of `tool` at `at`: the drawing under way takes the anchor, and is done once it has its kind's anchors (the tool then goes back
 * to the cursor). A click of another tool than the one under way starts afresh; the cursor's click draws nothing.
 */
export function click(placing: Placing | null, tool: DrawingTool, at: DrawingPoint): { placing: Placing | null; done: Omit<Drawing, 'id'> | null } {
  if (tool === 'cursor') return { placing: null, done: null };
  const points = [...(placing?.kind === tool ? placing.points : []), at];
  return points.length >= DRAWING_ANCHORS[tool] ? { placing: null, done: { kind: tool, points } } : { placing: { kind: tool, points }, done: null };
}

/** A new id, once among `list`: `d` and one more than the highest number of an id there (`d1` for the first). */
export function nextId(list: readonly Drawing[]): string {
  let top = 0;
  for (const d of list) {
    const m = /^d(\d{1,9})$/.exec(d.id);
    if (m) top = Math.max(top, Number(m[1]));
  }
  return `d${top + 1}`;
}

/** A price as the chart shows it, from the YES view's kept (an event market's NO view shows 100 less it); turned over again, the price kept. */
export const shownPrice = (price: number, view: 'yes' | 'no'): number => (view === 'no' ? 100 - price : price);

/** Where the chart puts a time and a price on its pane (null: off its scales), and the pane's width. */
export interface Scales {
  x(time: number): number | null;
  y(price: number): number | null;
  width: number;
}

/** A line on the pane, in its pixels. */
export interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** The line a drawing makes on the pane: a horizontal line across the whole width at its price, a trend line from anchor to anchor; null when an anchor is off the scales. */
export function segmentOf(kind: DrawingKind, points: readonly DrawingPoint[], s: Scales): Segment | null {
  if (kind === 'horizontalLine') {
    const y = s.y(points[0]!.price);
    return y === null ? null : { x1: 0, y1: y, x2: s.width, y2: y };
  }
  const [a, b] = points as [DrawingPoint, DrawingPoint];
  const [x1, y1, x2, y2] = [s.x(a.time), s.y(a.price), s.x(b.time), s.y(b.price)];
  return x1 === null || y1 === null || x2 === null || y2 === null ? null : { x1, y1, x2, y2 };
}

const priceWords = (p: number): string => String(Math.round(p * 1e4) / 1e4);

/** A drawing in words, for the list a screen reader reads: its name and its price (or its prices, anchor to anchor) as the chart shows them, and its anchors' times. */
export function drawingWords(d: Drawing, view: 'yes' | 'no'): { text: string; from: number; to: number } {
  const [a, b] = [d.points[0]!, d.points[d.points.length - 1]!];
  const prices = d.kind === 'horizontalLine' ? priceWords(shownPrice(a.price, view)) : `${priceWords(shownPrice(a.price, view))} to ${priceWords(shownPrice(b.price, view))}`;
  return { text: `${NAMES[d.kind]} ${prices}`, from: a.time, to: b.time };
}
