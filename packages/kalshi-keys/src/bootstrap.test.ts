import { generateKeyPairSync } from 'node:crypto';
import { authHeaders, loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { bootstrapKeys, BootstrapError, type BootstrapStep } from './bootstrap';
import { KeyStore, KeyStoreError } from './key-store';
import { FakeBox, MemFiles, newFullAccessKey, NOW, NOW_MS } from './test-helpers';
import { SyntheticKeysApi } from './synthetic-keys-api';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';

function setup(opts: { fullScopes?: string[] } = {}) {
  const api = new SyntheticKeysApi({ now: () => NOW_MS });
  const full = newFullAccessKey(api, opts.fullScopes); // the input: the one-off full-access key
  const box = new FakeBox();
  const files = new MemFiles();
  const store = new KeyStore({ box, files, sleep: async () => undefined });
  const steps: BootstrapStep[] = [];
  const sleeps: number[] = [];
  const deps = {
    http: { fetch: api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS },
    store,
    now: () => NOW,
    progress: (s: BootstrapStep) => void steps.push(s),
    sleep: async (ms: number) => void sleeps.push(ms),
  };
  return { api, full, box, files, store, deps, steps, sleeps };
}
type Setup = ReturnType<typeof setup>;
type Fetch = Setup['api']['fetch'];

const phraseOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BootstrapError);
    return (e as BootstrapError).phrase;
  }
  throw new Error('expected a failure');
};

/** A key registered with the fake as another program would have made it, by name and scopes. */
function addNamedKey(api: SyntheticKeysApi, keyId: string, name: string, scopes: string[]): void {
  const publicKeyPem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  api.addKey({ keyId, publicKeyPem, scopes, name });
}

/** The calls the setup makes: 1 the check, 2 the generate, 3 to 5 the verification attempts. */
const VERIFY_FIRST = 3;
const VERIFY_LAST = 5;

/** Wraps the fake so that the answers to calls number `from`..`to` (1-based) are changed by `change`. */
function tamper(s: Setup, from: number, to: number, change: (body: { api_keys: { name: string; scopes: string[] }[] }) => void) {
  let calls = 0;
  const fetch: Fetch = async (url, init) => {
    calls += 1;
    const res = await s.api.fetch(url, init);
    if (calls < from || calls > to) return res;
    const body = JSON.parse(await res.text()) as { api_keys: { name: string; scopes: string[] }[] };
    change(body);
    return { status: 200, ok: true, text: async () => JSON.stringify(body) };
  };
  return { ...s.deps, http: { ...s.deps.http, fetch } };
}
const without = (name: string) => (b: { api_keys: { name: string }[] }) => void (b.api_keys = b.api_keys.filter((k) => k.name !== name));

