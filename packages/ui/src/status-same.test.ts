import { describe, expect, it } from 'vitest';
import type { Environment, KeyStatus } from '@improvedbroccoli/protocol';
import { resultStillApplies } from './status-same';

function status(over: Partial<KeyStatus> = {}): KeyStatus {
  return {
    environment: 'production',
    capability: 'read-only',
    readFingerprint: 'ab12',
    tradingFingerprint: null,
    attestation: { level: 'ok', expiresAt: 1_800_000_000, checkedAt: 1_700_000_000 },
    problem: null,
    synthetic: false,
    syntheticKeyId: null,
    makesTradingKey: true,
    ...over,
  };
}

describe('resultStillApplies', () => {
  it('keeps the result when the status was rebroadcast with equal content (a new object)', () => {
    expect(resultStillApplies(status(), status())).toBe(true);
  });

  it('keeps the result across a back-to-back broadcast that has the same content', () => {
    const a = status();
    const b = { ...a, attestation: { ...a.attestation } };
    expect(b).not.toBe(a);
    expect(resultStillApplies(a, b)).toBe(true);
    expect(resultStillApplies(b, a)).toBe(true);
  });

  it('keeps the result when the same object is shown', () => {
    const a = status();
    expect(resultStillApplies(a, a)).toBe(true);
  });

  it('hides the result when the status changed', () => {
    expect(resultStillApplies(status(), status({ readFingerprint: 'cd34' }))).toBe(false);
    expect(resultStillApplies(status(), status({ problem: 'The key was not accepted.' }))).toBe(false);
    expect(resultStillApplies(status(), status({ capability: 'trading' }))).toBe(false);
    expect(resultStillApplies(status(), status({ environment: 'demo' as unknown as Environment }))).toBe(false);
    expect(resultStillApplies(status({ environment: 'demo' as unknown as Environment }), status())).toBe(false);
    expect(resultStillApplies(status(), status({ makesTradingKey: false }))).toBe(false);
    expect(resultStillApplies(status(), status({ attestation: { level: 'expired', expiresAt: 1_800_000_000, checkedAt: 1_700_000_000 } }))).toBe(false);
  });

  it('handles a missing status on either side', () => {
    expect(resultStillApplies(null, null)).toBe(true);
    expect(resultStillApplies(null, status())).toBe(false);
    expect(resultStillApplies(status(), null)).toBe(false);
  });
});
