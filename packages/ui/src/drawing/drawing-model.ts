/**
 * The drawings on a chart (decision 57, 177a; docs/plan.md, "The parity phase, in detail", slice 1, steps 1 and 2), pure: the tools, a
 * drawing placed click by click, a price as the chart shows it (an event market's NO view turns the YES price kept over), each drawing's
 * line on the pane, and its words; and the editing (step 2): what the pointer is on, a drawing dragged, the undo and redo, the keys. A drawing belongs to its instrument, so every tab and interval showing the instrument shows it; its
 * anchors are times and prices, and the chart places them on whatever bars it shows (`candle-model.ts`'s `logicalOf`). No React, no I/O.
 */
import { DRAWING_ANCHORS, MAX_DRAWING_TEXT, MAX_DRAWINGS, type Drawing, type DrawingKind, type DrawingPoint } from '@improvedbroccoli/protocol';
import type { ChartPoint } from '../chart/bar-grid';
import { logicalOf } from '../chart/candle-model';

/** The cursor, the measure (a ruler, never kept), or a kind being drawn. */
export type DrawingTool = 'cursor' | 'measure' | DrawingKind;

/** The toolbar's tools, in its order (TradingView's groups: lines, the channel, Fibonacci, shapes), each with its name and its key with Alt (TradingView's, its shortcut list). */
export const TOOLS: readonly { tool: DrawingTool; name: string; key?: string }[] = [
  { tool: 'cursor', name: 'Cursor' },
  { tool: 'trendLine', name: 'Trend line', key: 'T' },
  { tool: 'ray', name: 'Ray' },
  { tool: 'horizontalLine', name: 'Horizontal line', key: 'H' },
  { tool: 'horizontalRay', name: 'Horizontal ray', key: 'J' },
  { tool: 'verticalLine', name: 'Vertical line', key: 'V' },
  { tool: 'parallelChannel', name: 'Parallel channel' },
  { tool: 'fibRetracement', name: 'Fib retracement', key: 'F' },
  { tool: 'anchoredVwap', name: 'Anchored VWAP' },
  { tool: 'rectangle', name: 'Rectangle' },
  { tool: 'text', name: 'Text' },
  { tool: 'measure', name: 'Measure' },
];

const NAMES: Readonly<Record<DrawingKind, string>> = {
  horizontalLine: 'Horizontal line',
  horizontalRay: 'Horizontal ray',
  verticalLine: 'Vertical line',
  trendLine: 'Trend line',
  ray: 'Ray',
  parallelChannel: 'Parallel channel',
  rectangle: 'Rectangle',
  fibRetracement: 'Fib retracement',
  text: 'Text',
  anchoredVwap: 'Anchored VWAP',
};

/**
 * The tool a key picks, or null: Alt with a tool's key (`TOOLS`: H, J, V, T, F), with no other modifier and not typed into a field.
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
 * to the cursor). A click of another tool than the one under way starts afresh; the cursor's click draws nothing, nor the measure's
 * (the chart's hook keeps the measure, which is never kept). A text done has no words yet: the hook asks for them.
 */
