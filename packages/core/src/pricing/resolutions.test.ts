import { describe, expect, it } from 'vitest';
import { bundledResolutions, mergeResolutions, parseResolutions, resolutionFor, type Resolutions } from './resolutions';
import committedReal from './series-resolutions.json';
import committedSynthetic from './synthetic-resolutions.json';

// Synthetic tickers only.
const entry = (over: Record<string, unknown> = {}) => ({ series: 'KXSYNA', resolution: '1', source: 'invented for a test', checked: '2026-11-11', ...over });
const file = (...entries: unknown[]) => ({ version: 1, entries });
const resolutionOf = (f: Resolutions, ticker: string) => resolutionFor(f, ticker)?.resolutionText ?? null;

describe('the committed resolutions files', () => {
  it('are valid, so CI fails before an invalid one can ship', () => {
    const real = parseResolutions(committedReal);
    expect(real.valid ? [] : real.problems).toEqual([]);
    const synthetic = parseResolutions(committedSynthetic);
    expect(synthetic.valid ? [] : synthetic.problems).toEqual([]);
  });

  it('keep the fake series out of the real list, and add them only with the synthetic events on', () => {
    const real = parseResolutions(committedReal);
    expect(real.valid && real.entries.every((e) => !(e.series ?? e.pattern ?? '').startsWith('KXSYN'))).toBe(true);
    expect(resolutionOf(bundledResolutions({ syntheticEvents: false }), 'KXSYNHIGH')).toBeNull();
    const withFake = bundledResolutions({ syntheticEvents: true });
    expect(withFake.valid).toBe(true);
    expect(resolutionOf(withFake, 'KXSYNHIGH')).toBe('1');
    expect(resolutionOf(withFake, 'KXSYNCOIN')).toBe('0.01');
  });
});

describe('reading a resolutions file', () => {
  it('reads every field, the resolution exactly', () => {
    const f = parseResolutions(file(entry({ unit: '°F', note: 'a note' }), { pattern: 'KXSYNB*', resolution: '0.01', source: 's', checked: '2026-02-28' }));
    expect(f).toEqual({
      valid: true,
      entries: [
        { series: 'KXSYNA', pattern: null, resolution: { units: 1n, scale: 0 }, resolutionText: '1', unit: '°F', source: 'invented for a test', checked: '2026-11-11', note: 'a note' },
        { series: null, pattern: 'KXSYNB*', resolution: { units: 1n, scale: 2 }, resolutionText: '0.01', unit: null, source: 's', checked: '2026-02-28', note: null },
      ],
    });
    expect(parseResolutions(file()).valid).toBe(true); // no entries: valid, and no series has a resolution
  });

  it('accepts plain decimals greater than 0', () => {
    for (const r of ['1', '0.1', '0.01', '0.00001', '10', '2.5', '0.50']) expect(parseResolutions(file(entry({ resolution: r }))).valid, r).toBe(true);
  });

  it('makes the whole file invalid for a resolution of zero, a leading zero, a sign, an exponent or anything not a plain decimal', () => {
    for (const r of ['0', '0.0', '0.00', '01', '00.1', '-1', '+1', '1e-2', '0.10.1', '.5', '1.', ' 1', '', 1, 0.01, null]) {
      const f = parseResolutions(file(entry({ series: 'KXSYNGOOD' }), entry({ resolution: r })));
      expect(f.valid, String(r)).toBe(false);
      expect(resolutionOf(f, 'KXSYNGOOD'), String(r)).toBeNull(); // no series has a resolution, the valid entry's included
    }
  });

  it('makes the whole file invalid for a missing, empty or overlong source, or a bad date', () => {
    const { source: _, ...noSource } = entry();
    const { checked: __, ...noDate } = entry();
    const bad: unknown[] = [
      noSource,
      entry({ source: '' }),
      entry({ source: '   ' }),
      entry({ source: ' \t\n\u00a0 ' }), // spaces of every kind
      entry({ source: 'x'.repeat(501) }),
      noDate,
      entry({ checked: '2026-11-31' }),
      entry({ checked: '2026-1-11' }),
      entry({ checked: '11/11/2026' }),
    ];
    for (const b of bad) expect(parseResolutions(file(b)).valid, JSON.stringify(b).slice(0, 80)).toBe(false);
    expect(parseResolutions(file(entry({ source: 'x'.repeat(500) }))).valid).toBe(true);
  });

  it('makes the whole file invalid for an unknown key, at either level, or a unit or note that is not text', () => {
    expect(parseResolutions(file(entry({ extra: 1 }))).valid).toBe(false);
    expect(parseResolutions(file(entry({ Resolution: '1' }))).valid).toBe(false);
    expect(parseResolutions({ ...file(entry()), comment: 'x' }).valid).toBe(false);
    expect(parseResolutions(file(entry({ unit: 1 }))).valid).toBe(false);
    expect(parseResolutions(file(entry({ note: null }))).valid).toBe(false);
  });

  it('makes the whole file invalid for a bad shape: no version 1, no list, an entry not an object', () => {
    expect(parseResolutions({ version: 2, entries: [] }).valid).toBe(false);
    expect(parseResolutions({ entries: [] }).valid).toBe(false);
    expect(parseResolutions({ version: 1 }).valid).toBe(false);
    expect(parseResolutions({ version: 1, entries: {} }).valid).toBe(false);
    expect(parseResolutions(file('KXSYNA')).valid).toBe(false);
    expect(parseResolutions(file([entry()])).valid).toBe(false);
    for (const top of [null, [], 'x', 1]) expect(parseResolutions(top).valid).toBe(false);
  });

  it('needs exactly one of series and pattern, each in its form', () => {
    const { series: _, ...neither } = entry();
    expect(parseResolutions(file(neither)).valid).toBe(false);
    expect(parseResolutions(file(entry({ pattern: 'KXSYNA*' }))).valid).toBe(false); // both
    for (const s of ['kxsyna', 'KXSYN*', '-KXSYN', 'KX SYN', '', 7]) expect(parseResolutions(file(entry({ series: s }))).valid, String(s)).toBe(false);
    const asPattern = (p: unknown) => parseResolutions(file({ pattern: p, resolution: '1', source: 's', checked: '2026-11-11' })).valid;
    for (const p of ['KX*A', '*KXA', 'KXA**', '*', 'kxa*', '']) expect(asPattern(p), p).toBe(false); // a `*` that isn't last, or alone
    expect(asPattern('KXA')).toBe(true); // a pattern without `*` is valid
    expect(asPattern('KX-A_1*')).toBe(true);
  });

  it('makes the whole file invalid for two entries for one series or one pattern', () => {
    expect(parseResolutions(file(entry(), entry({ resolution: '0.1' }))).valid).toBe(false);
    const p = (pattern: string) => ({ pattern, resolution: '1', source: 's', checked: '2026-11-11' });
    expect(parseResolutions(file(p('KXA*'), p('KXA*'))).valid).toBe(false);
    expect(parseResolutions(file(entry({ series: 'KXA' }), p('KXA'))).valid).toBe(false); // both name KXA exactly
    expect(parseResolutions(file(p('KXA*'), p('KXA'), entry({ series: 'KXAB' }))).valid).toBe(true);
  });
});