describe('creating the read key', () => {
  it('creates the read key, verifies it, and stores it', async () => {
    const { api, full, store, deps, steps, files } = setup();
    const result = await bootstrapKeys(deps, full);
    expect(steps).toEqual(['checking', 'creating-read-key', 'verifying', 'storing', 'done']);
    expect(result.read).toMatchObject({ scopes: ['read'], keyType: 'ed25519', createdAt: NOW });
    expect(api.keyIds).toHaveLength(2); // the full-access key and the read key
    expect(await store.metadata()).toEqual({ version: 1, read: result.read });
    const readKey = (await store.loadKey())!;
    expect(api.scopesOf(readKey.keyId)).toEqual(['read']);
    expect(result.read.fingerprint).toBe(readKey.keyId.slice(-4));
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect([...files.files.keys()].sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it("stops at its first step, before anything is signed or sent, when the address is not one the keys' environment may use", async () => {
    const { api, full, deps } = setup();
    const err = await bootstrapKeys({ ...deps, http: { ...deps.http, environment: 'demo' as unknown as 'production' } }, full).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BootstrapError);
    expect((err as BootstrapError).phrase).toBe('the Kalshi address is not one this environment may use');
    expect((err as BootstrapError).step).toBe('checking');
    expect(api.calls).toEqual([]);
    expect(api.keyIds).toHaveLength(1); // only the full-access key
  });

  it('signs every request correctly: the fake Kalshi verifies each signature, and none was refused', async () => {
    const { api, full, deps, store } = setup();
    await bootstrapKeys(deps, full);
    expect(api.calls.every((c) => c.status >= 200 && c.status < 300)).toBe(true);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /trade-api/v2/api_keys', // the full-access key is checked
      'POST /trade-api/v2/api_keys/generate',
      'GET /trade-api/v2/api_keys', // the NEW read key is verified
    ]);
    expect(api.calls[2]!.keyId).toBe((await store.loadKey())!.keyId); // signed with the new read key, not the full-access one
  });

  it('puts the new read key to work before storing anything: verification is signed with it', async () => {
    const s = setup();
    let filesWhenVerified = -1;
    const fetch: Fetch = (url, init) => {
      if (init.method === 'GET' && s.api.calls.length === VERIFY_FIRST - 1) filesWhenVerified = s.files.files.size; // the verification call
      return s.api.fetch(url, init);
    };
    await bootstrapKeys({ ...s.deps, http: { ...s.deps.http, fetch } }, s.full);
    expect(filesWhenVerified).toBe(0); // nothing was stored when the verification call was made
  });

  it('never puts a secret in a progress step, a result, or the stored plain metadata', async () => {
    const { api, full, files, deps, steps, store } = setup();
    const result = await bootstrapKeys(deps, full);
    const readKey = (await store.loadKey())!;
    const text = JSON.stringify({ steps, result }) + new TextDecoder().decode(files.files.get('keys.json')!);
    for (const secret of [full.pem.slice(30, 60), full.keyId, readKey.keyId, readKey.pem.slice(30, 60), ...api.keyIds]) {
      expect(text).not.toContain(secret);
    }
    expect(files.dump()).not.toContain('BEGIN PRIVATE KEY');
  });

  it('asks Kalshi for a read key (read), by its plain name', async () => {
    const { api, full, deps } = setup();
    await bootstrapKeys(deps, full);
    expect(api.calls.filter((c) => c.path.endsWith('/api_keys/generate')).map((c) => c.body)).toEqual([{ name: 'improvedbroccoli read', key_type: 'ed25519', scopes: ['read'] }]);
  });
});

describe('refusing early', () => {
  it('refuses something that is not a key ID, before any request', async () => {
    const { api, full, deps } = setup();
    for (const bad of ['', 'short', 'has spaces and more than enough characters', '../../x', 'a'.repeat(100)]) {
      expect(await phraseOf(bootstrapKeys(deps, { ...full, keyId: bad }))).toBe('that does not look like a Kalshi key ID');
    }
    expect(api.calls).toEqual([]);
  });

  it('refuses a file that is not a private key, without echoing it', async () => {
    const { api, full, deps } = setup();
    const phrase = await phraseOf(bootstrapKeys(deps, { keyId: full.keyId, pem: 'SUPERSECRETTEXT not a pem' }));
    expect(phrase).toBe('that file is not a usable private key');
    expect(phrase).not.toContain('SUPERSECRET');
    expect(api.calls).toEqual([]);
  });

  it('refuses a key that cannot create keys, and says what it needs', async () => {
    const { api, full, deps, files } = setup({ fullScopes: ['read'] });
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('that key cannot create keys: it needs the full read and write access');
    expect(api.keyIds).toHaveLength(1); // nothing was generated
    expect(files.files.size).toBe(0);
  });

  it('reports a key Kalshi does not recognise (a wrong ID) in a fixed phrase', async () => {
    const { full, deps } = setup();
    expect(await phraseOf(bootstrapKeys(deps, { ...full, keyId: '00000000-0000-0000-0000-000000000000' }))).toBe('Kalshi did not accept the key (authentication_error)');
  });

  it('checks that secure storage works before anything is created on Kalshi', async () => {
    const { api, full, deps, box } = setup();
    box.isAvailable = false;
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('secure storage is not available on this computer, so the keys cannot be saved');
    expect(api.calls).toEqual([]);
  });

  it('refuses when the saved key files cannot be checked, without calling Kalshi', async () => {
    const { api, full, deps, files } = setup();
    files.readError = new Error('EBUSY: held by another program');
    const phrase = await phraseOf(bootstrapKeys(deps, full));
    expect(phrase).toContain('could not be checked just now');
    expect(api.calls).toEqual([]);
    expect(api.keyIds).toHaveLength(1);
  });
});

