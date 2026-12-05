import type { Drawing } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { logicalOf, timeAtLogical } from '../chart/candle-model';
import { MAX_DRAWINGS } from '@improvedbroccoli/protocol';
import type { ChartPoint } from '../chart/bar-grid';
import { anchoredVwap, barsBetween, channelOffset, click, dragged, drawingWords, editKey, FIB_LEVELS, handlesOf, hideKey, hitTest, magnetized, MAX_UNDO, measureOf, movedPast, nextId, NO_HISTORY, paneSpot, recorded, redone, shapeOf, shownPrice, spanWords, TEXT_PX, textAnswer, textOf, toolForKey, undone, type Asking, type Scales } from './drawing-model';

const at = (time: number, price: number) => ({ time, price });
const key = (k: string, mods: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) => ({ key: k, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, ...mods });

describe('placing a drawing, click by click', () => {
  it('a horizontal line is done at its first click; a trend line at its second, the first held meanwhile', () => {
    expect(click(null, 'horizontalLine', at(60, 125.5))).toEqual({ placing: null, done: { kind: 'horizontalLine', points: [at(60, 125.5)] } });
    const first = click(null, 'trendLine', at(60, 120));
    expect(first).toEqual({ placing: { kind: 'trendLine', points: [at(60, 120)] }, done: null });
    expect(click(first.placing, 'trendLine', at(180, 130))).toEqual({ placing: null, done: { kind: 'trendLine', points: [at(60, 120), at(180, 130)] } });
  });

  it("the cursor's click draws nothing, and another tool's starts afresh", () => {
    const first = click(null, 'trendLine', at(60, 120)).placing;
    expect(click(first, 'cursor', at(120, 1))).toEqual({ placing: null, done: null });
    expect(click(first, 'horizontalLine', at(120, 1))).toEqual({ placing: null, done: { kind: 'horizontalLine', points: [at(120, 1)] } });
  });
});

describe('the keys (TradingView\'s)', () => {
  it('Alt+H is the horizontal line and Alt+T the trend line, either case; nothing with another modifier, another key, or in a field', () => {
    expect([toolForKey(key('h'), null), toolForKey(key('H'), null), toolForKey(key('t'), null)]).toEqual(['horizontalLine', 'horizontalLine', 'trendLine']);
    expect([toolForKey(key('h', { altKey: false }), null), toolForKey(key('h', { ctrlKey: true }), null), toolForKey(key('t', { shiftKey: true }), null), toolForKey(key('x'), null)]).toEqual([null, null, null, null]);
    expect([toolForKey(key('h'), { tagName: 'INPUT' }), toolForKey(key('h'), { tagName: 'div', isContentEditable: true }), toolForKey(key('h'), { tagName: 'DIV' })]).toEqual([null, null, 'horizontalLine']);
  });
});

describe('ids and prices', () => {
  const line = (id: string): Drawing => ({ id, kind: 'horizontalLine', points: [at(0, 1)] });
  it("a new id is one more than the highest of the instrument's, d1 for the first, whatever others are there", () => {
    expect(nextId([])).toBe('d1');
    expect(nextId([line('d2'), line('d10'), line('d7'), line('other'), line('d')])).toBe('d11');
  });

  it("an event market's NO view shows 100 less the YES price kept, and turning it over again gives the price kept", () => {
    expect([shownPrice(37.5, 'yes'), shownPrice(37.5, 'no'), shownPrice(shownPrice(37.5, 'no'), 'no')]).toEqual([37.5, 62.5, 37.5]);
  });
});

