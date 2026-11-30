import { describe, expect, it } from 'vitest';
import { PAYS } from './pricing-test-support';
import { HALF_UNITS_PER_DOLLAR, isOld, payoutWithheld, proofCovers, ROW_MAX_AGE, type PayoutResult, type ProofKey, type ProofResult } from './types';

// The shared gates. Synthetic tickers only.

const FRACTION: PayoutResult = { kind: 'fraction', reason: 'notional' };
const UNKNOWN: PayoutResult = { kind: 'unknown', fields: ['notional_value'] };

describe('payoutWithheld', () => {
  it('lets a set pass only when every market pays $1', () => {
    expect(payoutWithheld([PAYS, PAYS])).toBeNull();
    expect(payoutWithheld([])).toBeNull();
  });

  it('says "not $1" for a known fraction, and "unknown" for a field it could not read', () => {
    expect(payoutWithheld([PAYS, FRACTION])).toBe('not-one-dollar');
    expect(payoutWithheld([PAYS, UNKNOWN])).toBe('payout-unknown');
  });

  it('puts a known fraction before an unknown one, whatever their order', () => {
    expect(payoutWithheld([UNKNOWN, FRACTION])).toBe('not-one-dollar');
    expect(payoutWithheld([FRACTION, UNKNOWN])).toBe('not-one-dollar');
    expect(payoutWithheld(new Set([UNKNOWN, PAYS]))).toBe('payout-unknown'); // any iterable
  });
});

describe('shared constants and the freshness test', () => {
  it('counts 20,000 half-cent units to the dollar', () => {
    expect(HALF_UNITS_PER_DOLLAR).toBe(20000);
  });

  it('calls a row old only past the limit: exactly an hour old is not old yet', () => {
    const now = 1_800_000_000;
    expect(isOld(now, now)).toBe(false);
    expect(isOld(now - ROW_MAX_AGE, now)).toBe(false);
    expect(isOld(now - ROW_MAX_AGE - 1, now)).toBe(true);
  });

  it('calls a time that is not a number old, whichever argument it is', () => {
    expect(isOld(Number.NaN, 1_800_000_000)).toBe(true);
    expect(isOld(1_800_000_000, Number.NaN)).toBe(true);
  });
});

describe('proofCovers', () => {
  const key = (ticker: string, strikeType: string | null = 'between', floorStrike: string | null = '1', capStrike: string | null = '2'): ProofKey => ({ ticker, strikeType, floorStrike, capStrike });
  const proven = (keys: ProofKey[]): ProofResult => ({ kind: 'proven', checked: keys.map((k) => k.ticker), readAt: 1_800_000_000, keys });
  const A = key('A');
  const B = key('B', 'greater', '5', null);
  const C = key('C', 'less', null, '0');

  it('holds for exactly the markets the proof checked, in any order', () => {
    expect(proofCovers(proven([A, B, C]), [C, A, B])).toBe(true);
  });

  it('does not hold when the proof lists a market twice and the given set has another market of the same count', () => {
    // the sizes match (3 and 3) and every proof key is among the given ones, but C was never checked
    expect(proofCovers(proven([A, A, B]), [A, B, C])).toBe(false);
    expect(proofCovers(proven([B, A, B]), [A, B, C])).toBe(false);
  });

  it('returns a plain boolean', () => {
    expect(proofCovers(proven([A]), [A])).toBe(true);
    expect(proofCovers({ kind: 'not-proven', reason: 'grid' }, [A])).toBe(false);
  });

  it('does not hold for a set with a market more, a market fewer or another market', () => {
    expect(proofCovers(proven([A, B]), [A, B, C])).toBe(false);
    expect(proofCovers(proven([A, B, C]), [A, B])).toBe(false);
    expect(proofCovers(proven([A, B, C]), [A, B, key('D')])).toBe(false);
  });

  it('does not hold when either list names a market twice, though the sets are equal', () => {
    expect(proofCovers(proven([A, A, B]), [A, B])).toBe(false);
    expect(proofCovers(proven([A, B]), [A, A, B])).toBe(false);
    expect(proofCovers(proven([A, A]), [A, A])).toBe(false);
  });

  it('does not hold once any strike field of a market has changed since the proof', () => {
    const proof = proven([A, B, C]);
    expect(proofCovers(proof, [A, B, { ...C, strikeType: 'less_or_equal' }])).toBe(false);
    expect(proofCovers(proof, [A, { ...B, floorStrike: '6' }, C])).toBe(false);
    expect(proofCovers(proof, [{ ...A, capStrike: '3' }, B, C])).toBe(false);
    expect(proofCovers(proof, [A, B, { ...C, capStrike: null }])).toBe(false);
    expect(proofCovers(proof, [A, { ...B, strikeType: null }, C])).toBe(false);
    expect(proofCovers(proof, [A, B, { ...C }])).toBe(true); // equal values, another object
  });

  it('does not hold for a proof that is not a proof', () => {
    expect(proofCovers({ kind: 'not-proven', reason: 'grid' }, [])).toBe(false);
    expect(proofCovers({ kind: 'not-proven', reason: 'skipped-markets' }, [A])).toBe(false);
  });
});