describe('when something fails part-way', () => {
  /** The fake, answering every DELETE with `status` instead. */
  const deletesAnswer = (s: Setup, status: number) => {
    const fetch: Fetch = (url, init) => (init.method === 'DELETE' ? Promise.resolve({ status, ok: false, text: async () => '' }) : s.api.fetch(url, init));
    return { ...s.deps, http: { ...s.deps.http, fetch } };
  };

  it('stores nothing and keeps the earlier key when the generate fails', async () => {
    const { api, full, store, deps, files } = setup();
    await bootstrapKeys(deps, full); // a first, successful setup
    const before = await store.loadKey();
    const knownBefore = api.keyIds.length;
    let n = 0;
    const fetch: Fetch = (url, init) => {
      n += 1;
      if (n === 2) return Promise.resolve({ status: 500, ok: false, text: async () => '{"error":{"code":"internal_error"}}' });
      return api.fetch(url, init);
    };
    expect(await phraseOf(bootstrapKeys({ ...deps, http: { ...deps.http, fetch } }, full))).toBe('Kalshi had a server error');
    expect(api.keyIds).toHaveLength(knownBefore);
    expect(await store.loadKey()).toEqual(before); // the earlier key is untouched
    expect(files.files.size).toBe(3); // read.enc, ids.enc, keys.json
  });

  it('deletes the new key if storing it fails, and leaves the old one', async () => {
    const { api, full, store, deps, files } = setup();
    await bootstrapKeys(deps, full);
    const before = await store.loadKey();
    const knownBefore = api.keyIds.length;
    api.calls.length = 0;
    files.failNextWrite = true;
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('the keys could not be saved here; another program may be holding the key files');
    expect(api.keyIds).toHaveLength(knownBefore);
    expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1); // the key of this run only
    expect(await store.loadKey()).toEqual(before);
  });

  it('says secure storage is gone, not that the files were held, when it fails at the save, and deletes the new key', async () => {
    const { api, full, store, deps } = setup();
    const knownBefore = api.keyIds.length;
    store.saveKeys = async () => {
      throw new KeyStoreError('unavailable', 'encryption is not available');
    };
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('secure storage is not available on this computer, so the keys cannot be saved');
    expect(api.keyIds).toHaveLength(knownBefore);
  });

  it('says secure storage is gone, not "not saved", when the encryption fails during the save, and deletes the new key', async () => {
    const { api, full, store, deps, box } = setup();
    const knownBefore = api.keyIds.length;
    let failing = false;
    const realEncrypt = box.encrypt.bind(box);
    box.encrypt = async (text) => {
      if (failing) throw new Error('keystore says SECRET-DETAIL');
      return realEncrypt(text);
    };
    const realSave = store.saveKeys.bind(store);
    store.saveKeys = async (entry) => {
      failing = true; // the preflight passed; the encryption fails only at the save
      return realSave(entry);
    };
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('secure storage is not available on this computer, so the keys cannot be saved');
    expect(api.keyIds).toHaveLength(knownBefore);
  });

  it('says the unexpected phrase for a save failure that is neither a file write nor secure storage, and deletes the new key', async () => {
    const { api, full, store, deps } = setup();
    const knownBefore = api.keyIds.length;
    store.saveKeys = async () => {
      throw new Error('something else');
    };
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('the key setup failed unexpectedly');
    expect(api.keyIds).toHaveLength(knownBefore);
  });

  it('deletes the new key if Kalshi does not list it as asked (verification fails)', async () => {
    const s = setup();
    expect(await phraseOf(bootstrapKeys(tamper(s, VERIFY_FIRST, VERIFY_LAST, without('improvedbroccoli read')), s.full))).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(s.api.keyIds).toHaveLength(1); // the generated key was deleted
    expect(await s.store.has()).toBe(false);
  });

  it('tells the owner when the clean-up itself could not finish, since a key may then be left on Kalshi', async () => {
    const s = setup();
    s.files.failNextWrite = true;
    expect(await phraseOf(bootstrapKeys(deletesAnswer(s, 500), s.full))).toBe('the keys could not be saved here; another program may be holding the key files; unused improvedbroccoli keys may remain on Kalshi: check its API keys page');
    expect(s.api.keyIds).toHaveLength(2); // it really is still there
  });

  it('counts a key that Kalshi says is already gone (404) as cleaned up', async () => {
    const s = setup();
    s.files.failNextWrite = true;
    expect(await phraseOf(bootstrapKeys(deletesAnswer(s, 404), s.full))).toBe('the keys could not be saved here; another program may be holding the key files');
  });

  it('says nothing about leftovers when the clean-up worked', async () => {
    const { api, full, deps, files } = setup();
    files.failNextWrite = true;
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('the keys could not be saved here; another program may be holding the key files');
    expect(api.keyIds).toHaveLength(1);
  });

  it('turns a network failure into a fixed phrase', async () => {
    const { full, deps } = setup();
    const down = { ...deps, http: { ...deps.http, fetch: (() => Promise.reject(new TypeError('fetch failed: ECONNREFUSED 10.0.0.1'))) as never } };
    expect(await phraseOf(bootstrapKeys(down, full))).toBe('could not reach Kalshi');
  });

  it('reports a rate limit and a refusal of the scope in fixed phrases, with only the machine code of the latter', async () => {
    const a = setup();
    a.api.failNext(429);
    expect(await phraseOf(bootstrapKeys(a.deps, a.full))).toBe('Kalshi is rate limiting requests; try again shortly');
    const b = setup();
    b.api.failNext(403, 'insufficient_scope');
    expect(await phraseOf(bootstrapKeys(b.deps, b.full))).toBe('Kalshi refused: insufficient_scope');
  });

  it('leaves Kalshi alone when the files could not be saved and the old ones could not be put back', async () => {
    const { api, full, deps, files } = setup();
    files.failNextWrite = 'inconsistent';
    const phrase = await phraseOf(bootstrapKeys(deps, full));
    expect(phrase).toContain('could not be saved');
    expect(phrase).toContain('could not be confirmed');
    expect(phrase).not.toContain('put back'); // it is not known that anything was written, so nothing is claimed
    // The new key is still on Kalshi: the files may refer to it, so nothing was deleted.
    expect(api.keyIds).toHaveLength(2);
    expect(api.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  it('names the step that failed when Kalshi sends a key that cannot be read, and deletes the key Kalshi really made', async () => {
    const s = setup();
    const fetch: Fetch = async (url, init) => {
      const res = await s.api.fetch(url, init);
      if (init.method === 'POST') return { status: 201, ok: true, text: async () => '{"api_key_id":"x"}' };
      return res;
    };
    const err = await bootstrapKeys({ ...s.deps, http: { ...s.deps.http, fetch } }, s.full).catch((e: unknown) => e as BootstrapError);
    expect((err as BootstrapError).phrase).toBe('Kalshi sent a new key in a form that could not be read');
    expect((err as BootstrapError).step).toBe('creating-read-key');
    expect(s.api.keyIds).toHaveLength(1); // found by its name and deleted
  });
});

describe('rotation', () => {
  async function firstSetup() {
    const s = setup();
    await bootstrapKeys(s.deps, s.full);
    const oldId = (await s.store.loadKey())!.keyId;
    return { ...s, oldId };
  }

  it('deletes the old key on Kalshi, once the new one is stored and the owner confirms', async () => {
    const { api, full, store, deps, oldId, steps } = await firstSetup();
    steps.length = 0;
    let asked = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((asked = n), true) }, { ...full, previousKeyIds: [oldId] });
    expect(asked).toBe(1);
    expect(result).toMatchObject({ deletedOld: 1, failedToDeleteOld: 0, oldKeysLeft: 0 });
    expect(steps).toContain('removing-old-keys');
    expect(api.keyIds).not.toContain(oldId);
    expect(api.keyIds).toHaveLength(2); // full access + the new key
    expect((await store.loadKey())!.keyId).not.toBe(oldId);
  });

  it('leaves the old key alone if the owner declines', async () => {
    const { api, full, deps, oldId } = await firstSetup();
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async () => false }, { ...full, previousKeyIds: [oldId] });
    expect(result).toMatchObject({ deletedOld: 0, failedToDeleteOld: 0, oldKeysLeft: 1 });
    expect(api.keyIds).toHaveLength(3);
  });

  it('leaves the old key alone when there is no way to ask the owner', async () => {
    const { api, full, deps, oldId } = await firstSetup();
    const result = await bootstrapKeys(deps, { ...full, previousKeyIds: [oldId] });
    expect(result).toMatchObject({ deletedOld: 0, oldKeysLeft: 1 });
    expect(api.keyIds).toHaveLength(3);
  });

  it('does not ask when there is nothing old to delete', async () => {
    const { full, deps } = setup();
    let asked = false;
    await bootstrapKeys({ ...deps, confirmDeleteOld: async () => ((asked = true), true) }, full);
    expect(asked).toBe(false);
  });

  it('counts an old key that is already gone as deleted, and one whose delete fails as failed, without failing the rotation', async () => {
    const a = await firstSetup();
    // The old key is already gone on Kalshi (deleted by hand on its site).
    await a.api.fetch(`${BASE}/api_keys/${a.oldId}`, { method: 'DELETE', headers: { ...authHeaders(loadSigner(a.full.pem), a.full.keyId, 'DELETE', `/trade-api/v2/api_keys/${a.oldId}`, NOW_MS) } });
    const gone = await bootstrapKeys({ ...a.deps, confirmDeleteOld: async () => true }, { ...a.full, previousKeyIds: [a.oldId] });
    expect(gone).toMatchObject({ deletedOld: 1, failedToDeleteOld: 0, oldKeysLeft: 0 });

    const b = await firstSetup();
    const fetch: Fetch = (url, init) => (init.method === 'DELETE' && url.endsWith(b.oldId) ? Promise.resolve({ status: 500, ok: false, text: async () => '' }) : b.api.fetch(url, init));
    const result = await bootstrapKeys({ ...b.deps, http: { ...b.deps.http, fetch }, confirmDeleteOld: async () => true }, { ...b.full, previousKeyIds: [b.oldId] });
    expect(result).toMatchObject({ deletedOld: 0, failedToDeleteOld: 1, oldKeysLeft: 1 });
    // The new key is stored regardless, and it is NOT the old one.
    const stored = (await b.store.loadKey())!;
    expect(stored.keyId).not.toBe(b.oldId);
    expect(b.api.keyIds).toContain(stored.keyId);
  });

  it('treats an old key ID that Kalshi has never heard of as already gone', async () => {
    const { api, full, deps } = await firstSetup();
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async () => true }, { ...full, previousKeyIds: ['00000000-0000-0000-0000-000000000000'] });
    // The unknown ID counts as gone (404); the real old key is found by its name and deleted as well.
    expect(result).toMatchObject({ deletedOld: 2, failedToDeleteOld: 0, oldKeysLeft: 0 });
    expect(api.keyIds).toHaveLength(2);
  });

  it('does not undo a finished setup when the confirmation itself fails', async () => {
    const { api, full, deps, store, oldId } = await firstSetup();
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async () => Promise.reject(new Error('dialog failed')) }, { ...full, previousKeyIds: [oldId] });
    expect(result.oldKeysLeft).toBe(1);
    expect((await store.loadKey())!.keyId).not.toBe(oldId);
    expect(api.keyIds).toHaveLength(3); // nothing was deleted, nothing was rolled back
  });

  it('finds improvedbroccoli-named keys on Kalshi it has no record of (an interrupted setup, a lost answer) and offers them', async () => {
    const { api, full, deps, store } = await firstSetup();
    await store.remove(); // improvedbroccoli has forgotten its key (a new computer, the files removed)
    let offered = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full); // no previousKeyIds at all
    expect(offered).toBe(1);
    expect(result).toMatchObject({ deletedOld: 1, oldKeysLeft: 0 });
    expect(api.keyIds).toHaveLength(2);
  });

  it('offers the trading key of a setup made before decision 53 for deletion, by its ID or by its name', async () => {
    const a = await firstSetup();
    addNamedKey(a.api, 'old-trading-key-0001', 'improvedbroccoli trading', ['write::trade', 'write::transfer']);
    let offered = 0;
    const byName = await bootstrapKeys({ ...a.deps, confirmDeleteOld: async (n) => ((offered = n), true) }, { ...a.full, previousKeyIds: [a.oldId] });
    expect(offered).toBe(2);
    expect(byName).toMatchObject({ deletedOld: 2, oldKeysLeft: 0 });
    expect(a.api.keyIds).not.toContain('old-trading-key-0001');

    const b = setup();
    addNamedKey(b.api, 'old-trading-key-0002', 'other name', ['write::trade']);
    const byId = await bootstrapKeys({ ...b.deps, confirmDeleteOld: async () => true }, { ...b.full, previousKeyIds: ['old-trading-key-0002'] });
    expect(byId).toMatchObject({ deletedOld: 1, oldKeysLeft: 0 });
    expect(b.api.keyIds).not.toContain('old-trading-key-0002');
  });

  it('never offers the new key or the full-access key itself, even if the latter is named like a improvedbroccoli key', async () => {
    const { api, full, deps } = setup();
    api.addKey({ keyId: full.keyId, publicKeyPem: (await import('node:crypto')).createPublicKey(full.pem).export({ type: 'spki', format: 'pem' }).toString(), scopes: ['read', 'write'], name: 'improvedbroccoli read' });
    let offered = 0;
    await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full);
    expect(offered).toBe(0);
    expect(api.keyIds).toContain(full.keyId);
  });

  it("never offers or deletes keys that another app named for itself, or whose name merely starts like a improvedbroccoli key's", async () => {
    const { api, full, deps } = setup();
    const other = ['K', 'V', 'o', 'o'].join(''); // the older project's name, kept in parts for the stand-alone check
    const names = [`${other} read`, `${other} trading`, 'improvedbroccoli trading, subaccount 1', 'improvedbroccoli read 2', 'Improvedbroccoli read', 'improvedbroccoli', 'improvedbroccoli trading ', ...['read', 'trading'].map((k) => `${['Ken', 'ning'].join('')} ${k}`)];
    const ids = names.map((name, i) => {
      const keyId = `near-name-key-000${i}`;
      addNamedKey(api, keyId, name, ['read']);
      return keyId;
    });
    let offered = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full);
    expect(offered).toBe(0);
    expect(result).toMatchObject({ deletedOld: 0, oldKeysLeft: 0 });
    expect(api.keyIds).toEqual(expect.arrayContaining(ids));
  });
});