describe('a drawing on the pane, and in words', () => {
  const s: Scales = { points: [], x: (t) => (t < 0 ? null : t / 10), y: (p) => (p > 1000 ? null : 500 - p), width: 800, height: 500, shown: (p) => p, format: (v) => v.toFixed(2), textWidth: (t) => t.length * 7 };
  const shape = (kind: Drawing['kind'], points: ReturnType<typeof at>[], text?: string) => shapeOf({ kind, points, ...(text !== undefined ? { text } : {}) }, s);
  const lines = (kind: Drawing['kind'], pts: ReturnType<typeof at>[]) => shape(kind, pts)?.lines;

  it('lines: a horizontal line across the pane, a horizontal ray to its right edge, a vertical line down it, a trend line anchor to anchor', () => {
    expect(lines('horizontalLine', [at(600, 125)])).toEqual([{ x1: 0, y1: 375, x2: 800, y2: 375 }]);
    expect(lines('horizontalRay', [at(600, 125)])).toEqual([{ x1: 60, y1: 375, x2: 800, y2: 375 }]);
    expect(lines('verticalLine', [at(600, 125)])).toEqual([{ x1: 60, y1: 0, x2: 60, y2: 500 }]);
    expect(lines('trendLine', [at(600, 120), at(1800, 130)])).toEqual([{ x1: 60, y1: 380, x2: 180, y2: 370 }]);
    expect([shape('horizontalLine', [at(600, 2000)]), shape('trendLine', [at(-60, 120), at(1800, 130)])]).toEqual([null, null]);
  });

  it('a ray goes from its first anchor through its second to the edge it leaves the pane by (its second, if that is past the edge)', () => {
    expect(lines('ray', [at(1000, 100), at(2000, 200)])).toEqual([{ x1: 100, y1: 400, x2: 500, y2: 0 }]); // up and right: the top
    expect(lines('ray', [at(1000, 100), at(3000, 150)])).toEqual([{ x1: 100, y1: 400, x2: 800, y2: 225 }]); // the right edge first
    expect(lines('ray', [at(1000, 100), at(9000, 150)])).toEqual([{ x1: 100, y1: 400, x2: 900, y2: 350 }]);
  });

  it('a rectangle: its four sides and its inside from two opposite corners', () => {
    const r = shape('rectangle', [at(1000, 300), at(3000, 100)])!;
    expect(r.fill).toEqual([{ x: 100, y: 200 }, { x: 300, y: 200 }, { x: 300, y: 400 }, { x: 100, y: 400 }]);
    expect(r.lines).toHaveLength(4);
    expect(r.lines[1]).toEqual({ x1: 300, y1: 200, x2: 300, y2: 400 });
  });

  it("a parallel channel: its base, the parallel through its third anchor (an offset in price), the middle dashed, the inside filled", () => {
    const pts = [at(1000, 100), at(3000, 200), at(2000, 180)]; // the base is at 150 at the third's time: an offset of 30
    expect(channelOffset(pts)).toBe(30);
    const c = shape('parallelChannel', pts)!;
    expect(c.lines).toEqual([{ x1: 100, y1: 400, x2: 300, y2: 300 }, { x1: 100, y1: 370, x2: 300, y2: 270 }]);
    expect(c.dashed).toEqual([{ x1: 100, y1: 385, x2: 300, y2: 285 }]);
    expect(c.fill).toEqual([{ x: 100, y: 400 }, { x: 300, y: 300 }, { x: 300, y: 270 }, { x: 100, y: 370 }]);
    // Under way, with two anchors, it is drawn as its base line.
    expect(shape('parallelChannel', pts.slice(0, 2))?.lines).toEqual([{ x1: 100, y1: 400, x2: 300, y2: 300 }]);
  });

  it('a Fibonacci retracement: a line at each level across its span, 1 at its first point and 0 at its second, each with its words; the points joined dashed', () => {
    const f = shape('fibRetracement', [at(3000, 100), at(1000, 200)])!; // drawn right to left, from 100 up to 200
    expect(f.lines).toHaveLength(FIB_LEVELS.length);
    expect(f.lines[0]).toEqual({ x1: 100, y1: 300, x2: 300, y2: 300 }); // 0 at the second point's 200
    expect(f.lines[FIB_LEVELS.length - 1]).toEqual({ x1: 100, y1: 400, x2: 300, y2: 400 }); // 1 at the first's 100
    expect(f.labels.map((l) => l.text)).toEqual(['0 (200.00)', '0.236 (176.40)', '0.382 (161.80)', '0.5 (150.00)', '0.618 (138.20)', '0.786 (121.40)', '1 (100.00)']);
    expect(f.dashed).toEqual([{ x1: 300, y1: 400, x2: 100, y2: 300 }]);
  });

  it("says each by its name and its prices as the chart shows them (a vertical line by its time alone), with its anchors' times", () => {
    expect(drawingWords({ id: 'd1', kind: 'horizontalLine', points: [at(600, 125.123456)] }, 'yes')).toEqual({ text: 'Horizontal line 125.1235', from: 600, to: 600 });
    expect(drawingWords({ id: 'd2', kind: 'trendLine', points: [at(600, 20), at(1800, 35.5)] }, 'no')).toEqual({ text: 'Trend line 80 to 64.5', from: 600, to: 1800 });
    expect(drawingWords({ id: 'd3', kind: 'verticalLine', points: [at(600, 20)] }, 'yes')).toEqual({ text: 'Vertical line', from: 600, to: 600 });
    expect(drawingWords({ id: 'd4', kind: 'parallelChannel', points: [at(600, 20), at(1800, 30), at(1200, 40)] }, 'yes')).toEqual({ text: 'Parallel channel 20 to 30', from: 600, to: 1800 });
    expect(drawingWords({ id: 'd5', kind: 'fibRetracement', points: [at(600, 20), at(1800, 30)] }, 'yes').text).toBe('Fib retracement 20 to 30');
  });
});

