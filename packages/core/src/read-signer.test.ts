import { createVerify, generateKeyPairSync, sign, verify, constants, type KeyObject } from 'node:crypto';
import { validateHeaderValue } from 'node:http';
import { runInNewContext } from 'node:vm';
import type { MainToCore } from '@improvedbroccoli/protocol';
import { authHeaders } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { loadReadKey, READ_KEY_PROBLEM_TEXT } from './read-signer';

// Throwaway keys, made here for each run; no real key is ever read.
function edPair(): { pem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}
function rsaPair(): { pem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}
const ED = edPair();
const RSA = rsaPair();
const KEY_ID = 'a1b2c3d4-0000-4000-8000-planted-key-id';

function expectProblem(read: unknown, problem: 'malformed' | 'unusable'): void {
  // strictly equal: nothing else rides along in a problem (no key ID, no error text)
  expect(loadReadKey(read)).toStrictEqual({ ok: false, problem });
}

describe('a good key', () => {
  it('an Ed25519 key gives a signer whose signature verifies with the returned public key', () => {
    const r = loadReadKey({ keyId: KEY_ID, pem: ED.pem });
    expect(r.ok).toBe(true);
    if (!r.ok || r.key === null) throw new Error('expected a key');
    expect(r.key.keyId).toBe(KEY_ID);
    expect(r.key.signer.kind).toBe('ed25519');
    const text = '1700000000000GET/trade-api/ws/v2';
    const signature = Buffer.from(r.key.signer.sign(text), 'base64');
    expect(verify(null, Buffer.from(text), r.publicKey, signature)).toBe(true);
    expect(verify(null, Buffer.from(text + 'x'), r.publicKey, signature)).toBe(false);
    // and it is the key's own public half
    expect(r.publicKey.export({ type: 'spki', format: 'pem' })).toBe(ED.publicPem);
  });

  it('an RSA key gives a signer whose RSA-PSS signature verifies with the returned public key', () => {
    const r = loadReadKey({ keyId: KEY_ID, pem: RSA.pem });
    if (!r.ok || r.key === null) throw new Error('expected a key');
    expect(r.key.signer.kind).toBe('rsa');
    const text = '1700000000000GET/trade-api/ws/v2';
    const signature = Buffer.from(r.key.signer.sign(text), 'base64');
    const ok = createVerify('sha256')
      .update(text)
      .verify({ key: r.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, signature);
    expect(ok).toBe(true);
    expect(r.publicKey.export({ type: 'spki', format: 'pem' })).toBe(RSA.publicPem);
  });

  it('the key ID is trimmed and kept as given otherwise (its case stays)', () => {
    const r = loadReadKey({ keyId: '  Ab-12cd-34EF \n', pem: ED.pem });
    if (!r.ok || r.key === null) throw new Error('expected a key');
    expect(r.key.keyId).toBe('Ab-12cd-34EF');
  });

  it('does not change the message it was given', () => {
    const message = { keyId: ' key-id-0001 ', pem: ED.pem };
    expect(loadReadKey(message).ok).toBe(true);
    expect(message).toStrictEqual({ keyId: ' key-id-0001 ', pem: ED.pem });
  });

  it('accepts a message whose object has no prototype', () => {
    const message = Object.assign(Object.create(null) as object, { keyId: KEY_ID, pem: ED.pem });
    expect(loadReadKey(message).ok).toBe(true);
  });

  it('accepts a plain object made in another realm (Electron may build the message elsewhere)', () => {
    const message: unknown = runInNewContext('({ keyId, pem })', { keyId: KEY_ID, pem: ED.pem });
    expect(Object.getPrototypeOf(message)).not.toBe(Object.prototype);
    expect(loadReadKey(message).ok).toBe(true);
  });

  it('every call gives a signer of its own, also for the same PEM', () => {
    const a = loadReadKey({ keyId: KEY_ID, pem: ED.pem });
    const same = loadReadKey({ keyId: KEY_ID, pem: ED.pem });
    const b = loadReadKey({ keyId: KEY_ID, pem: RSA.pem });
    if (!a.ok || !same.ok || !b.ok || a.key === null || same.key === null || b.key === null) throw new Error('expected keys');
    expect(a.key.signer).not.toBe(same.key.signer);
    expect(a.key.signer).not.toBe(b.key.signer);
    expect(a.key.signer.kind).toBe('ed25519');
    expect(b.key.signer.kind).toBe('rsa');
  });

  it("takes the protocol's own type for the read key, so a change to the protocol shows in the typecheck", () => {
    type KeysRead = Extract<MainToCore, { type: 'keys' }>['read'];
    const read: KeysRead = { keyId: KEY_ID, pem: ED.pem };
    const none: KeysRead = null;
    expect(loadReadKey(read).ok).toBe(true);
    expect(loadReadKey(none)).toStrictEqual({ ok: true, key: null, publicKey: null });
  });

  it.each([
    ['Ed25519', ED.pem],
    ['RSA', RSA.pem],
  ])('%s: the signed request headers are valid header values (the key ID cannot break a header)', (_name, pem) => {
    const r = loadReadKey({ keyId: KEY_ID, pem });
    if (!r.ok || r.key === null) throw new Error('expected a key');
    const headers = authHeaders(r.key.signer, r.key.keyId, 'GET', '/trade-api/ws/v2', Date.now());
    const entries = Object.entries(headers);
    expect(entries.length).toBe(3);
    for (const [name, value] of entries) expect(() => validateHeaderValue(name, value)).not.toThrow();
  });
});

describe('no key', () => {
  it('null (removed, or none set up) gives no key and no problem', () => {
    expect(loadReadKey(null)).toStrictEqual({ ok: true, key: null, publicKey: null });
  });

  it('undefined is not "no key" (only null is)', () => {
    expectProblem(undefined, 'malformed');
  });
});

describe('a message of the wrong shape is malformed', () => {
  const pem = ED.pem;
  const shapes: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['a string', pem],
    ['a number', 5],
    ['a boolean', false],
    ['an array', [KEY_ID, pem]],
    ['an array of the right fields', Object.assign([], { keyId: KEY_ID, pem })],
    ['an empty object', {}],
    ['a missing keyId', { pem }],
    ['a missing pem', { keyId: KEY_ID }],
    ['an empty keyId', { keyId: '', pem }],
    ['a keyId of spaces', { keyId: '   \t\n', pem }],
    ['a keyId with a control character inside', { keyId: 'abc\r\nX-Header: 1', pem }],
    ['a keyId with a NUL', { keyId: 'abc\u0000def', pem }],
    ['a keyId with DEL', { keyId: 'abc\u007fdef', pem }],
    ['a keyId with a unit separator', { keyId: 'abc\u001fdef', pem }],
    ['a keyId with a tab inside', { keyId: 'abcd\t1234', pem }],
    ['a keyId with NEL (U+0085, which trim keeps)', { keyId: 'abcd\u00851234', pem }],
    ['a keyId with a space inside', { keyId: 'ab cd1234', pem }],
    ['a keyId with a non-ASCII character', { keyId: 'abc\u20acdef', pem }],
    ['a keyId of 200 characters', { keyId: 'a'.repeat(200), pem }],
    ['a keyId of 65 characters', { keyId: 'a'.repeat(65), pem }],
    ['a keyId of 7 characters', { keyId: 'abcdefg', pem }],
    ['a keyId that starts with a hyphen', { keyId: '-abcdefgh', pem }],
    ['a number keyId', { keyId: 12345, pem }],
    ['a null keyId', { keyId: null, pem }],
    ['an object keyId', { keyId: { toString: () => KEY_ID }, pem }],
    // A String object survives structured cloning and has `trim`, so only the string check refuses it.
    ['a String object keyId', { keyId: new String(KEY_ID), pem }],
    ['a String object pem', { keyId: KEY_ID, pem: new String(pem) }],
    ['a number pem', { keyId: KEY_ID, pem: 5 }],
    ['a null pem', { keyId: KEY_ID, pem: null }],
    ['a Buffer pem', { keyId: KEY_ID, pem: Buffer.from(pem) }],
    ['a renamed keyId', { id: KEY_ID, pem }],
    ['a renamed pem', { keyId: KEY_ID, key: pem }],
    ['an extra field', { keyId: KEY_ID, pem, note: 'x' }],
    ['an extra field that is undefined', { keyId: KEY_ID, pem, extra: undefined }],
    ['a non-enumerable extra field', Object.defineProperty({ keyId: KEY_ID, pem }, 'x', { value: 1 })],
    ['a symbol-keyed field', { keyId: KEY_ID, pem, [Symbol('x')]: 1 }],
    ['a Map', new Map([['keyId', KEY_ID], ['pem', pem]])],
    ['a class instance', new (class Holder { keyId = KEY_ID; pem = pem; })()],
    ['an object that inherits the fields', Object.create({ keyId: KEY_ID, pem })],
    ['a getter for the PEM', Object.defineProperty({ keyId: KEY_ID }, 'pem', { get: () => pem, enumerable: true })],
    ['a getter that throws', Object.defineProperty({ keyId: KEY_ID }, 'pem', { get: () => { throw new Error(pem); }, enumerable: true })],
    ['a getter for the keyId', Object.defineProperty({ pem }, 'keyId', { get: () => KEY_ID, enumerable: true })],
    ['a Proxy whose prototype trap throws', new Proxy({}, { getPrototypeOf: () => { throw new Error(pem); } })],
    ['a Proxy whose ownKeys trap throws', new Proxy({ keyId: KEY_ID, pem }, { ownKeys: () => { throw new Error(pem); } })],
    ['a Proxy whose descriptor trap throws', new Proxy({ keyId: KEY_ID, pem }, { getOwnPropertyDescriptor: () => { throw new Error(pem); } })],
  ];
  it.each(shapes)('%s', (_name, read) => {
    expectProblem(read, 'malformed');
  });
});