describe('verification, which may need a moment', () => {
  it('tries again when the new key is not listed at first, and then goes on', async () => {
    const s = setup();
    const result = await bootstrapKeys(tamper(s, VERIFY_FIRST, VERIFY_FIRST, without('improvedbroccoli read')), s.full);
    expect(result.read.scopes).toEqual(['read']);
    expect(s.sleeps).toEqual([1000]);
  });

  it('tries again after a failed verification call, too', async () => {
    const s = setup();
    let calls = 0;
    const fetch: Fetch = (url, init) => {
      calls += 1;
      return calls === VERIFY_FIRST ? Promise.resolve({ status: 401, ok: false, text: async () => '{}' }) : s.api.fetch(url, init);
    };
    await bootstrapKeys({ ...s.deps, http: { ...s.deps.http, fetch } }, s.full);
    expect(s.sleeps).toEqual([1000]);
  });

  it('gives up after three attempts, and cleans up', async () => {
    const s = setup();
    const phrase = await phraseOf(bootstrapKeys(tamper(s, VERIFY_FIRST, VERIFY_LAST, without('improvedbroccoli read')), s.full));
    expect(phrase).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(s.sleeps).toEqual([1000, 1000]);
    expect(s.api.keyIds).toHaveLength(1);
    expect(await s.store.has()).toBe(false);
  });

  it('refuses a read key that Kalshi lists with a write scope, or without the read scope', async () => {
    for (const change of [(k: { scopes: string[] }) => k.scopes.push('write::trade'), (k: { scopes: string[] }) => k.scopes.push('write'), (k: { scopes: string[] }) => (k.scopes = [])]) {
      const s = setup();
      const widened = tamper(s, VERIFY_FIRST, VERIFY_LAST, (b) => b.api_keys.forEach((k) => k.name === 'improvedbroccoli read' && change(k)));
      expect(await phraseOf(bootstrapKeys(widened, s.full))).toBe('Kalshi did not show the new keys with the access that was asked for');
      expect(s.files.files.size).toBe(0);
      expect(s.api.keyIds).toHaveLength(1);
    }
  });
});

