import { describe, expect, it } from 'vitest';
import { DETECTORS, detectorDef } from './detectors';

describe('the detector catalog', () => {
  it("has each kind once, each fitting the workspace's word rule, and each pattern once with a label", () => {
    const kinds = DETECTORS.map((d) => d.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
    for (const d of DETECTORS) {
      expect(d.kind).toMatch(/^[a-z][a-zA-Z0-9]{0,31}$/);
      const names = d.patterns.map((p) => p.name);
      expect(new Set(names).size, d.kind).toBe(names.length);
      for (const p of d.patterns) expect(p.label).toMatch(/^[A-Z]{1,3}$/);
    }
    expect(DETECTORS.map((d) => d.kind)).toEqual(['engulfing', 'hammer', 'shootingStar', 'doji', 'stars', 'swings', 'doubleTop', 'headShoulders', 'levels', 'trendlines', 'channels', 'rsiDivergence', 'macdDivergence', 'squeeze', 'rangeBreakout']);
  });

  it('finds a detector by its kind, and none for a kind it does not have', () => {
    expect(detectorDef('doji')?.name).toBe('Doji');
    expect(detectorDef('constructor')).toBeUndefined();
  });
});