describe("a click's time on the chart (timeAtLogical, logicalOf's other way)", () => {
  const pts = [0, 60, 120, 240].map((time) => ({ time })); // a gap between 120 and 240

  it("is a point's own time at its index, as far between two points' times between them, and a slot a step before the first or after the last", () => {
    expect([0, 1, 2, 3].map((l) => timeAtLogical(pts, l, 60))).toEqual([0, 60, 120, 240]);
    expect([timeAtLogical(pts, 2.5, 60), timeAtLogical(pts, -2, 60), timeAtLogical(pts, 5, 60), timeAtLogical([], 1, 60)]).toEqual([180, -120, 360, null]);
  });

  it('goes back to the same index through logicalOf, inside the points and either side of them', () => {
    for (const l of [-3, 0, 1, 2, 2.5, 3, 7]) expect(logicalOf(pts, timeAtLogical(pts, l, 60)!, 60), String(l)).toBe(l);
  });
});

describe('editing (step 2)', () => {
  const s: Scales = { points: [], x: (t) => t / 10, y: (p) => 500 - p, width: 800, height: 500, shown: (p) => p, format: String, textWidth: (t) => t.length * 7 };
  const hline: Drawing = { id: 'h', kind: 'horizontalLine', points: [at(600, 125)] }; // y 375 across
  const trend: Drawing = { id: 't', kind: 'trendLine', points: [at(1000, 100), at(3000, 300)] }; // (100, 400) to (300, 200)

  it("takes the drawing the pointer is on within 6 px, a trend line's anchor before its line, the last drawn first; none farther off", () => {
    expect(hitTest([hline, trend], s, 400, 380)).toEqual({ id: 'h', anchor: null });
    expect(hitTest([hline, trend], s, 104, 402)).toEqual({ id: 't', anchor: 0 });
    expect(hitTest([hline, trend], s, 297, 204)).toEqual({ id: 't', anchor: 1 }); // 5 px from the anchor
    expect(hitTest([hline, trend], s, 200, 304)).toEqual({ id: 't', anchor: null }); // the line's middle, 2.8 px off
    expect(hitTest([hline, trend], s, 200, 310)).toBeNull(); // 7 px off the line
    expect(hitTest([hline, trend], s, 320, 180)).toBeNull(); // past the trend line's end
    const crossing: Drawing = { id: 'c', kind: 'horizontalLine', points: [at(0, 200)] }; // y 300, through the trend line's middle
    expect(hitTest([trend, crossing], s, 200, 300)).toEqual({ id: 'c', anchor: null });
    expect(hitTest([crossing, trend], s, 200, 300)).toEqual({ id: 't', anchor: null });
  });

  it("takes a rectangle by its inside too, any anchor of a drawing of two or more, a vertical line by its line; nothing left of a horizontal ray's start", () => {
    const rect: Drawing = { id: 'r', kind: 'rectangle', points: [at(1000, 300), at(3000, 100)] }; // (100, 200) to (300, 400)
    const channel: Drawing = { id: 'c', kind: 'parallelChannel', points: [at(4000, 100), at(6000, 200), at(5000, 180)] };
    const vline: Drawing = { id: 'v', kind: 'verticalLine', points: [at(7000, 50)] };
    const hray: Drawing = { id: 'y', kind: 'horizontalRay', points: [at(5000, 60)] }; // y 440 from x 500 rightwards
    const all = [rect, channel, vline, hray];
    expect(hitTest(all, s, 200, 300)).toEqual({ id: 'r', anchor: null });
    expect(hitTest(all, s, 301, 399)).toEqual({ id: 'r', anchor: 1 });
    expect(hitTest(all, s, 500, 320)).toEqual({ id: 'c', anchor: 2 });
    expect(hitTest(all, s, 703, 100)).toEqual({ id: 'v', anchor: null });
    expect([hitTest(all, s, 600, 441), hitTest(all, s, 450, 440)]).toEqual([{ id: 'y', anchor: null }, null]);
  });

  it('a drag by the line moves every anchor as the pointer moved; by an anchor, that anchor goes to the pointer', () => {
    expect(dragged(trend, null, at(2000, 200), at(2600, 230))).toEqual({ ...trend, points: [at(1600, 130), at(3600, 330)] });
    expect(dragged(trend, 1, at(3000, 300), at(3600, 280))).toEqual({ ...trend, points: [at(1000, 100), at(3600, 280)] });
    expect(dragged(hline, null, at(900, 125), at(1500, 140.5))).toEqual({ ...hline, points: [at(1200, 140.5)] });
  });

  it('undoes and redoes changes in order; a new change drops what was undone; at most 100 are kept', () => {
    const [a, b, c]: Drawing[][] = [[], [hline], [hline, trend]];
    if (!a || !b || !c) throw new Error('three lists');
    let h = recorded(recorded(NO_HISTORY, a), b); // a, then b, now c
    const u1 = undone(h, c)!;
    expect(u1.drawings).toBe(b);
    const u2 = undone(u1.history, u1.drawings)!;
    expect([u2.drawings, undone(u2.history, u2.drawings)]).toEqual([a, null]);
    const r1 = redone(u2.history, u2.drawings)!;
    expect(r1.drawings).toBe(b);
    h = recorded(r1.history, r1.drawings); // a change after an undo: c can no longer be redone
    expect(redone(h, [trend])).toBeNull();
    let many = NO_HISTORY;
    for (let i = 0; i < MAX_UNDO + 5; i++) many = recorded(many, [{ ...hline, id: `d${i}` }]);
    expect([many.past.length, many.past[0]![0]!.id]).toEqual([MAX_UNDO, 'd5']);
  });

  it('Delete or Backspace removes, Ctrl+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes; nothing in a field or with Alt', () => {
    const k = (key: string, m: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) => ({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...m });
    expect([editKey(k('Delete'), null), editKey(k('Backspace'), null), editKey(k('z', { ctrlKey: true }), null), editKey(k('Y', { ctrlKey: true }), null), editKey(k('Z', { ctrlKey: true, shiftKey: true }), null)]).toEqual(['remove', 'remove', 'undo', 'redo', 'redo']);
    expect([editKey(k('Delete'), { tagName: 'INPUT' }), editKey(k('z', { ctrlKey: true, altKey: true }), null), editKey(k('z'), null), editKey(k('Delete', { ctrlKey: true }), null)]).toEqual([null, null, null, null]);
  });
});