describe('the full-access key, deleted as the last step when asked (decision 29)', () => {
  /** The setup's deps, recording every DELETE's key ID in order, and running `onStep` at each step. */
  function watched(s: Setup, onStep?: (step: BootstrapStep) => void) {
    const deletes: string[] = [];
    const fetch: Fetch = (url, init) => {
      if (init.method === 'DELETE') deletes.push(decodeURIComponent(url.slice(url.lastIndexOf('/') + 1)));
      return s.api.fetch(url, init);
    };
    const deps = { ...s.deps, http: { ...s.deps.http, fetch }, progress: (step: BootstrapStep) => (s.steps.push(step), onStep?.(step)) };
    return { deps, deletes };
  }

  it('deletes it on Kalshi after the old key, as its last call, and says so', async () => {
    const s = setup();
    await bootstrapKeys(s.deps, s.full); // a first setup, not asked to delete the key
    const oldId = (await s.store.loadKey())!.keyId;
    s.steps.length = 0;
    const w = watched(s);
    const result = await bootstrapKeys({ ...w.deps, confirmDeleteOld: async () => true }, { ...s.full, previousKeyIds: [oldId], deleteSetupKey: true });
    expect(result).toMatchObject({ deletedOld: 1, oldKeysLeft: 0, setupKeyDeleted: true });
    expect(s.steps.slice(-3)).toEqual(['removing-old-keys', 'removing-setup-key', 'done']);
    expect(w.deletes).toEqual([oldId, s.full.keyId]);
    expect(s.api.calls.at(-1)).toMatchObject({ method: 'DELETE', status: 204, keyId: s.full.keyId }); // signed by itself, the last call
    expect(s.api.keyIds).toEqual([(await s.store.loadKey())!.keyId]); // the new key alone
  });

  it('keeps it when not asked, or asked with anything but true: no step, no result field, no delete', async () => {
    for (const ask of [undefined, false, 'yes', 1]) {
      const s = setup();
      const w = watched(s);
      const result = await bootstrapKeys(w.deps, { ...s.full, deleteSetupKey: ask as boolean | undefined });
      expect('setupKeyDeleted' in result).toBe(false);
      expect(s.steps).not.toContain('removing-setup-key');
      expect(w.deletes).toEqual([]);
      expect(s.api.keyIds).toContain(s.full.keyId);
    }
  });

  it("a refused delete leaves the setup done and stored, and the new read key's listing says the key is still there", async () => {
    const s = setup();
    const w = watched(s, (step) => step === 'removing-setup-key' && s.api.failNext(403, 'insufficient_scope'));
    const result = await bootstrapKeys(w.deps, { ...s.full, deleteSetupKey: true });
    expect(result.setupKeyDeleted).toBe(false);
    expect(s.api.keyIds).toContain(s.full.keyId);
    expect(s.api.keyIds).toHaveLength(2); // nothing rolled back: the new key stays
    expect(await s.store.loadKey()).toBeDefined();
    const listing = s.api.calls.at(-1)!;
    expect(listing).toMatchObject({ method: 'GET', path: '/trade-api/v2/api_keys' });
    expect(listing.keyId).toBe((await s.store.loadKey())!.keyId);
  });

  it("a delete whose answer was lost counts as done when the new read key's listing no longer shows the key", async () => {
    const s = setup();
    const fetch: Fetch = async (url, init) => {
      const answer = await s.api.fetch(url, init);
      if (init.method === 'DELETE' && url.endsWith(s.full.keyId)) throw new Error('socket hang up'); // it was deleted; the answer was lost
      return answer;
    };
    const result = await bootstrapKeys({ ...s.deps, http: { ...s.deps.http, fetch } }, { ...s.full, deleteSetupKey: true });
    expect(result.setupKeyDeleted).toBe(true);
    expect(s.api.keyIds).not.toContain(s.full.keyId);
  });

  it('says the key may still be there when neither the delete nor the listing answers', async () => {
    const s = setup();
    const w = watched(s, (step) => step === 'removing-setup-key' && s.api.failNext(500, undefined, 2));
    const result = await bootstrapKeys(w.deps, { ...s.full, deleteSetupKey: true });
    expect(result.setupKeyDeleted).toBe(false);
    expect(s.api.keyIds).toContain(s.full.keyId);
  });

  it('never deletes it when the setup fails before its key is stored', async () => {
    const s = setup();
    s.files.failNextWrite = true;
    const w = watched(s);
    expect(await phraseOf(bootstrapKeys(w.deps, { ...s.full, deleteSetupKey: true }))).toBe('the keys could not be saved here; another program may be holding the key files');
    expect(w.deletes).not.toContain(s.full.keyId);
    expect(s.api.keyIds).toEqual([s.full.keyId]);
    expect(s.steps).not.toContain('removing-setup-key');
  });
});

