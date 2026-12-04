import type { Drawing } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { logicalOf, timeAtLogical } from '../chart/candle-model';
import { channelOffset, click, dragged, drawingWords, editKey, FIB_LEVELS, hitTest, MAX_UNDO, nextId, NO_HISTORY, recorded, redone, shapeOf, shownPrice, toolForKey, undone, type Scales } from './drawing-model';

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
  const s: Scales = { x: (t) => (t < 0 ? null : t / 10), y: (p) => (p > 1000 ? null : 500 - p), width: 800, height: 500, label: (p) => p.toFixed(2) };
  const lines = (kind: Parameters<typeof shapeOf>[0], pts: ReturnType<typeof at>[]) => shapeOf(kind, pts, s)?.lines;

  it('lines: a horizontal line across the pane, a horizontal ray to its right edge, a vertical line down it, a trend line anchor to anchor', () => {
    expect(lines('horizontalLine', [at(600, 125)])).toEqual([{ x1: 0, y1: 375, x2: 800, y2: 375 }]);
    expect(lines('horizontalRay', [at(600, 125)])).toEqual([{ x1: 60, y1: 375, x2: 800, y2: 375 }]);
    expect(lines('verticalLine', [at(600, 125)])).toEqual([{ x1: 60, y1: 0, x2: 60, y2: 500 }]);
    expect(lines('trendLine', [at(600, 120), at(1800, 130)])).toEqual([{ x1: 60, y1: 380, x2: 180, y2: 370 }]);
    expect([shapeOf('horizontalLine', [at(600, 2000)], s), shapeOf('trendLine', [at(-60, 120), at(1800, 130)], s)]).toEqual([null, null]);
  });

  it('a ray goes from its first anchor through its second to the edge it leaves the pane by (its second, if that is past the edge)', () => {
    expect(lines('ray', [at(1000, 100), at(2000, 200)])).toEqual([{ x1: 100, y1: 400, x2: 500, y2: 0 }]); // up and right: the top
    expect(lines('ray', [at(1000, 100), at(3000, 150)])).toEqual([{ x1: 100, y1: 400, x2: 800, y2: 225 }]); // the right edge first
    expect(lines('ray', [at(1000, 100), at(9000, 150)])).toEqual([{ x1: 100, y1: 400, x2: 900, y2: 350 }]);
  });

  it('a rectangle: its four sides and its inside from two opposite corners', () => {
    const r = shapeOf('rectangle', [at(1000, 300), at(3000, 100)], s)!;
    expect(r.fill).toEqual([{ x: 100, y: 200 }, { x: 300, y: 200 }, { x: 300, y: 400 }, { x: 100, y: 400 }]);
    expect(r.lines).toHaveLength(4);
    expect(r.lines[1]).toEqual({ x1: 300, y1: 200, x2: 300, y2: 400 });
  });

  it("a parallel channel: its base, the parallel through its third anchor (an offset in price), the middle dashed, the inside filled", () => {
    const pts = [at(1000, 100), at(3000, 200), at(2000, 180)]; // the base is at 150 at the third's time: an offset of 30
    expect(channelOffset(pts)).toBe(30);
    const c = shapeOf('parallelChannel', pts, s)!;
    expect(c.lines).toEqual([{ x1: 100, y1: 400, x2: 300, y2: 300 }, { x1: 100, y1: 370, x2: 300, y2: 270 }]);
    expect(c.dashed).toEqual([{ x1: 100, y1: 385, x2: 300, y2: 285 }]);
    expect(c.fill).toEqual([{ x: 100, y: 400 }, { x: 300, y: 300 }, { x: 300, y: 270 }, { x: 100, y: 370 }]);
    // Under way, with two anchors, it is drawn as its base line.
    expect(shapeOf('parallelChannel', pts.slice(0, 2), s)?.lines).toEqual([{ x1: 100, y1: 400, x2: 300, y2: 300 }]);
  });

  it('a Fibonacci retracement: a line at each level across its span, 1 at its first point and 0 at its second, each with its words; the points joined dashed', () => {
    const f = shapeOf('fibRetracement', [at(3000, 100), at(1000, 200)], s)!; // drawn right to left, from 100 up to 200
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
  const s: Scales = { x: (t) => t / 10, y: (p) => 500 - p, width: 800, height: 500, label: String };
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