describe('text and the measure (step 3)', () => {
  const s: Scales = { points: [], x: (t) => t / 10, y: (p) => 500 - p, width: 800, height: 500, shown: (p) => p, format: (v) => v.toFixed(2), textWidth: (t) => t.length * 7 };

  it("a text's words sit with their bottom left at its anchor, taken by their box; it is said by its words; its click asks for them", () => {
    const t: Drawing = { id: 'x', kind: 'text', points: [at(1000, 300)], text: 'Support' }; // (100, 200), 49 px wide
    expect(shapeOf(t, s)!.labels).toEqual([{ x: 100, y: 200, text: 'Support', size: TEXT_PX }]);
    expect([hitTest([t], s, 140, 195), hitTest([t], s, 160, 195), hitTest([t], s, 120, 220)]).toEqual([{ id: 'x', anchor: null }, null, null]);
    expect(drawingWords(t, 'yes').text).toBe('Text: Support');
    expect(click(null, 'text', at(1000, 300))).toEqual({ placing: null, done: { kind: 'text', points: [at(1000, 300)] } });
    expect(click(null, 'measure', at(1000, 300))).toEqual({ placing: null, done: null });
  });

  it("the measure: the box between its points, the price's change with its percent, the bars and the time; up or down by the change", () => {
    const up = measureOf(at(6000, 100), at(9600, 125), 6, s)!;
    expect(up.up).toBe(true);
    expect(up.shape.fill).toEqual([{ x: 600, y: 400 }, { x: 960, y: 400 }, { x: 960, y: 375 }, { x: 600, y: 375 }]);
    expect(up.shape.labels.map((l) => l.text)).toEqual(['+25.00 (+25.00%)', '6 bars, 1h']);
    const down = measureOf(at(9600, 125), at(6000, 100), -6, s)!;
    expect([down.up, down.shape.labels.map((l) => l.text)]).toEqual([false, ['-25.00 (-20.00%)', '6 bars, 1h']]);
  });

  it('says a time span in minutes, hours and minutes, or days and hours', () => {
    expect([spanWords(45 * 60), spanWords(-45 * 60), spanWords(3 * 3600), spanWords(3 * 3600 + 20 * 60), spanWords(2 * 86_400), spanWords(2 * 86_400 + 4 * 3600)]).toEqual(['45m', '45m', '3h', '3h 20m', '2d', '2d 4h']);
  });
});

