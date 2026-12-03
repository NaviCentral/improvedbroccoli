import { describe, expect, it } from 'vitest';
import type { Bar } from './bar';
import { defaultParams, indicatorDef, INDICATORS, paramsOf } from './catalog';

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
    expect(INDICATORS.map((d) => d.kind)).toEqual(['sma', 'ema', 'bb', 'rsi', 'macd', 'atr']);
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
      const all = d.compute(bars, p);
      for (const k of [1, 17, 150, 299]) {
        const head = d.compute(bars.slice(0, k), p);
        for (const o of d.outputs) expect(head[o.key], `${d.kind} ${o.key} over ${k} bars`).toEqual(all[o.key]!.slice(0, k));
      }
    }
  });

  it("computes each output over the bars' closes", () => {
    const def = indicatorDef('sma')!;
    const out = def.compute([bar(60, 1), bar(120, 2), bar(180, 6)], { length: 2 });
    expect(out).toEqual({ ma: [null, 1.5, 4] });
  });
});