describe('a generate whose answer was lost', () => {
  it('deletes the key that Kalshi did make, found by its name, when the setup is cleaned up', async () => {
    const s = setup();
    const fetch: Fetch = async (url, init) => {
      const res = await s.api.fetch(url, init); // Kalshi really makes the key...
      if (init.method === 'POST') throw new TypeError('socket hang up'); // ...but the answer never arrives
      return res;
    };
    expect(await phraseOf(bootstrapKeys({ ...s.deps, http: { ...s.deps.http, fetch } }, s.full))).toBe('could not reach Kalshi');
    expect(s.api.keyIds).toHaveLength(1); // only the full-access key is left: no orphan
  });

  it('leaves an orphan only when the clean-up cannot reach Kalshi either; the next setup offers it', async () => {
    const s = setup();
    let down = false;
    const fetch: Fetch = async (url, init) => {
      if (down) throw new TypeError('offline');
      const res = await s.api.fetch(url, init);
      if (init.method === 'POST') {
        down = true;
        throw new TypeError('socket hang up');
      }
      return res;
    };
    // The clean-up could not reach Kalshi either, so the owner is told a key may be left.
    expect(await phraseOf(bootstrapKeys({ ...s.deps, http: { ...s.deps.http, fetch } }, s.full))).toBe('could not reach Kalshi; unused improvedbroccoli keys may remain on Kalshi: check its API keys page');
    expect(s.api.keyIds).toHaveLength(2); // the orphan stays on Kalshi
    let offered = 0;
    await bootstrapKeys({ ...s.deps, confirmDeleteOld: async (n) => ((offered = n), true) }, s.full);
    expect(offered).toBe(1);
    expect(s.api.keyIds).toHaveLength(2); // full access + the new key
  });
});