describe("the hook's decisions (the batched review of steps 1 to 3)", () => {
  const s: Scales = { points: [], x: (t) => t / 10, y: (p) => 500 - p, width: 800, height: 500, shown: (p) => p, format: String, textWidth: (t) => t.length * 7 };

  it('a press becomes a drag at 5 px across and down; a point is on the price pane only inside it, right of the left scale', () => {
    expect([movedPast({ x: 0, y: 0 }, { x: 2, y: 2 }), movedPast({ x: 0, y: 0 }, { x: 3, y: 2 }), movedPast({ x: 10, y: 10 }, { x: 5, y: 10 })]).toEqual([false, true, true]);
    const box = { left: 100, top: 50 };
    const pane = { width: 600, height: 400 };
    expect(paneSpot({ x: 150, y: 60 }, box, 0, pane)).toEqual({ x: 50, y: 10 });
    expect(paneSpot({ x: 150, y: 60 }, box, 30, pane)).toEqual({ x: 20, y: 10 });
    expect([paneSpot({ x: 95, y: 60 }, box, 0, pane), paneSpot({ x: 700, y: 60 }, box, 0, pane), paneSpot({ x: 150, y: 450 }, box, 0, pane)]).toEqual([null, null, null]); // left of it, on the price scale, in a pane below
  });

  it("counts the bars between two times on the chart's points, either way, a gap counted as its slots", () => {
    const pts = [0, 60, 120, 300].map((time) => ({ time }));
    expect([barsBetween(pts, 0, 120, 60), barsBetween(pts, 120, 0, 60), barsBetween(pts, 60, 360, 60), barsBetween([], 0, 60, 60)]).toEqual([2, -2, 3, 0]);
  });

  it("puts the handles at the anchors, a horizontal line's in the pane's middle when its anchor's time is off the pane", () => {
    expect(handlesOf({ kind: 'trendLine', points: [at(1000, 100), at(3000, 300)] }, s)).toEqual([{ x: 100, y: 400 }, { x: 300, y: 200 }]);
    expect(handlesOf({ kind: 'horizontalLine', points: [at(20_000, 100)] }, s)).toEqual([{ x: 400, y: 400 }]);
    expect(handlesOf({ kind: 'horizontalRay', points: [at(20_000, 100)] }, s)).toEqual([{ x: 2000, y: 400 }]);
  });

  it("keeps a text's words as one line, control characters made spaces, the ends trimmed, at most 200", () => {
    expect([textOf('  Support  '), textOf('two' + String.fromCharCode(10) + 'lines'), textOf(String.fromCharCode(9)), textOf('x'.repeat(250)).length]).toEqual(['Support', 'two lines', '', 200]);
  });

  it("answers the text's dialog: a new text added, a text's words changed; nothing for no words, another instrument, or a drawing not a text", () => {
    const line: Drawing = { id: 'd1', kind: 'horizontalLine', points: [at(0, 1)] };
    const words: Drawing = { id: 'd2', kind: 'text', points: [at(0, 2)], text: 'Old' };
    const fresh: Asking = { ticker: 'KXA', at: at(60, 3), id: null };
    expect(textAnswer([line], fresh, ' New ', 'KXA')).toEqual([line, { id: 'd2', kind: 'text', points: [at(60, 3)], text: 'New' }]);
    expect(textAnswer([line, words], { ticker: 'KXA', id: 'd2', words: 'Old' }, 'New', 'KXA')).toEqual([line, { ...words, text: 'New' }]);
    expect([textAnswer([line], fresh, '   ', 'KXA'), textAnswer([line], fresh, 'New', 'KXB'), textAnswer([line, words], { ticker: 'KXA', id: 'd1', words: '' }, 'New', 'KXA'), textAnswer([line], { ticker: 'KXA', id: 'd9', words: '' }, 'New', 'KXA')]).toEqual([null, null, null, null]);
    const full = Array.from({ length: MAX_DRAWINGS }, (_, i): Drawing => ({ ...line, id: `d${i + 1}` }));
    expect(textAnswer(full, fresh, 'New', 'KXA')).toBe('full');
  });
});