export function click(placing: Placing | null, tool: DrawingTool, at: DrawingPoint): { placing: Placing | null; done: Omit<Drawing, 'id'> | null } {
  if (tool === 'cursor' || tool === 'measure') return { placing: null, done: null };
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

/**
 * Where the chart puts a time and a price on its pane (null: off its scales), the pane's size, a price kept as the chart shows it
 * (`shown`), a price or a difference as the chart shows it in words (`format`), a text's width at a size (px), and the chart's points
 * (its bars, in the view's terms: an anchored VWAP's line is theirs).
 */
export interface Scales {
  points: readonly ChartPoint[];
  x(time: number): number | null;
  y(price: number): number | null;
  width: number;
  height: number;
  shown(price: number): number;
  format(value: number): string;
  textWidth(text: string, size: number): number;
}

/** A line on the pane, in its pixels. */
export interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * What a drawing makes on the pane: its lines, its dashed ones, the area it fills (its corners, in order), its words (each at its
 * place's bottom left, at a size in px), and the area that takes the pointer besides its lines (null: its lines only).
 */
export interface Shape {
  lines: Segment[];
  dashed: Segment[];
  fill: { x: number; y: number }[] | null;
  labels: { x: number; y: number; text: string; size: number }[];
  area: { x: number; y: number }[] | null;
}

/** A label's size (px): a Fibonacci level's, and a text's. */
export const LEVEL_PX = 11;
export const TEXT_PX = 14;

/** The Fibonacci retracement's levels: 1 at its first point, 0 at its second (the classic levels; TradingView's default set is unverified). */
export const FIB_LEVELS: readonly number[] = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

/** A ray's end: from `a` through `b` to where it leaves the pane (b itself when that is nearer). */
function rayEnd(a: { x: number; y: number }, b: { x: number; y: number }, w: number, h: number): { x: number; y: number } {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const out = (p: number, d: number, size: number) => (d > 0 ? (size - p) / d : d < 0 ? -p / d : Infinity);
  const t = Math.max(1, Math.min(out(a.x, dx, w), out(a.y, dy, h)));
  return Number.isFinite(t) ? { x: a.x + t * dx, y: a.y + t * dy } : b;
}

/** A parallel channel's offset in price: its third anchor's price less the base line's at its time (the line's start's, the base upright). */
export function channelOffset(points: readonly DrawingPoint[]): number {
  const [a, b, c] = points as [DrawingPoint, DrawingPoint, DrawingPoint];
  const base = b.time === a.time ? a.price : a.price + ((b.price - a.price) * (c.time - a.time)) / (b.time - a.time);
  return c.price - base;
}

const NONE: Omit<Shape, 'lines'> = { dashed: [], fill: null, labels: [], area: null };

/**
 * An anchored VWAP's line (decision 58, 183a; TradingView's Anchored VWAP): from the bar holding its anchor's time (the last point at or
 * before it, so a VWAP anchored at one interval starts in the bar holding that time at another) on, each bar's VWAP since then, its
 * typical price (hlc3) weighted by its volume, in the points' terms; none while the anchor is before the bars held or after them, and
 * none at a bar until volume has come.
 */
export function anchoredVwap(points: readonly ChartPoint[], from: number): { time: number; value: number }[] {
  let start = -1;
  for (let i = 0; i < points.length && points[i]!.time <= from; i++) start = i;
  if (start < 0) return [];
  const out: { time: number; value: number }[] = [];
  let volume = 0;
  let pv = 0;
  for (const p of points.slice(start)) {
    if (!p.candle) continue;
    const v = Number.isFinite(p.volume) && p.volume > 0 ? p.volume : 0;
    volume += v;
    pv += ((p.candle.high + p.candle.low + p.candle.close) / 3) * v;
    if (volume > 0) out.push({ time: p.time, value: pv / volume });
  }
  return out;
}

/** An anchored VWAP's line on the pane: its points (where both scales place them), the bars' values turned to the kept terms (`shown`, its own inverse). */
function vwapPath(d: Pick<Drawing, 'points'>, s: Scales): { x: number; y: number }[] {
  return anchoredVwap(s.points, d.points[0]!.time).flatMap((v) => {
    const [x, y] = [s.x(v.time), s.y(s.shown(v.value))];
    return x === null || y === null ? [] : [{ x, y }];
  });
}

/**
 * What a drawing (or one under way, with fewer anchors: drawn as a trend line to the pointer) makes on the pane, by its kind:
 * - a horizontal line across the pane at its price, a horizontal ray from its anchor to the right edge, a vertical line down the
 *   pane at its time;
 * - a trend line from anchor to anchor, a ray from its first anchor through its second to the edge;
 * - a parallel channel: its base line, the parallel through its third anchor (`channelOffset`), the middle dashed, the area between
 *   filled;
 * - a rectangle: its four sides and its inside, from two opposite corners;
 * - a Fibonacci retracement: a line at each level (`FIB_LEVELS`) across the span of its two points, each with its level and price,
 *   and the points joined by a dashed line;
 * - a text: its words with their bottom left at its anchor, taken by their box;
 * - an anchored VWAP: its line through the bars from its anchor's (`anchoredVwap`), its anchor's own price not read.
 * Null when an anchor is off the scales (an anchored VWAP: when it has no line).
 */
export function shapeOf(d: Pick<Drawing, 'kind' | 'points' | 'text'>, s: Scales): Shape | null {
  const { kind, points } = d;
  if (kind === 'anchoredVwap') {
    const path = vwapPath(d, s);
    return path.length < 2 ? null : { lines: path.slice(1).map((p, i) => ({ x1: path[i]!.x, y1: path[i]!.y, x2: p.x, y2: p.y })), ...NONE };
  }
  const xy = points.map((p) => ({ x: s.x(p.time), y: s.y(p.price) }));
  if (xy.some((p) => p.x === null || p.y === null)) return null;
  const q = xy as { x: number; y: number }[];
  const [a, b] = [q[0]!, q[1]];
  if (kind === 'horizontalLine') return { lines: [{ x1: 0, y1: a.y, x2: s.width, y2: a.y }], ...NONE };
  if (kind === 'horizontalRay') return { lines: [{ x1: a.x, y1: a.y, x2: s.width, y2: a.y }], ...NONE };
  if (kind === 'verticalLine') return { lines: [{ x1: a.x, y1: 0, x2: a.x, y2: s.height }], ...NONE };
  if (kind === 'text') {
    const text = d.text ?? '';
    const w = s.textWidth(text, TEXT_PX);
    const box = [
      { x: a.x, y: a.y - TEXT_PX },
      { x: a.x + w, y: a.y - TEXT_PX },
      { x: a.x + w, y: a.y + 2 },
      { x: a.x, y: a.y + 2 },
    ];
    return { lines: [], dashed: [], fill: null, labels: [{ x: a.x, y: a.y, text, size: TEXT_PX }], area: box };
  }
  if (!b) return null;
  if (kind === 'trendLine' || points.length < DRAWING_ANCHORS[kind]) return { lines: [{ x1: a.x, y1: a.y, x2: b.x, y2: b.y }], ...NONE };
  if (kind === 'ray') {
    const end = rayEnd(a, b, s.width, s.height);
    return { lines: [{ x1: a.x, y1: a.y, x2: end.x, y2: end.y }], ...NONE };
  }
  if (kind === 'rectangle') {
    const corners = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
    return { lines: corners.map((p, i) => ({ x1: p.x, y1: p.y, x2: corners[(i + 1) % 4]!.x, y2: corners[(i + 1) % 4]!.y })), dashed: [], fill: corners, labels: [], area: corners };
  }
  if (kind === 'parallelChannel') {
    const off = channelOffset(points);
    const [ua, ub] = [s.y(points[0]!.price + off), s.y(points[1]!.price + off)];
    const [ma, mb] = [s.y(points[0]!.price + off / 2), s.y(points[1]!.price + off / 2)];
    if (ua === null || ub === null || ma === null || mb === null) return null;
    return {
      lines: [
        { x1: a.x, y1: a.y, x2: b.x, y2: b.y },
        { x1: a.x, y1: ua, x2: b.x, y2: ub },
      ],
      dashed: [{ x1: a.x, y1: ma, x2: b.x, y2: mb }],
      fill: [a, b, { x: b.x, y: ub }, { x: a.x, y: ua }],
      labels: [],
      area: [a, b, { x: b.x, y: ub }, { x: a.x, y: ua }],
    };
  }
  // The Fibonacci retracement: 1 at the first point, 0 at the second.
  const [x1, x2] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
  const lines: Segment[] = [];
  const labels: Shape['labels'] = [];
  for (const level of FIB_LEVELS) {
    const price = points[1]!.price + (points[0]!.price - points[1]!.price) * level;
    const y = s.y(price);
    if (y === null) continue;
    lines.push({ x1, y1: y, x2, y2: y });
    labels.push({ x: x1, y, text: `${level} (${s.format(s.shown(price))})`, size: LEVEL_PX });
  }
  return { lines, dashed: [{ x1: a.x, y1: a.y, x2: b.x, y2: b.y }], fill: null, labels, area: null };
}

/** A time span in words: minutes, hours and minutes, or days and hours (`45m`, `3h 20m`, `2d 4h`). */
export function spanWords(sec: number): string {
  const m = Math.round(Math.abs(sec) / 60);
  if (m < 60) return `${m}m`;
  const [h, mm] = [Math.floor(m / 60), m % 60];
  if (h < 24) return mm === 0 ? `${h}h` : `${h}h ${mm}m`;
  const [d, hh] = [Math.floor(h / 24), h % 24];
  return hh === 0 ? `${d}d` : `${d}d ${hh}h`;
}

/** The measure's words, as the chart shows prices: the price's change with its percent of the first, and the bars and time between; `up` when it rose. */
export function measureWords(a: DrawingPoint, b: DrawingPoint, bars: number, s: Pick<Scales, 'shown' | 'format'>): { change: string; span: string; up: boolean } {
  const [from, to] = [s.shown(a.price), s.shown(b.price)];
  const change = to - from;
  const pct = from === 0 ? '' : ` (${change >= 0 ? '+' : ''}${((change / Math.abs(from)) * 100).toFixed(2)}%)`;
  return { change: `${change >= 0 ? '+' : ''}${s.format(change)}${pct}`, span: `${Math.abs(bars)} bars, ${spanWords(b.time - a.time)}`, up: change >= 0 };
}

/** The measure from `a` to `b` (TradingView's ruler) on the pane: the box between them filled, and under it its words (`measureWords`); `up` when the price rose (the box takes the up colour). */
export function measureOf(a: DrawingPoint, b: DrawingPoint, bars: number, s: Scales): { shape: Shape; up: boolean } | null {
  const [ax, ay, bx, by] = [s.x(a.time), s.y(a.price), s.x(b.time), s.y(b.price)];
  if (ax === null || ay === null || bx === null || by === null) return null;
  const words = measureWords(a, b, bars, s);
  const box = [
    { x: ax, y: ay },
    { x: bx, y: ay },
    { x: bx, y: by },
    { x: ax, y: by },
  ];
  const [cx, low] = [Math.min(ax, bx), Math.max(ay, by)];
  return {
    shape: {
      lines: [],
      dashed: [],
      fill: box,
      labels: [
        { x: cx, y: low + 16, text: words.change, size: LEVEL_PX },
        { x: cx, y: low + 30, text: words.span, size: LEVEL_PX },
      ],
      area: null,
    },
    up: words.up,
  };
}

const priceWords = (p: number): string => String(Math.round(p * 1e4) / 1e4);

/**
 * A drawing in words, for the list a screen reader reads: its name and its price (a line or a ray along one), its prices anchor to
 * anchor, or none (a vertical line: its time is `from`), as the chart shows them (`format`ted: to 4 decimals unless the chart's
 * formatter is given), and its anchors' times.
 */
export function drawingWords(d: Drawing, view: 'yes' | 'no', format: (price: number) => string = priceWords): { text: string; from: number; to: number } {
  const [a, b] = [d.points[0]!, d.points[d.points.length - 1]!];
  const price = (p: DrawingPoint) => format(shownPrice(p.price, view));
  const from = d.kind === 'parallelChannel' ? d.points[1]! : b;
  const prices = d.kind === 'text' ? `: ${d.text ?? ''}` : d.kind === 'verticalLine' || d.kind === 'anchoredVwap' ? '' : d.points.length === 1 ? ` ${price(a)}` : ` ${price(a)} to ${price(from)}`;
  return { text: `${NAMES[d.kind]}${prices}${d.locked ? ' (locked)' : ''}`, from: a.time, to: from.time };
}

// ---- Editing (step 2) ---------------------------------------------------------------------------------------------------

/** How near (px) the pointer must be to a drawing's line, or to one of its anchors, to take it. */
export const HIT_PX = 6;

/** What the pointer is on: a drawing, and the anchor it is at (its index) or its line (null). */
export interface Hit {
  id: string;
  anchor: number | null;
}

const distanceToSegment = (x: number, y: number, s: Segment): number => {
  const [dx, dy] = [s.x2 - s.x1, s.y2 - s.y1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((x - s.x1) * dx + (y - s.y1) * dy) / len2));
  return Math.hypot(x - (s.x1 + t * dx), y - (s.y1 + t * dy));
};

/** Whether (x, y) is inside a polygon (even-odd). */
function inside(x: number, y: number, poly: readonly { x: number; y: number }[]): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [p, q] = [poly[i]!, poly[j]!];
    if (p.y > y !== q.y > y && x < ((q.x - p.x) * (y - p.y)) / (q.y - p.y) + p.x) hit = !hit;
  }
  return hit;
}

