import { describe, expect, it } from 'vitest';
import type { Environment, KeyStatus } from '@improvedbroccoli/protocol';
import {
  attestationText,
  cleanKeyId,
  keysHeldText,
  outcomeResult,
  outcomeText,
  setupIntroText,
  setupSuccessText,
} from './key-panel-text';

const STATUS: KeyStatus = {
  environment: 'production',
  capability: 'trading',
  readFingerprint: 'ab12',
  tradingFingerprint: 'cd34',
  attestation: { level: 'ok', expiresAt: 1_800_000_000, checkedAt: 1_790_000_000 },
  problem: null,
  synthetic: false,
  syntheticKeyId: null,
  makesTradingKey: true,
};

// 1_800_000_000 is 2027-01-15 08:00:00 UTC; NOW is well before it.
const NOW = 1_790_000_000;

describe('keysHeldText', () => {
  it('shows both fingerprints', () => {
    expect(keysHeldText(STATUS)).toBe('Read key …ab12 · Trading key …cd34');
  });
  it('shows one, or none', () => {
    expect(keysHeldText({ readFingerprint: 'ab12', tradingFingerprint: null })).toBe('Read key …ab12');
    expect(keysHeldText({ readFingerprint: null, tradingFingerprint: null })).toBe('No keys on this computer');
  });
});

describe('attestationText', () => {
  it('says not checked yet when unknown and never checked', () => {
    expect(attestationText({ level: 'unknown', expiresAt: null, checkedAt: null }, NOW)).toBe('not checked yet');
    expect(attestationText(null, NOW)).toBe('not checked yet');
    expect(attestationText(undefined, NOW)).toBe('not checked yet');
  });
  it('gives the level and the UTC date', () => {
    expect(attestationText(STATUS.attestation, NOW)).toBe('verified until 2027-01-15 UTC');
    expect(attestationText({ level: 'warn', expiresAt: 1_800_000_000, checkedAt: null }, NOW)).toBe('expires soon (2027-01-15 UTC)');
    expect(attestationText({ level: 'expired', expiresAt: 1_800_000_000, checkedAt: null }, NOW)).toBe('expired on 2027-01-15 UTC');
  });
  it('copes with a missing date', () => {
    expect(attestationText({ level: 'ok', expiresAt: null, checkedAt: null }, NOW)).toBe('verified');
    expect(attestationText({ level: 'warn', expiresAt: null, checkedAt: null }, NOW)).toBe('expires soon');
    expect(attestationText({ level: 'expired', expiresAt: null, checkedAt: null }, NOW)).toBe('expired');
    expect(attestationText({ level: 'unknown', expiresAt: null, checkedAt: 1_790_000_000 }, NOW)).toMatch(/last checked 2026-.* UTC/);
  });
  it('gives no date for a NaN or non-finite one', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(attestationText({ level: 'ok', expiresAt: bad, checkedAt: null }, NOW)).toBe('verified');
      expect(attestationText({ level: 'warn', expiresAt: bad, checkedAt: null }, NOW)).toBe('expires soon');
      expect(attestationText({ level: 'expired', expiresAt: bad, checkedAt: null }, NOW)).toBe('expired');
      expect(attestationText({ level: 'unknown', expiresAt: null, checkedAt: bad }, NOW)).toBe('not checked yet');
    }
  });
  it('uses the UTC date near midnight', () => {
    const lastSecond = Date.UTC(2027, 0, 15, 23, 59, 59) / 1000;
    expect(attestationText({ level: 'ok', expiresAt: lastSecond, checkedAt: null }, NOW)).toBe('verified until 2027-01-15 UTC');
    expect(attestationText({ level: 'ok', expiresAt: lastSecond + 1, checkedAt: null }, NOW)).toBe('verified until 2027-01-16 UTC');
    const checked = Date.UTC(2026, 11, 31, 23, 59, 59) / 1000;
    expect(attestationText({ level: 'unknown', expiresAt: null, checkedAt: checked }, NOW)).toBe('result unknown (last checked 2026-12-31 UTC)');
  });
  it('shows a date already past as expired, whatever the last level said', () => {
    const after = 1_800_000_001;
    expect(attestationText({ level: 'ok', expiresAt: 1_800_000_000, checkedAt: null }, after)).toBe('expired on 2027-01-15 UTC');
    expect(attestationText({ level: 'warn', expiresAt: 1_800_000_000, checkedAt: null }, after)).toBe('expired on 2027-01-15 UTC');
    expect(attestationText({ level: 'unknown', expiresAt: 1_800_000_000, checkedAt: 1_790_000_000 }, after)).toBe('expired on 2027-01-15 UTC');
  });
  it('counts the expiry second itself as expired, and the second before as not', () => {
    expect(attestationText({ level: 'ok', expiresAt: 1_800_000_000, checkedAt: null }, 1_800_000_000)).toBe('expired on 2027-01-15 UTC');
    expect(attestationText({ level: 'ok', expiresAt: 1_800_000_000, checkedAt: null }, 1_799_999_999)).toBe('verified until 2027-01-15 UTC');
  });
  it('ignores a non-finite current time', () => {
    expect(attestationText(STATUS.attestation, Number.NaN)).toBe('verified until 2027-01-15 UTC');
  });
});

