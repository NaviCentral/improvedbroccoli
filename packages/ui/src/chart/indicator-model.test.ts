import { describe, expect, it } from 'vitest';
import type { WorkspaceIndicator } from '@improvedbroccoli/protocol';
import type { ChartPoint } from './bar-grid';
import { indicatorDef } from '@improvedbroccoli/detect';
import { addIndicator, barsOf, canAdd, legendName, legendRows, matchingKinds, outputLines, paramFromText, removeIndicator, setHidden, setSettings, shownIndicators, slashOpens, valueAt } from './indicator-model';

const sma = (id: number, length: number, more: Partial<WorkspaceIndicator> = {}): WorkspaceIndicator => ({ id, kind: 'sma', params: { length }, ...more });
const point = (time: number, close?: number): ChartPoint => (close === undefined ? { time, volume: 0 } : { time, candle: { open: close, high: close, low: close, close }, volume: 2 });

describe("a tab's indicators on its chart", () => {
  it('draws the kinds the catalog has, inputs read leniently and colours defaulted, over the price', () => {
    const shown = shownIndicators([sma(1, 20), { id: 2, kind: 'later', params: {} }, sma(3, 0, { hidden: true, colors: { ma: '#ff0000' } })]);
    expect(shown.map((s) => [s.id, s.params, s.hidden, s.colors, s.pane])).toEqual([
      [1, { length: 20 }, false, { ma: '#2962ff' }, 0],
      [3, { length: 9 }, true, { ma: '#ff0000' }, 0],
    ]);
    expect(legendName(shown[0]!)).toBe('SMA 20');
  });

  it('reads the bars with a candle, a quiet slot none, and lays each output at its bars', () => {
    const bars = barsOf([point(60, 1), point(120), point(180, 3), point(240, 8)]);
    expect(bars.map((b) => [b.time, b.close, b.volume])).toEqual([
      [60, 1, 2],
      [180, 3, 2],
      [240, 8, 2],
    ]);
    const [ind] = shownIndicators([sma(1, 2)]);
    const lines = outputLines(ind!, bars);
    expect(lines).toEqual({ ma: [{ time: 180, value: 2 }, { time: 240, value: 5.5 }] });
    expect(valueAt(lines.ma!, null)).toBe(5.5);
    expect(valueAt(lines.ma!, 180)).toBe(2);
    expect(valueAt(lines.ma!, 60)).toBeNull();
    expect(valueAt(lines.ma!, 120)).toBeNull();
    expect(valueAt([], null)).toBeNull();
  });

  it('adds at the defaults with the next id, to the cap of ten, and never a kind it lacks', () => {
    let list = addIndicator([], 'sma');
    expect(list).toEqual([{ id: 1, kind: 'sma', params: { length: 9 } }]);
    list = addIndicator([sma(4, 20)], 'sma');
    expect(list.map((i) => i.id)).toEqual([4, 5]);
    expect(addIndicator(list, 'later')).toBe(list);
    const full = Array.from({ length: 10 }, (_, i) => sma(i + 1, 9));
    expect(canAdd(full)).toBe(false);
    expect(addIndicator(full, 'sma')).toBe(full);
  });

  it('removes, hides and shows again, and sets inputs and only the colours off their defaults', () => {
    const list = [sma(1, 20), sma(2, 50)];
    expect(removeIndicator(list, 1)).toEqual([sma(2, 50)]);
    const hidden = setHidden(list, 2, true);
    expect(hidden[1]).toEqual(sma(2, 50, { hidden: true }));
    expect(setHidden(hidden, 2, false)[1]).toEqual(sma(2, 50));
    expect(setSettings(list, 1, { length: 30 }, { ma: '#00ff00' })[0]).toEqual(sma(1, 30, { colors: { ma: '#00ff00' } }));
    // Back at the catalog's colour, the saved one goes; an input out of bounds takes the default.
    expect(setSettings([sma(1, 30, { colors: { ma: '#00ff00' } })], 1, { length: 0 }, { ma: '#2962ff' })[0]).toEqual(sma(1, 9));
  });
});

describe("the indicators' legend", () => {
  it("gives each line its name and each output's value at the crosshair's bar or the last, none while hidden", () => {
    const shown = shownIndicators([sma(1, 2), sma(2, 3, { hidden: true })]);
    const lines: Record<number, Record<string, { time: number; value: number }[]>> = { 1: { ma: [{ time: 180, value: 2 }, { time: 240, value: 5.5 }] }, 2: { ma: [{ time: 240, value: 4 }] } };
    const price = (v: number) => `${v.toFixed(1)} c`;
    expect(legendRows(shown, (id) => lines[id] ?? {}, null, price)).toEqual([
      { id: 1, name: 'SMA 2', pane: 0, hidden: false, values: [{ key: 'ma', text: '5.5 c', color: '#2962ff' }] },
      { id: 2, name: 'SMA 3', pane: 0, hidden: true, values: [] },
    ]);
    expect(legendRows(shown, (id) => lines[id] ?? {}, 180, price)[0]!.values[0]!.text).toBe('2.0 c');
    expect(legendRows(shown, (id) => lines[id] ?? {}, 60, price)[0]!.values[0]!.text).toBe('');
  });
});

describe("the indicators' dialogs", () => {
  it('read a typed input only as a number within its bounds, whole for a whole input', () => {
    const length = indicatorDef('sma')!.params[0]!;
    expect(paramFromText(length, '20')).toBe(20);
    expect(paramFromText(length, ' 20 ')).toBe(20);
    for (const t of ['', '0', '1001', '2.5', 'abc', '1e2', '20x', '-5']) expect(paramFromText(length, t)).toBeNull();
    const decimal = { key: 'mult', label: 'Multiplier', min: 0.1, max: 10, default: 2, integer: false };
    expect(paramFromText(decimal, '2.5')).toBe(2.5);
    expect(paramFromText(decimal, '0.05')).toBeNull();
  });

  it('list every indicator for nothing typed, else those whose name or short name has it', () => {
    expect(matchingKinds('').map((d) => d.kind)).toContain('sma');
    expect(matchingKinds('simple').map((d) => d.kind)).toEqual(['sma']);
    expect(matchingKinds(' SMA ').map((d) => d.kind)).toEqual(['sma']);
    expect(matchingKinds('nothing like it')).toEqual([]);
  });

  it('open on `/` with no modifier, never when it is typed into a field', () => {
    const key = (k: string, more: Partial<{ ctrlKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, ...more });
    expect(slashOpens(key('/'), { tagName: 'DIV' })).toBe(true);
    expect(slashOpens(key('/'), null)).toBe(true);
    expect(slashOpens(key('?'), { tagName: 'DIV' })).toBe(false);
    expect(slashOpens(key('/', { ctrlKey: true }), { tagName: 'DIV' })).toBe(false);
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) expect(slashOpens(key('/'), { tagName })).toBe(false);
    expect(slashOpens(key('/'), { tagName: 'DIV', isContentEditable: true })).toBe(false);
  });
});