/**
 * The drawing the pointer at (x, y) is on, the last drawn first (it is drawn on top): an anchor within HIT_PX of it (a drawing of two
 * anchors or more), else any of its lines within HIT_PX, or its area (a rectangle's or a channel's inside, a text's box). A drawing of one
 * anchor is taken by its line (or its box) only: dragging it moves it. Null when on none.
 */
export function hitTest(drawings: readonly Drawing[], s: Scales, x: number, y: number): Hit | null {
  for (let i = drawings.length - 1; i >= 0; i--) {
    const d = drawings[i]!;
    const shape = shapeOf(d, s);
    if (!shape) continue;
    if (d.points.length >= 2) {
      const at = d.points.findIndex((p) => {
        const [px, py] = [s.x(p.time), s.y(p.price)];
        return px !== null && py !== null && Math.hypot(x - px, y - py) <= HIT_PX;
      });
      if (at >= 0) return { id: d.id, anchor: at };
    }
    if ([...shape.lines, ...shape.dashed].some((seg) => distanceToSegment(x, y, seg) <= HIT_PX) || (shape.area !== null && inside(x, y, shape.area))) return { id: d.id, anchor: null };
  }
  return null;
}

/**
 * A drawing dragged from where the pointer took it (`from`) to where it is (`to`), both in time and price: by its line, every anchor
 * moves as the pointer did (a whole number of slots, as the pointer's anchors are bars'); by an anchor, that anchor goes to the pointer.
 */