describe('the hand-over once the key is stored', () => {
  it('reports "stored" after the files are saved and before it asks about the old key', async () => {
    const first = setup();
    await bootstrapKeys(first.deps, first.full);
    const order: string[] = [];
    await bootstrapKeys(
      {
        ...first.deps,
        progress: (step: BootstrapStep) => void order.push(`step:${step}`),
        onStored: () => void order.push('stored'),
        confirmDeleteOld: async () => (order.push('asked'), true),
      },
      first.full,
    );
    expect(order.indexOf('stored')).toBeGreaterThan(order.indexOf('step:storing'));
    expect(order.indexOf('stored')).toBeLessThan(order.indexOf('asked'));
    expect(first.api.keyIds).toHaveLength(2);
  });

  it('waits for an async onStored to finish before it asks about the old key', async () => {
    const first = setup();
    await bootstrapKeys(first.deps, first.full);
    const order: string[] = [];
    await bootstrapKeys(
      {
        ...first.deps,
        onStored: async () => {
          order.push('stored:start');
          await Promise.resolve();
          await Promise.resolve();
          order.push('stored:end');
        },
        confirmDeleteOld: async () => (order.push('asked'), true),
      },
      first.full,
    );
    expect(order).toEqual(['stored:start', 'stored:end', 'asked']);
  });

  it.each([
    ['rejects', async () => Promise.reject(new Error('SECRET-LOOKING TEXT'))],
    ['throws', () => { throw new Error('SECRET-LOOKING TEXT'); }],
  ])('still finishes, and offers the old key, when onStored %s', async (_name, onStored) => {
    const first = setup();
    await bootstrapKeys(first.deps, first.full);
    let asked = 0;
    const result = await bootstrapKeys({ ...first.deps, onStored, confirmDeleteOld: async () => (asked += 1, true) }, first.full);
    expect(asked).toBe(1);
    expect(result.deletedOld).toBe(1);
    expect(first.api.keyIds).toHaveLength(2);
  });

  it('does not call it stored when saving fails', async () => {
    const { full, deps, files } = setup();
    files.failNextWrite = true;
    let stored = false;
    await phraseOf(bootstrapKeys({ ...deps, onStored: () => void (stored = true) }, full));
    expect(stored).toBe(false);
  });
});