describe('magnet, lock and hide (step 4)', () => {
  const bars = [
    { time: 60, candle: { open: 10, high: 14, low: 9, close: 12 } },
    { time: 120 }, // a quiet slot
    { time: 180, candle: { open: 20, high: 21, low: 18, close: 19 } },
  ];

  it("puts a point on the nearest of its bar's open, high, low and close; leaves one with no bar as it is", () => {
    expect([magnetized(at(60, 13.2), bars, 'yes'), magnetized(at(60, 11.2), bars, 'yes'), magnetized(at(60, 1), bars, 'yes'), magnetized(at(180, 30), bars, 'yes')]).toEqual([at(60, 14), at(60, 12), at(60, 9), at(180, 21)]);
    expect([magnetized(at(120, 15), bars, 'yes'), magnetized(at(240, 15), bars, 'yes'), magnetized(at(60, 15), [], 'yes')]).toEqual([at(120, 15), at(240, 15), at(60, 15)]);
  });

  it("in the NO view, the candle as the chart shows it: the price kept is turned over to it and back", () => {
    // Kept 86.8 is shown at 13.2: the nearest shown price is the high, 14, kept as 86.
    expect(magnetized(at(60, 86.8), bars, 'no')).toEqual(at(60, 86));
  });

  it('Ctrl+Alt+H hides or shows all drawings, not with Shift nor in a field; a locked drawing says so', () => {
    const k = (m: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }>) => ({ key: 'h', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...m });
    expect([hideKey(k({ ctrlKey: true, altKey: true }), null), hideKey(k({ altKey: true }), null), hideKey(k({ ctrlKey: true, altKey: true, shiftKey: true }), null), hideKey(k({ ctrlKey: true, altKey: true }), { tagName: 'INPUT' })]).toEqual([true, false, false, false]);
    expect(drawingWords({ id: 'd1', kind: 'horizontalLine', points: [at(0, 5)], locked: true }, 'yes').text).toBe('Horizontal line 5 (locked)');
  });
});