export function dragged(d: Drawing, anchor: number | null, from: DrawingPoint, to: DrawingPoint): Drawing {
  if (anchor !== null) return { ...d, points: d.points.map((p, i) => (i === anchor ? { ...to } : p)) };
  const [dt, dp] = [to.time - from.time, to.price - from.price];
  return { ...d, points: d.points.map((p) => ({ time: p.time + dt, price: p.price + dp })) };
}

/** The undo and redo of an instrument's drawings: the lists before each change, and those undone since. */
export interface History {
  past: readonly (readonly Drawing[])[];
  future: readonly (readonly Drawing[])[];
}
export const NO_HISTORY: History = { past: [], future: [] };
/** The changes kept to undo. */
export const MAX_UNDO = 100;

/** A change made: the list before it can be undone (the oldest past MAX_UNDO forgotten), and nothing undone can be redone any more. */
export const recorded = (h: History, before: readonly Drawing[]): History => ({ past: [...h.past, before].slice(-MAX_UNDO), future: [] });

/** Undo: the list before the last change, the list now redoable; null with nothing to undo. */
export function undone(h: History, now: readonly Drawing[]): { history: History; drawings: readonly Drawing[] } | null {
  const before = h.past[h.past.length - 1];
  return before ? { history: { past: h.past.slice(0, -1), future: [...h.future, now] }, drawings: before } : null;
}