describe('looking up a series', () => {
  const p = (pattern: string, resolution: string) => ({ pattern, resolution, source: 's', checked: '2026-11-11' });

  it('prefers an entry naming the series exactly to a pattern', () => {
    const f = parseResolutions(file(p('KXAB*', '0.1'), entry({ series: 'KXABC', resolution: '1' })));
    expect(resolutionOf(f, 'KXABC')).toBe('1');
    expect(resolutionOf(f, 'KXABD')).toBe('0.1');
  });

  it('takes the matching pattern with the longest prefix, in either order', () => {
    for (const f of [parseResolutions(file(p('KXA*', '1'), p('KXAB*', '0.01'))), parseResolutions(file(p('KXAB*', '0.01'), p('KXA*', '1')))]) {
      expect(resolutionOf(f, 'KXABC')).toBe('0.01');
      expect(resolutionOf(f, 'KXAC')).toBe('1');
      expect(resolutionOf(f, 'KXAB')).toBe('0.01'); // the prefix itself matches
    }
  });

  it('gives no resolution without a match', () => {
    const f = parseResolutions(file(entry({ series: 'KXA' }), p('KXB*', '1')));
    expect(resolutionFor(f, 'KXC')).toBeNull();
    expect(resolutionFor(f, 'KX')).toBeNull();
    expect(resolutionFor(f, 'KXAB')).toBeNull(); // a series entry isn't a prefix
  });

  it('does not match a pattern without `*` as a prefix', () => {
    const f = parseResolutions(file(p('KXA', '0.5')));
    expect(resolutionFor(f, 'KXA')?.resolutionText).toBe('0.5');
    expect(resolutionFor(f, 'KXAB')).toBeNull();
  });

  it('matches a pattern without `*` only to that ticker, ahead of a `*` pattern', () => {
    const f = parseResolutions(file(p('KXA', '0.5'), p('KXA*', '1')));
    expect(resolutionOf(f, 'KXA')).toBe('0.5');
    expect(resolutionOf(f, 'KXAB')).toBe('1');
  });

  it('gives no series a resolution when the file is invalid', () => {
    const f = parseResolutions(file(entry({ series: 'KXA' }), entry({ series: 'KXB', resolution: '0' })));
    expect(f.valid).toBe(false);
    expect(f.valid ? [] : f.problems).toEqual(['entries[1].resolution: must be greater than 0']);
    expect(resolutionFor(f, 'KXA')).toBeNull();
  });
});

describe('adding the fake series to the real list', () => {
  it('keeps both files valid only when no entry collides, and fails as a whole otherwise', () => {
    const a = parseResolutions(file(entry({ series: 'KXA' })));
    const b = parseResolutions(file(entry({ series: 'KXSYNB' })));
    const merged = mergeResolutions(a, b);
    expect(resolutionOf(merged, 'KXA')).toBe('1');
    expect(resolutionOf(merged, 'KXSYNB')).toBe('1');
    expect(mergeResolutions(a, a).valid).toBe(false);
    expect(mergeResolutions(a, parseResolutions(file(entry({ resolution: '0' })))).valid).toBe(false);
    expect(resolutionFor(mergeResolutions(parseResolutions({}), b), 'KXSYNB')).toBeNull();
  });
});