describe('a key that cannot be loaded is unusable', () => {
  it('a bad PEM', () => {
    expectProblem({ keyId: KEY_ID, pem: 'not a key' }, 'unusable');
  });

  it('an empty PEM', () => {
    expectProblem({ keyId: KEY_ID, pem: '' }, 'unusable');
  });

  it('a damaged private key PEM', () => {
    const damaged = ED.pem.replace(/\n[^\n-]+\n/, '\nAAAA\n');
    expect(damaged).not.toBe(ED.pem);
    expectProblem({ keyId: KEY_ID, pem: damaged }, 'unusable');
  });

  it('a public key PEM where a private one is needed', () => {
    expectProblem({ keyId: KEY_ID, pem: ED.publicPem }, 'unusable');
    expectProblem({ keyId: KEY_ID, pem: RSA.publicPem }, 'unusable');
  });

  it('a key type the signer does not support (EC)', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expectProblem({ keyId: KEY_ID, pem: ec }, 'unusable');
  });

  it('a PEM holding the public half of one key and the private half of another (the halves do not match)', () => {
    const other = edPair();
    const mixed = other.publicPem + ED.pem; // key B's public block, then key A's private block
    expectProblem({ keyId: KEY_ID, pem: mixed }, 'unusable');
    const otherRsa = rsaPair();
    expectProblem({ keyId: KEY_ID, pem: otherRsa.publicPem + RSA.pem }, 'unusable');
  });

  it('never throws, and the problem carries nothing of the error', () => {
    const r = loadReadKey({ keyId: KEY_ID, pem: ED.pem.slice(0, 80) });
    expect(r).toStrictEqual({ ok: false, problem: 'unusable' });
    expect(JSON.stringify(r)).not.toContain('PRIVATE');
  });
});