/** Redo: the list the last undo left, the list now undoable again; null with nothing to redo. */
export function redone(h: History, now: readonly Drawing[]): { history: History; drawings: readonly Drawing[] } | null {
  const after = h.future[h.future.length - 1];
  return after ? { history: { past: [...h.past, now], future: h.future.slice(0, -1) }, drawings: after } : null;
}

/** What an editing key does: Delete or Backspace removes the drawing selected, Ctrl+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes; null for any other key or in a field. */
export function editKey(e: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, target: unknown): 'remove' | 'undo' | 'redo' | null {
  const el = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  const tag = typeof el?.tagName === 'string' ? el.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable === true || e.altKey) return null;
  const ctrl = e.ctrlKey || e.metaKey;
  if (!ctrl && !e.shiftKey && (e.key === 'Delete' || e.key === 'Backspace')) return 'remove';
  const k = e.key.toLowerCase();
  if (ctrl && k === 'z') return e.shiftKey ? 'redo' : 'undo';
  if (ctrl && !e.shiftKey && k === 'y') return 'redo';
  return null;
}

// ---- The hook's decisions, kept pure (the batched review of steps 1 to 3) ----------------------------------------------------------

/** A press and its release this far apart (px, across and down) or more are a drag, not a click (the library's own double-click distance). */
export const CLICK_SLOP_PX = 5;

/** Whether the pointer has gone from `a` to `b` far enough to be a drag. */
export const movedPast = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => Math.abs(b.x - a.x) + Math.abs(b.y - a.y) >= CLICK_SLOP_PX;

