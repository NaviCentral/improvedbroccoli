import { constants, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { authHeaders, loadSigner, redact } from './index';

// Throwaway keys made for each run: no real key is ever used in a test.
const ed = generateKeyPairSync('ed25519');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (k: { privateKey: import('node:crypto').KeyObject }, type: 'pkcs8' | 'pkcs1'): string =>
  k.privateKey.export({ type, format: 'pem' }).toString();

describe('loadSigner', () => {
  it('signs with Ed25519 and the signature verifies', () => {
    const signer = loadSigner(pem(ed, 'pkcs8'));
    expect(signer.kind).toBe('ed25519');
    const sig = signer.sign('hello');
    expect(verify(null, Buffer.from('hello'), ed.publicKey, Buffer.from(sig, 'base64'))).toBe(true);
    expect(verify(null, Buffer.from('hellp'), ed.publicKey, Buffer.from(sig, 'base64'))).toBe(false);
  });

  it('signs with RSA-PSS (SHA-256, salt = digest length) and the signature verifies, for PKCS#8 and PKCS#1 keys', () => {
    for (const type of ['pkcs8', 'pkcs1'] as const) {
      const signer = loadSigner(pem(rsa, type));
      expect(signer.kind).toBe('rsa');
      const sig = signer.sign('hello');
      const ok = verify(
        'sha256',
        Buffer.from('hello'),
        { key: rsa.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
        Buffer.from(sig, 'base64'),
      );
      expect(ok).toBe(true);
    }
  });

  it('refuses a key type it does not support, without echoing the key', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    expect(() => loadSigner(pem(ec, 'pkcs8'))).toThrow(/unsupported key type: ec/);
  });

  it('refuses text that is not a key', () => {
    expect(() => loadSigner('not a key')).toThrow();
  });
});

describe('authHeaders', () => {
  it('signs timestamp + METHOD + path, with the query string stripped', () => {
    const signer = loadSigner(pem(ed, 'pkcs8'));
    const h = authHeaders(signer, 'key-id-1', 'get', '/trade-api/v2/portfolio/balance?subaccount=1', 1_700_000_000_123);
    expect(h['KALSHI-ACCESS-KEY']).toBe('key-id-1');
    expect(h['KALSHI-ACCESS-TIMESTAMP']).toBe('1700000000123');
    const signed = '1700000000123GET/trade-api/v2/portfolio/balance';
    expect(verify(null, Buffer.from(signed), ed.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE'], 'base64'))).toBe(true);
  });

  it('uses the current time when none is given', () => {
    const signer = loadSigner(pem(ed, 'pkcs8'));
    const before = Date.now();
    const h = authHeaders(signer, 'k', 'GET', '/x');
    expect(Number(h['KALSHI-ACCESS-TIMESTAMP'])).toBeGreaterThanOrEqual(before);
  });
});

describe('redact', () => {
  it('removes PEM blocks, UUIDs and long opaque strings from text bound for output', () => {
    const text = `key ${pem(ed, 'pkcs8').trim()} id 123e4567-e89b-12d3-a456-426614174000 sig ${'A'.repeat(60)} fine`;
    const out = redact(text);
    expect(out).toBe('key <pem> id <uuid> sig <blob> fine');
  });

  it('leaves ordinary text alone', () => {
    expect(redact('status 403 insufficient_scope')).toBe('status 403 insufficient_scope');
  });
});
