import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT_READ_KEY_PROBLEM_TEXT, createAccountKeys } from './account-keys';

// Throwaway keys, made here for each run; no real key is ever read.
function edPem(): string {
  return generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}
const READ_PEM = edPem();
const OTHER_PEM = edPem();
const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0001';
const read = { keyId: READ_ID, pem: READ_PEM };

let logs: string[];
beforeEach(() => {
  logs = [];
});
const make = () => createAccountKeys({ environment: 'production', log: (l) => logs.push(l) });

describe('holding the read key', () => {
  it('holds nothing before the first message', () => {
    expect(make().read()).toBeUndefined();
  });

  it('holds the read key, with its ID and a working signer', () => {
    const keys = make();
    keys.set({ read });
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(keys.read()?.signer.kind).toBe('ed25519');
    expect(logs).toEqual([]);
    // the signer is the key's own: its signature verifies with the read key's public half, and not with another's
    const text = '1700000000000GET/trade-api/v2/portfolio/orders';
    const signature = Buffer.from(keys.read()!.signer.sign(text), 'base64');
    expect(verify(null, Buffer.from(text), createPublicKey(READ_PEM), signature)).toBe(true);
    expect(verify(null, Buffer.from(text), createPublicKey(OTHER_PEM), signature)).toBe(false);
  });

  it('trims the key ID, as the live feed does', () => {
    const keys = make();
    keys.set({ read: { keyId: `  ${READ_ID}\n`, pem: READ_PEM } });
    expect(keys.read()?.keyId).toBe(READ_ID);
  });

  it('replaces the key at each message, and null clears it', () => {
    const keys = make();
    keys.set({ read });
    const first = keys.read();
    keys.set({ read: { keyId: 'zzzzzzzz-1111', pem: OTHER_PEM } });
    expect(keys.read()?.keyId).toBe('zzzzzzzz-1111');
    expect(keys.read()).not.toBe(first);
    keys.set({ read: null });
    expect(keys.read()).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it('ignores every other field of the message', () => {
    const keys = make();
    keys.set({ read, trading: { keyId: 'yyyyyyyy-2222', pem: OTHER_PEM }, subaccount: 'bad', canMove: true, cancelsOnly: 'x' } as { read: unknown });
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(logs).toEqual([]);
    expect(Object.keys(keys).sort()).toEqual(['read', 'set']);
  });

  it('keeps no reference to the message: changing it afterwards changes nothing', () => {
    const keys = make();
    const msg = { read: { keyId: READ_ID, pem: READ_PEM } };
    keys.set(msg);
    msg.read.keyId = 'changed-id-0000';
    msg.read = null as never;
    expect(keys.read()?.keyId).toBe(READ_ID);
  });
});

describe('a key that cannot be taken', () => {
  const bad: [string, unknown, 'malformed' | 'unusable'][] = [
    ['a string', 'not a key', 'malformed'],
    ['a number', 42, 'malformed'],
    ['an array', [], 'malformed'],
    ['a missing pem', { keyId: READ_ID }, 'malformed'],
    ['a third field', { keyId: READ_ID, pem: READ_PEM, extra: 1 }, 'malformed'],
    ['a pem that is not a string', { keyId: READ_ID, pem: 42 }, 'malformed'],
    ['a key ID with a space', { keyId: 'bad id with spaces', pem: READ_PEM }, 'malformed'],
    ['a getter', Object.defineProperties({}, { keyId: { get: () => READ_ID, enumerable: true }, pem: { value: READ_PEM, enumerable: true } }), 'malformed'],
    ['a pem that is not a key', { keyId: READ_ID, pem: 'ZZSECRETPEMBODY' }, 'unusable'],
  ];

  it.each(bad)('drops a read key that is %s, with its fixed phrase', (_name, value, problem) => {
    const keys = make();
    keys.set({ read: value });
    expect(keys.read()).toBeUndefined();
    expect(logs).toEqual([ACCOUNT_READ_KEY_PROBLEM_TEXT[problem]]);
  });

  it('refuses a public key where a private one is needed', () => {
    const publicOnly = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const keys = make();
    keys.set({ read: { keyId: READ_ID, pem: publicOnly } });
    expect(keys.read()).toBeUndefined();
    expect(logs).toEqual([ACCOUNT_READ_KEY_PROBLEM_TEXT.unusable]);
  });

  it('a bad message drops the old key too: a failed replacement never leaves an older key in use', () => {
    const keys = make();
    keys.set({ read });
    keys.set({ read: 'bad' });
    expect(keys.read()).toBeUndefined();
  });

  it('never throws on a message that throws when read, and holds no key afterwards', () => {
    const keys = make();
    keys.set({ read });
    const hostile = new Proxy({}, { get: () => { throw new Error('ZZSECRET trap'); } }) as { read: unknown };
    expect(() => keys.set(hostile)).not.toThrow();
    expect(keys.read()).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain('ZZSECRET');
  });

  it('a plain object from another realm is accepted', () => {
    const keys = make();
    const foreign = runInNewContext('({ keyId: id, pem: pem })', { id: READ_ID, pem: READ_PEM }) as unknown;
    keys.set({ read: foreign });
    expect(keys.read()?.keyId).toBe(READ_ID);
  });

  it('never logs a key, an ID or an error text, whatever fails', () => {
    const keys = make();
    keys.set({ read: { keyId: READ_ID, pem: 'ZZSECRETPEMBODY' } });
    keys.set({ read: { keyId: 'bad id', pem: READ_PEM } });
    keys.set({ read });
    keys.set({ read: null });
    const all = JSON.stringify(logs);
    expect(logs.length).toBe(2);
    for (const secret of ['ZZSECRET', 'PRIVATE KEY', READ_ID, 'bad id']) expect(all).not.toContain(secret);
  });

  it('a logger that throws does not stop the key being taken or dropped', () => {
    const keys = createAccountKeys({
      environment: 'production',
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(() => keys.set({ read: 'bad' })).not.toThrow();
    expect(keys.read()).toBeUndefined();
    expect(() => keys.set({ read })).not.toThrow();
    expect(keys.read()?.keyId).toBe(READ_ID);
  });
});
