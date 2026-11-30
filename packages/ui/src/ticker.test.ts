import { describe, expect, it } from 'vitest';
import { isTicker } from '@improvedbroccoli/protocol';
import { checkTicker } from './ticker';

describe('checkTicker', () => {
  it('trims and upper-cases', () => {
    expect(checkTicker('  kxtest-26jan01-t50 ')).toEqual({ ok: true, ticker: 'KXTEST-26JAN01-T50' });
  });
  it('accepts dots and underscores', () => {
    expect(checkTicker('a.b_c-1')).toEqual({ ok: true, ticker: 'A.B_C-1' });
  });
  it('asks for a ticker when empty', () => {
    expect(checkTicker('   ')).toEqual({ ok: false, message: 'Type a market ticker.' });
  });
  it('refuses spaces, slashes, other characters and a leading separator', () => {
    for (const bad of ['KX TEST', '../x', 'KX/1', 'KX$', '-KX', '.KX', 'KXé', 'K\nX', 'Kß1', 'Kı1', 'ﬁ1', 'ＫＸ１']) {
      expect(checkTicker(bad).ok, bad).toBe(false);
    }
  });
  it('refuses a letter that upper-cases into other letters, with the same short message', () => {
    for (const bad of ['Kß1', 'kı1']) expect(checkTicker(bad)).toEqual({ ok: false, message: 'A ticker holds only letters, digits, hyphens, dots and underscores.' });
  });
  it('refuses more than 100 characters and accepts exactly 100', () => {
    expect(checkTicker('A'.repeat(100)).ok).toBe(true);
    expect(checkTicker('A'.repeat(101)).ok).toBe(false);
  });
  it("agrees with the core's own check on what it accepts", () => {
    // The box also refuses non-ASCII input before upper-casing, which the core's check (run on what is sent) never sees: a letter that
    // upper-cases into plain ones ("ß", "ı", "ﬁ") would pass the core's check, so for those the box must be the stricter one.
    const nonAscii = ['Kß1', 'Kı1', 'ﬁ1', 'ＫＸ１', 'KXé'];
    for (const input of ['KX-1', 'kx-1', 'KX 1', '../a', 'A'.repeat(100), 'A'.repeat(101), '_A', 'A_', 'a.b', 'KX\t1', '', '   ', '-', 'a'.repeat(101), ...nonAscii]) {
      const r = checkTicker(input);
      if (r.ok) expect(isTicker(r.ticker), input).toBe(true);
      else if (nonAscii.includes(input)) expect(r.ok, input).toBe(false);
      else expect(isTicker(input.trim().toUpperCase()), input).toBe(false);
    }
  });
});