describe('the anchored VWAP (decision 58, 183a)', () => {
  /** A bar at a time: high, low and close (its typical price their mean) and volume. */
  const bar = (time: number, high: number, low: number, close: number, volume: number): ChartPoint => ({ time, candle: { open: close, high, low, close }, volume });
  const points: ChartPoint[] = [bar(0, 30, 30, 30, 5), bar(60, 12, 8, 10, 1), bar(120, 14, 10, 12, 3), { time: 180, volume: 0 }, bar(240, 20, 20, 20, 0), bar(300, 22, 18, 20, 4)];

  it("from the bar holding its anchor on: each bar's typical price weighted by its volume, a blank slot or a bar with no volume adding none", () => {
    // From 60: 10 (×1), then 12 (×3): 11.5; the blank slot passed over; 20 with no volume: still 11.5; then 20 (×4): (10 + 36 + 80) / 8.
    expect(anchoredVwap(points, 60)).toEqual([{ time: 60, value: 10 }, { time: 120, value: 11.5 }, { time: 240, value: 11.5 }, { time: 300, value: 15.75 }]);
    // Anchored at 90 (a bar of a shorter interval inside the bar at 60): it starts in the bar holding that time.
    expect(anchoredVwap(points, 90)[0]).toEqual({ time: 60, value: 10 });
    // Before the bars held, or after them: no line.
    expect([anchoredVwap(points, -60), anchoredVwap([], 60)]).toEqual([[], []]);
    expect(anchoredVwap(points, 400)).toEqual([{ time: 300, value: 20 }]);
  });

  it('its shape is its line through the bars, its handle on its start; its words its name, at its time; without a line, none', () => {
    const s: Scales = { points, x: (t) => t / 10, y: (p) => 500 - p, width: 800, height: 500, shown: (p) => p, format: String, textWidth: (t) => t.length * 7 };
    const avwap: Drawing = { id: 'v', kind: 'anchoredVwap', points: [{ time: 60, price: 99 }] };
    expect(shapeOf(avwap, s)?.lines).toEqual([
      { x1: 6, y1: 490, x2: 12, y2: 488.5 },
      { x1: 12, y1: 488.5, x2: 24, y2: 488.5 },
      { x1: 24, y1: 488.5, x2: 30, y2: 484.25 },
    ]);
    expect(handlesOf(avwap, s)).toEqual([{ x: 6, y: 490 }]);
    expect(drawingWords(avwap, 'yes')).toEqual({ text: 'Anchored VWAP', from: 60, to: 60 });
    expect(shapeOf({ ...avwap, points: [{ time: 400, price: 1 }] }, s)).toBeNull();
    // On an event market's NO view the bars are in its terms and the line is drawn there (the scales' `shown` turns it back to kept).
    const no: Scales = { ...s, shown: (p) => 100 - p, y: (p) => 500 - (100 - p) };
    expect(shapeOf(avwap, no)?.lines[0]).toEqual({ x1: 6, y1: 490, x2: 12, y2: 488.5 });
  });

  it('is a tool of one click', () => {
    expect(click(null, 'anchoredVwap', { time: 60, price: 1 })).toEqual({ placing: null, done: { kind: 'anchoredVwap', points: [{ time: 60, price: 1 }] } });
  });
});