/**
 * A pointer's place on the price pane, px from its top left, from its place in the window (`client`), the chart's box, the left price
 * scale's width and the price pane's size: the pane is the chart's first row, right of the left scale and left of the right one; null
 * off it (on a scale, the time axis or another pane).
 */
export function paneSpot(client: { x: number; y: number }, box: { left: number; top: number }, leftScale: number, pane: { width: number; height: number }): { x: number; y: number } | null {
  const [x, y] = [client.x - box.left - leftScale, client.y - box.top];
  return x < 0 || x >= pane.width || y < 0 || y >= pane.height ? null : { x, y };
}

/** The bars from one time to another on the chart's points, whole (the measure's count); 0 with no points. */
export function barsBetween(points: readonly { time: number }[], from: number, to: number, stepSec: number): number {
  const [a, b] = [logicalOf(points, from, stepSec), logicalOf(points, to, stepSec)];
  return a === null || b === null ? 0 : Math.round(b - a);
}

/** Where a drawing's handles go: at its anchors; a horizontal line's in the pane's middle when its anchor's time is off the pane. */
export function handlesOf(d: Pick<Drawing, 'kind' | 'points'>, s: Scales): { x: number; y: number }[] {
  // An anchored VWAP's handle is its line's start, on the bar holding its anchor.
  if (d.kind === 'anchoredVwap') return vwapPath(d, s).slice(0, 1);
  return d.points.flatMap((p) => {
    const [x, y] = [s.x(p.time), s.y(p.price)];
    if (x === null || y === null) return [];
    return [{ x: d.kind === 'horizontalLine' && (x < 0 || x > s.width) ? s.width / 2 : x, y }];
  });
}

/** A text's words as kept: one line, control characters made spaces, the ends trimmed, at most MAX_DRAWING_TEXT. */
export const textOf = (typed: string): string =>
  typed
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .trim()
    .slice(0, MAX_DRAWING_TEXT);

/** The text's dialog: for a new text, its place; for a text's words asked again, its id and words; either way, the instrument it was asked on. */
export type Asking = { ticker: string; at: DrawingPoint; id: null } | { ticker: string; id: string; words: string };

/**
 * The instrument's drawings after the text's dialog is answered with `typed`: a new text added, or the text's words changed; `full`
 * when a new text would pass MAX_DRAWINGS; null for nothing (no words, the instrument no longer the one it was asked on, or the text
 * gone or no longer a text).
 */
export function textAnswer(list: readonly Drawing[], asking: Asking, typed: string, ticker: string | null): Drawing[] | 'full' | null {
  const text = textOf(typed);
  if (text === '' || ticker !== asking.ticker) return null;
  if (asking.id === null) return list.length >= MAX_DRAWINGS ? 'full' : [...list, { id: nextId(list), kind: 'text', points: [asking.at], text }];
  const mine = (d: Drawing) => d.id === asking.id && d.kind === 'text';
  return list.some(mine) ? list.map((d) => (mine(d) ? { ...d, text } : d)) : null;
}

// ---- Magnet, lock and hide (step 4) --------------------------------------------------------------------------------------------

/**
 * A point with the magnet on: its price moved to the nearest of the open, high, low and close of the bar at its time, as the chart shows
 * them (an event market's NO view's turned over and back); a point at a time with no bar (a quiet slot, or past the last bar) as it is.
 */
export function magnetized(at: DrawingPoint, points: readonly { time: number; candle?: { open: number; high: number; low: number; close: number } }[], view: 'yes' | 'no'): DrawingPoint {
  let [lo, hi] = [0, points.length - 1];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.time < at.time) lo = mid + 1;
    else hi = mid;
  }
  const c = points[lo]?.time === at.time ? points[lo]!.candle : undefined;
  if (!c) return at;
  const shown = shownPrice(at.price, view);
  const nearest = [c.open, c.high, c.low, c.close].reduce((best, v) => (Math.abs(v - shown) < Math.abs(best - shown) ? v : best));
  return { time: at.time, price: shownPrice(nearest, view) };
}

/** Whether a key hides or shows all drawings: Ctrl+Alt+H (TradingView's), not typed into a field. */
export function hideKey(e: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, target: unknown): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  const tag = typeof el?.tagName === 'string' ? el.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable === true) return false;
  return (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'h';
}