describe('cleanKeyId', () => {
  it('trims', () => {
    expect(cleanKeyId('  abc-123 \n')).toBe('abc-123');
    expect(cleanKeyId('   ')).toBe('');
  });
});

describe('outcomeText', () => {
  it('says keys are set up', () => {
    expect(outcomeText({ ok: true, status: STATUS })).toBe('Keys set up.');
    expect(outcomeText({ ok: true, status: STATUS, oldKeysLeft: 0 })).toBe('Keys set up.');
  });
  it('mentions old keys left, singular and plural', () => {
    expect(outcomeText({ ok: true, status: STATUS, oldKeysLeft: 1 })).toBe(
      "Keys set up. 1 old improvedbroccoli key is still on Kalshi: delete it on Kalshi's API keys page.",
    );
    expect(outcomeText({ ok: true, status: STATUS, oldKeysLeft: 2 })).toBe(
      "Keys set up. 2 old improvedbroccoli keys are still on Kalshi: delete them on Kalshi's API keys page.",
    );
  });
  it('says when the full-access key could not be deleted (decision 29), after any old keys left', () => {
    const LEFT = "The full-access key you used may still be on Kalshi: improvedbroccoli couldn't confirm it was deleted, so delete it on Kalshi's API keys page if it's there.";
    expect(outcomeText({ ok: true, status: STATUS, setupKeyLeft: true })).toBe(`Keys set up. ${LEFT}`);
    expect(outcomeText({ ok: true, status: STATUS, oldKeysLeft: 1, setupKeyLeft: true })).toBe(
      `Keys set up. 1 old improvedbroccoli key is still on Kalshi: delete it on Kalshi's API keys page. ${LEFT}`,
    );
    expect(outcomeText({ ok: true, status: STATUS, setupKeyLeft: false })).toBe('Keys set up.');
  });
  it('gives the failure message, or says main did not accept', () => {
    expect(outcomeText({ ok: false, message: 'Kalshi did not accept the key.' })).toBe('Kalshi did not accept the key.');
    expect(outcomeText(null)).toBe('Main did not accept the request.');
  });
  it('words a removal with its own success text', () => {
    expect(outcomeText({ ok: true, status: STATUS }, 'Keys removed from this computer.')).toBe('Keys removed from this computer.');
  });
});

describe('setupSuccessText', () => {
  it('says "Read key set up." when only the read key is held', () => {
    expect(setupSuccessText({ readFingerprint: 'ab12', tradingFingerprint: null })).toBe('Read key set up.');
  });
  it('says "Keys set up." when both keys, the trading key only, or neither is held', () => {
    expect(setupSuccessText({ readFingerprint: 'ab12', tradingFingerprint: 'cd34' })).toBe('Keys set up.');
    expect(setupSuccessText({ readFingerprint: null, tradingFingerprint: 'cd34' })).toBe('Keys set up.');
    expect(setupSuccessText({ readFingerprint: null, tradingFingerprint: null })).toBe('Keys set up.');
  });
  it('is chosen from the outcome status by outcomeText and outcomeResult', () => {
    const readOnly: KeyStatus = { ...STATUS, capability: 'read-only', tradingFingerprint: null };
    expect(outcomeText({ ok: true, status: readOnly }, setupSuccessText)).toBe('Read key set up.');
    expect(outcomeText({ ok: true, status: STATUS }, setupSuccessText)).toBe('Keys set up.');
    expect(outcomeText({ ok: true, status: readOnly, oldKeysLeft: 1 }, setupSuccessText)).toBe(
      "Read key set up. 1 old improvedbroccoli key is still on Kalshi: delete it on Kalshi's API keys page.",
    );
    expect(outcomeResult({ ok: true, status: readOnly }, setupSuccessText)).toEqual({ text: 'Read key set up.', failed: false });
    expect(outcomeResult({ ok: false, message: 'No.' }, setupSuccessText)).toEqual({ text: 'No.', failed: true });
  });
});