/** Every string reachable from plain objects and arrays in `value`, with the property names, to look for key material. KeyObjects are opaque and skipped. */
function everyText(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'function') return [String(value)];
  if (typeof value !== 'object' || value === null || seen.has(value)) return [];
  seen.add(value);
  const out: string[] = [];
  for (const name of Reflect.ownKeys(value)) {
    out.push(String(name));
    out.push(...everyText((value as Record<string | symbol, unknown>)[name], seen));
  }
  return out;
}

describe('the result never holds the PEM', () => {
  const body = ED.pem.split('\n').filter((l) => l !== '' && !l.startsWith('-----'))[0]!;
  const rsaBody = RSA.pem.split('\n').filter((l) => l !== '' && !l.startsWith('-----'))[1]!;

  it.each([
    ['Ed25519', ED.pem, body],
    ['RSA', RSA.pem, rsaBody],
  ])('%s: JSON, its own keys and the signer expose no key text', (_name, pem, bodyLine) => {
    const r = loadReadKey({ keyId: KEY_ID, pem });
    if (!r.ok || r.key === null) throw new Error('expected a key');
    const json = JSON.stringify(r);
    for (const text of [json, ...everyText(r)]) {
      expect(text).not.toContain('PRIVATE KEY');
      expect(text).not.toContain(bodyLine);
    }
    // the signer offers exactly `kind` and `sign`: the private key stays in its closure
    expect(Object.keys(r.key.signer).sort()).toEqual(['kind', 'sign']);
    expect(Reflect.ownKeys(r.key).sort()).toEqual(['keyId', 'signer']);
    expect(Reflect.ownKeys(r).sort()).toEqual(['key', 'ok', 'publicKey']);
    // what is returned is a public key, not a private one
    expect(r.publicKey.type).toBe('public');
  });

  it('the public key cannot sign', () => {
    const r = loadReadKey({ keyId: KEY_ID, pem: ED.pem });
    if (!r.ok || r.publicKey === null) throw new Error('expected a key');
    const pub: KeyObject = r.publicKey;
    expect(pub.type).toBe('public');
    expect(() => sign(null, Buffer.from('x'), pub)).toThrow();
  });

  it('a problem result holds only the two fixed fields, even when the key ID and PEM were planted', () => {
    for (const r of [
      loadReadKey({ keyId: KEY_ID, pem: 'garbage' }),
      loadReadKey({ keyId: KEY_ID, pem: ED.pem, extra: 1 }),
      loadReadKey({ keyId: '', pem: ED.pem }),
    ]) {
      const text = JSON.stringify(r);
      expect(text).not.toContain(KEY_ID);
      expect(text).not.toContain(body);
      expect(Reflect.ownKeys(r).sort()).toEqual(['ok', 'problem']);
    }
  });
});

describe('the problem texts', () => {
  it('there is one fixed phrase per problem, and they differ', () => {
    expect(Object.keys(READ_KEY_PROBLEM_TEXT).sort()).toEqual(['malformed', 'unusable']);
    expect(READ_KEY_PROBLEM_TEXT.malformed).not.toBe(READ_KEY_PROBLEM_TEXT.unusable);
    for (const text of Object.values(READ_KEY_PROBLEM_TEXT)) expect(text.length).toBeGreaterThan(10);
  });

  it('contain no key material and no key ID, whatever was planted', () => {
    const planted = [ED.pem, RSA.pem, KEY_ID, 'BEGIN', 'PRIVATE', ED.pem.split('\n')[1]!];
    for (const text of Object.values(READ_KEY_PROBLEM_TEXT)) {
      for (const secret of planted) expect(text).not.toContain(secret);
      expect(text).not.toMatch(/-----|[0-9a-f]{8}-[0-9a-f]{4}|[A-Za-z0-9+/=]{40,}/);
    }
  });

  it('say that the feed has no key (the core gives the feed null after a problem)', () => {
    for (const text of Object.values(READ_KEY_PROBLEM_TEXT)) expect(text).toContain('no key');
  });
});
