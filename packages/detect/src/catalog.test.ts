import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import { defaultParams, indicatorDef, INDICATORS, paramsOf, type IndicatorContext } from './catalog';

/** Days of 24 hours from the epoch, for the tests (the chart's are New York's). */
const DAYS: IndicatorContext = { dayOf: (t) => Math.floor(t / 86_400), from: 0 };

/** A bar whose four prices differ, so an output that reads the wrong one is caught. */
const bar = (time: number, close: number): Bar => ({ time, open: close - 1, high: close + 2, low: close - 2, close, volume: 1 });

describe('the indicator catalog', () => {
  it('has each kind once, with inputs whose defaults are within their bounds, and outputs with a colour', () => {
    const kinds = INDICATORS.map((d) => d.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
    for (const d of INDICATORS) {
      for (const p of d.params) {
        expect(p.default).toBeGreaterThanOrEqual(p.min);
        expect(p.default).toBeLessThanOrEqual(p.max);
        if (p.integer) expect(Number.isInteger(p.default)).toBe(true);
      }
      for (const o of d.outputs) {
        expect(o.color).toMatch(/^#[0-9a-f]{6}$/);
        if (o.belowColor !== undefined) expect(o.style === 'histogram' && /^#[0-9a-f]{6}$/.test(o.belowColor)).toBe(true);
      }
    }
  });

  it('finds an indicator by its kind, and none for a kind it does not have', () => {
    expect(indicatorDef('sma')?.short).toBe('SMA');
    expect(INDICATORS.map((d) => d.kind)).toEqual(['sma', 'ema', 'bb', 'rsi', 'macd', 'atr', 'vwap', 'oi', 'funding', 'premium']);
    expect(indicatorDef('nope')).toBeUndefined();
    expect(indicatorDef('constructor')).toBeUndefined();
  });

  it('reads saved inputs leniently: a missing, out-of-bounds or fractional length takes the default', () => {
    const def = indicatorDef('sma')!;
    expect(defaultParams(def)).toEqual({ length: 9 });
    expect(paramsOf(def, { length: 20 })).toEqual({ length: 20 });
    expect(paramsOf(def, { length: 0 })).toEqual({ length: 9 });
    expect(paramsOf(def, { length: 2.5 })).toEqual({ length: 9 });
    expect(paramsOf(def, { length: 'x' })).toEqual({ length: 9 });
    expect(paramsOf(def, { other: 3 })).toEqual({ length: 9 });
  });

  it('gives every output over the first bars what it gives there over all of them (a live run and a run over history agree)', () => {
    const bars = Array.from({ length: 300 }, (_, i) => bar(60 * (i + 1), 100 + Math.sin(i / 5) * 10 + (i % 7)));
    for (const d of INDICATORS) {
      const p = defaultParams(d);
      const all = d.compute(bars, p, DAYS);
      for (const k of [1, 17, 150, 299]) {
        const head = d.compute(bars.slice(0, k), p, DAYS);
        for (const o of d.outputs) expect(head[o.key], `${d.kind} ${o.key} over ${k} bars`).toEqual(all[o.key]!.slice(0, k));
      }
    }
  });

  it("computes each output over the bars' closes", () => {
    const def = indicatorDef('sma')!;
    const out = def.compute([bar(60, 1), bar(120, 2), bar(180, 6)], { length: 2 }, DAYS);
    expect(out).toEqual({ ma: [null, 1.5, 4] });
  });

  it("VWAP (decision 58, 182a): each bar's typical price weighted by its volume, afresh each day; its bands at the volume-weighted deviation", () => {
    const at = (time: number, high: number, low: number, close: number, volume: number): Bar => ({ time, open: close, high, low, close, volume });
    const bars = [
      at(60, 12, 8, 10, 1), // typical 10: the VWAP 10, no deviation yet
      at(120, 14, 10, 12, 3), // typical 12: (10 + 36) / 4 = 11.5; (100 + 432) / 4 - 11.5² = 0.75, the deviation √0.75
      at(180, 30, 0, 99, 0), // no volume: as it was
      at(86_400 + 60, 21, 19, 20, 2), // the next day: afresh, at 20
      at(2 * 86_400, 5, 5, 5, 0), // a day with no volume yet: none
    ];
    const out = indicatorDef('vwap')!.compute(bars, { mult: 2 }, DAYS);
    const d = Math.sqrt(0.75);
    expect(out.vwap).toEqual([10, 11.5, 11.5, 20, null]);
    expect(out.upper!.map((v) => (v === null ? null : Number(v.toFixed(9))))).toEqual([10, Number((11.5 + 2 * d).toFixed(9)), Number((11.5 + 2 * d).toFixed(9)), 20, null]);
    expect(out.lower![1]).toBeCloseTo(11.5 - 2 * d, 9);
    // A multiplier of 0: no bands. The default is one pair at 1, over hlc3.
    expect(indicatorDef('vwap')!.compute(bars, { mult: 0 }, DAYS).upper).toEqual([null, null, null, null, null]);
    expect(defaultParams(indicatorDef('vwap')!)).toEqual({ mult: 1 });
    // The bars covering a day only from part of the way through (from 60, the day starting at 0): that day blank, the next whole.
    expect(indicatorDef('vwap')!.compute(bars, { mult: 2 }, { ...DAYS, from: 60 }).vwap).toEqual([null, null, null, 20, null]);
  });

  it("the Funding Rate: each bar's, in percent, a perp's own, with four decimals", () => {
    const def = indicatorDef('funding')!;
    expect(def.compute([{ ...bar(60, 1), funding: 0.015 }, bar(120, 2)], {}, DAYS)).toEqual({ funding: [0.015, null] });
    expect([def.perpOnly, def.decimals, indicatorDef('oi')!.perpOnly]).toEqual([true, 4, undefined]);
    const premium = indicatorDef('premium')!;
    expect([premium.compute([{ ...bar(60, 1), premium: -0.01 }, bar(120, 2)], {}, DAYS), premium.perpOnly, premium.decimals]).toEqual([{ premium: [-0.01, null] }, true, 4]);
  });

  it("Open Interest: each bar's, none where a bar has none", () => {
    const out = indicatorDef('oi')!.compute([{ ...bar(60, 1), openInterest: 5272.5 }, bar(120, 2), { ...bar(180, 3), openInterest: 0 }], {}, DAYS);
    expect(out).toEqual({ oi: [5272.5, null, 0] });
  });
});