describe('outcomeResult', () => {
  it('marks a success as not failed', () => {
    expect(outcomeResult({ ok: true, status: STATUS })).toEqual({ text: 'Keys set up.', failed: false });
  });
  it('marks a refusal and a missing answer as failed', () => {
    expect(outcomeResult({ ok: false, message: 'improvedbroccoli is closing' })).toEqual({ text: 'improvedbroccoli is closing', failed: true });
    expect(outcomeResult(null)).toEqual({ text: 'Main did not accept the request.', failed: true });
    expect(outcomeResult(undefined).failed).toBe(true);
  });
});

describe('setupIntroText', () => {
  const MAKES: Pick<KeyStatus, 'synthetic' | 'syntheticKeyId' | 'makesTradingKey'> = { synthetic: false, syntheticKeyId: null, makesTradingKey: true };
  const READ_ONLY = { ...MAKES, makesTradingKey: false };
  const OTHER = 'demo' as unknown as Environment;
  const START_OTHER = "Make a full-access key on Kalshi's API keys page for this environment, then type its ID here; you'll pick its private-key file next. ";
  const START_PROD = "Make a full-access key on Kalshi's API keys page for your production account, then type its ID here; you'll pick its private-key file next. ";
  // Decision 29: the setup deletes the full-access key itself, so the owner is told to use one made for this.
  const BOTH = 'improvedbroccoli makes its own read and trading keys from it, then deletes the full-access key on Kalshi, so use one made for this.';
  const READ_ONLY_TEXT =
    "improvedbroccoli makes only its read key from it (for reading your account), because main's rule says no trading key, and then deletes the full-access key on Kalshi, so use one made for this.";
  const NEUTRAL = 'improvedbroccoli makes its own keys from it, then deletes the full-access key on Kalshi, so use one made for this.';

  it('says both keys are made when main makes the trading key', () => {
    expect(setupIntroText(MAKES, 'production')).toBe(START_PROD + BOTH);
  });
  it('says only the read key is made when main does not make the trading key, in production', () => {
    const t = setupIntroText(READ_ONLY, 'production');
    expect(t).toBe(START_PROD + READ_ONLY_TEXT);
    expect(t).not.toContain('read and trading keys');
  });
  it('words the account neutrally for an environment that is not production, and the keys from main', () => {
    expect(setupIntroText(MAKES, OTHER)).toBe(START_OTHER + BOTH);
    expect(setupIntroText(READ_ONLY, OTHER)).toBe(START_OTHER + READ_ONLY_TEXT);
  });
  it('names neither key setup while the status is unknown', () => {
    expect(setupIntroText(null, 'production')).toBe(START_PROD + NEUTRAL);
    expect(setupIntroText(undefined, 'production')).toBe(START_PROD + NEUTRAL);
    for (const t of [setupIntroText(null, 'production'), setupIntroText(undefined, 'production')]) {
      expect(t).not.toContain('read and trading');
      expect(t).not.toContain('only its read key');
    }
  });
  it('says there is no file to pick in synthetic mode when main makes the trading key', () => {
    const t = setupIntroText({ synthetic: true, syntheticKeyId: 'throwaway-1', makesTradingKey: true }, 'production');
    expect(t).toBe(
      'This is the simulated Kalshi, so there is no private-key file to pick: improvedbroccoli uses its throwaway key. Type the throwaway key ID throwaway-1.',
    );
    expect(t).not.toContain('full-access');
    expect(setupIntroText({ synthetic: true, syntheticKeyId: null, makesTradingKey: true }, 'production')).toBe(
      'This is the simulated Kalshi, so there is no private-key file to pick: improvedbroccoli uses its throwaway key.',
    );
  });
  it('says it makes only a read key in synthetic mode when main does not make the trading key', () => {
    const t = setupIntroText({ synthetic: true, syntheticKeyId: 'throwaway-1', makesTradingKey: false }, 'production');
    expect(t).toBe(
      'This is the simulated Kalshi, so there is no private-key file to pick: improvedbroccoli uses its throwaway key to make only a read key. Type the throwaway key ID throwaway-1.',
    );
    expect(t).not.toContain('full-access');
    expect(setupIntroText({ synthetic: true, syntheticKeyId: null, makesTradingKey: false }, 'production')).not.toContain('Type the throwaway');
  });
  it('follows makesTradingKey in synthetic mode whatever the environment', () => {
    expect(setupIntroText({ synthetic: true, syntheticKeyId: null, makesTradingKey: true }, 'production')).not.toContain('only a read key');
    expect(setupIntroText({ synthetic: true, syntheticKeyId: null, makesTradingKey: false }, 'production')).toContain('only a read key');
  });
});
