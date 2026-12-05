import { describe, expect, it } from 'vitest';
import type { WorkspaceIndicator } from '@improvedbroccoli/protocol';
import type { ChartPoint } from './bar-grid';
import { indicatorDef } from '@improvedbroccoli/detect';
import { addIndicator, barsOf, canAdd, chartDays, colorSlots, fromTemplate, legendName, legendRows, matchingKinds, outputLines, paramFromText, removeIndicator, setHidden, setSettings, shownIndicators, slashOpens, valueAt, valueColor } from './indicator-model';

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
    const lines = outputLines(ind!, bars, 0);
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

describe("the chart's days for VWAP (decision 58, 182a)", () => {
  it("are New York's, as the chart's 1d bars (and Kalshi's perp daily candles) divide time: in December, from 05:00 UTC", () => {
    const utc = (iso: string) => Date.parse(iso) / 1000;
    const day = (iso: string) => chartDays(0).dayOf(utc(iso));
    expect(day('2026-12-03T05:00:00Z')).toBe(day('2026-12-04T04:59:00Z'));
    expect(day('2026-12-04T04:59:00Z')).not.toBe(day('2026-12-04T05:00:00Z'));
    // In July, New York is four hours behind: the day starts at 04:00 UTC.
    expect(day('2026-07-04T03:59:00Z')).not.toBe(day('2026-07-04T04:00:00Z'));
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
    // A plain value with two decimals (RSI's), or its indicator's own (the funding rate's four, in percent).
    const plain = shownIndicators([{ id: 3, kind: 'rsi', params: {} }, { id: 4, kind: 'funding', params: {} }]);
    const plainLines: Record<number, Record<string, { time: number; value: number }[]>> = { 3: { rsi: [{ time: 60, value: 61.234 }] }, 4: { funding: [{ time: 60, value: 0.015 }] } };
    const rows = legendRows(plain, (id) => plainLines[id] ?? {}, null, price);
    expect(rows.map((r) => r.values[0]!.text)).toEqual(['61.23', '0.0150']);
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
    expect(matchingKinds('', true).map((d) => d.kind)).toContain('sma');
    expect(matchingKinds('simple', true).map((d) => d.kind)).toEqual(['sma']);
    expect(matchingKinds(' SMA ', true).map((d) => d.kind)).toEqual(['sma']);
    expect(matchingKinds('nothing like it', true)).toEqual([]);
    // A perp's own (the funding rate) is offered on a perp's chart only; open interest on both.
    expect([matchingKinds('funding', true).map((d) => d.kind), matchingKinds('funding', false), matchingKinds('open interest', false).map((d) => d.kind)]).toEqual([['funding'], [], ['oi']]);
  });

  it("give a template's indicators (decision 60, 197a) with their settings and ids from 1, a perp's own left out on an event market's chart", () => {
    const template: WorkspaceIndicator[] = [
      { id: 7, kind: 'sma', params: { length: 9 }, colors: { value: '#ff0000' } },
      { id: 3, kind: 'funding', params: {} },
      { id: 9, kind: 'rsi', params: { length: 14 }, hidden: true as const },
    ];
    expect(fromTemplate(template, true)).toEqual([
      { id: 1, kind: 'sma', params: { length: 9 }, colors: { value: '#ff0000' } },
      { id: 2, kind: 'funding', params: {} },
      { id: 3, kind: 'rsi', params: { length: 14 }, hidden: true },
    ]);
    expect(fromTemplate(template, false).map((i) => [i.id, i.kind])).toEqual([[1, 'sma'], [2, 'rsi']]);
    // Its own objects: the template is never changed through a tab.
    const applied = fromTemplate(template, true);
    applied[0]!.params.length = 50;
    expect(template[0]!.params.length).toBe(9);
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

describe('indicators in panes (step 2)', () => {
  const ind = (id: number, kind: string, more: Partial<WorkspaceIndicator> = {}): WorkspaceIndicator => ({ id, kind, params: {}, ...more });

  it('number the panes in the list order, the price ones staying on the price, and a removal renumbers the later ones', () => {
    const list = [ind(1, 'rsi'), ind(2, 'sma'), ind(3, 'macd'), ind(4, 'atr'), ind(5, 'bb')];
    expect(shownIndicators(list).map((s) => [s.def.kind, s.pane])).toEqual([['rsi', 1], ['sma', 0], ['macd', 2], ['atr', 3], ['bb', 0]]);
    expect(shownIndicators(removeIndicator(list, 1)).map((s) => [s.def.kind, s.pane])).toEqual([['sma', 0], ['macd', 1], ['atr', 2], ['bb', 0]]);
  });

  it("write RSI's values plainly and MACD's and ATR's as prices; a histogram's bar below zero in its own colour", () => {
    const shown = shownIndicators([ind(1, 'rsi'), ind(2, 'macd', { colors: { histogramBelow: '#123456' } })]);
    const lines: Record<number, Record<string, { time: number; value: number }[]>> = {
      1: { rsi: [{ time: 60, value: 70.5321 }] },
      2: { histogram: [{ time: 60, value: -1.5 }], macd: [{ time: 60, value: 2 }], signal: [{ time: 60, value: 3.5 }] },
    };
    const price = (v: number) => `p${v}`;
    const rows = legendRows(shown, (id) => lines[id] ?? {}, null, price);
    expect(rows[0]!.values).toEqual([{ key: 'rsi', text: '70.53', color: '#7e57c2' }]);
    expect(rows[0]!.name).toBe('RSI 14');
    expect(rows[1]!.name).toBe('MACD 12 26 9');
    expect(rows[1]!.values).toEqual([
      { key: 'histogram', text: 'p-1.5', color: '#123456' },
      { key: 'macd', text: 'p2', color: '#2962ff' },
      { key: 'signal', text: 'p3.5', color: '#ff6d00' },
    ]);
  });

  it("list every colour, a histogram's below-zero one after its own, and save only those off their defaults", () => {
    const macdDef = indicatorDef('macd')!;
    expect(colorSlots(macdDef).map((c) => c.key)).toEqual(['histogram', 'histogramBelow', 'macd', 'signal']);
    const set = setSettings([ind(1, 'macd')], 1, { fast: 5, slow: 35, signal: 5 }, { histogram: '#26a69a', histogramBelow: '#000000', macd: '#2962ff', signal: '#ff6d00' });
    expect(set[0]).toEqual({ id: 1, kind: 'macd', params: { fast: 5, slow: 35, signal: 5 }, colors: { histogramBelow: '#000000' } });
    expect(valueColor(shownIndicators(set)[0]!, macdDef.outputs[0]!, 0)).toBe('#26a69a');
  });
});
