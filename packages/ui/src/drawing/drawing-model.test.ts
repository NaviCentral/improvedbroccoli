import type { Drawing } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { logicalOf, timeAtLogical } from '../chart/candle-model';
import { click, drawingWords, nextId, segmentOf, shownPrice, toolForKey, type Scales } from './drawing-model';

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
  const s: Scales = { x: (t) => (t < 0 ? null : t / 10), y: (p) => (p > 1000 ? null : 500 - p), width: 800 };

  it('a horizontal line runs the width at its price; a trend line goes anchor to anchor; an anchor off the scales draws nothing', () => {
    expect(segmentOf('horizontalLine', [at(600, 125)], s)).toEqual({ x1: 0, y1: 375, x2: 800, y2: 375 });
    expect(segmentOf('trendLine', [at(600, 120), at(1800, 130)], s)).toEqual({ x1: 60, y1: 380, x2: 180, y2: 370 });
    expect([segmentOf('horizontalLine', [at(600, 2000)], s), segmentOf('trendLine', [at(-60, 120), at(1800, 130)], s)]).toEqual([null, null]);
  });

  it('says each by its name and its prices as the chart shows them, with its anchors\' times', () => {
    expect(drawingWords({ id: 'd1', kind: 'horizontalLine', points: [at(600, 125.123456)] }, 'yes')).toEqual({ text: 'Horizontal line 125.1235', from: 600, to: 600 });
    expect(drawingWords({ id: 'd2', kind: 'trendLine', points: [at(600, 20), at(1800, 35.5)] }, 'no')).toEqual({ text: 'Trend line 80 to 64.5', from: 600, to: 1800 });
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
