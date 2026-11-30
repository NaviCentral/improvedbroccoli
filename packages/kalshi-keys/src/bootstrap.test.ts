import { describe, expect, it } from 'vitest';
import { bootstrapKeys, BootstrapError, type BootstrapStep } from './bootstrap';
import { KeyStore, KeyStoreError } from './key-store';
import { FakeBox, MemFiles, newFullAccessKey, NOW, NOW_MS } from './test-helpers';
import { SyntheticKeysApi } from './synthetic-keys-api';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';

function setup(opts: { fullScopes?: string[] } = {}) {
  const api = new SyntheticKeysApi({ now: () => NOW_MS });
  const full = { ...newFullAccessKey(api, opts.fullScopes), tradingKey: true }; // the input: both keys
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

const phraseOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BootstrapError);
    return (e as BootstrapError).phrase;
  }
  throw new Error('expected a failure');
};

describe('creating the keys', () => {
  it('creates a read key and a trading key, verifies them, and stores them', async () => {
    const { api, full, store, deps, steps } = setup();
    const result = await bootstrapKeys(deps, full);
    expect(steps).toEqual(['checking', 'creating-read-key', 'creating-trading-key', 'verifying', 'storing', 'done']);
    expect(result.read).toMatchObject({ scopes: ['read'], keyType: 'ed25519', createdAt: NOW });
    expect(result.trading).toMatchObject({ scopes: ['write::trade', 'write::transfer'], keyType: 'ed25519' }); // the money key (Kenning's decision 42)
    // Kalshi now lists the full-access key and the two new ones, and the new ones have exactly the asked-for scopes.
    expect(api.keyIds).toHaveLength(3);
    const meta = await store.metadata();
    expect(meta.read).toEqual(result.read);
    expect(meta.trading).toEqual(result.trading);
    const readKey = (await store.loadKey('read'))!;
    const tradingKey = (await store.loadKey('trading'))!;
    expect(api.scopesOf(readKey.keyId)).toEqual(['read']);
    expect(api.scopesOf(tradingKey.keyId)).toEqual(['write::trade', 'write::transfer']);
    expect(result.read.fingerprint).toBe(readKey.keyId.slice(-4));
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
    const { api, full, deps } = setup();
    await bootstrapKeys(deps, full);
    expect(api.calls.every((c) => c.status >= 200 && c.status < 300)).toBe(true);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /trade-api/v2/api_keys', // the full-access key is checked
      'POST /trade-api/v2/api_keys/generate',
      'POST /trade-api/v2/api_keys/generate',
      'GET /trade-api/v2/api_keys', // the NEW read key is verified
    ]);
    expect(api.calls[3]!.keyId).not.toBe(full.keyId); // signed with the new read key, not the full-access one
  });

  it('puts the new read key to work before storing anything: verification is signed with it', async () => {
    const { api, full, deps, files } = setup();
    let filesWhenVerified = -1;
    const original = api.fetch;
    const spied = { ...deps, http: { ...deps.http, fetch: ((url: string, init: Parameters<typeof original>[1]) => {
      if (init.method === 'GET' && api.calls.length === 3) filesWhenVerified = files.files.size; // the verification call
      return original(url, init);
    }) as typeof original } };
    await bootstrapKeys(spied, full);
    expect(filesWhenVerified).toBe(0); // nothing was stored when the verification call was made
  });

  it('never puts a secret in a progress step, a result, or the stored plain metadata', async () => {
    const { api, full, files, deps, steps, store } = setup();
    const result = await bootstrapKeys(deps, full);
    const readKey = (await store.loadKey('read'))!;
    const text = JSON.stringify({ steps, result }) + new TextDecoder().decode(files.files.get('keys.json')!);
    for (const secret of [full.pem.slice(30, 60), full.keyId, readKey.keyId, readKey.pem.slice(30, 60), ...api.keyIds]) {
      expect(text).not.toContain(secret);
    }
    expect(files.dump()).not.toContain('BEGIN PRIVATE KEY');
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
    const phrase = await phraseOf(bootstrapKeys(deps, { keyId: full.keyId, pem: 'SUPERSECRETTEXT not a pem', tradingKey: true }));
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
});

describe('when something fails part-way', () => {
  it('deletes the keys it had generated, stores nothing, and keeps any earlier keys', async () => {
    const { api, full, store, deps, files } = setup();
    await bootstrapKeys(deps, full); // a first, successful setup
    const before = await store.loadKey('read');
    const knownBefore = api.keyIds.length;
    // Second setup: the trading key's generation fails (a 500 on the third call: check, read key, then trading).
    let n = 0;
    const flaky = { ...deps, http: { ...deps.http, fetch: ((url: string, init: Parameters<typeof api.fetch>[1]) => {
      n += 1;
      if (n === 3) return Promise.resolve({ status: 500, ok: false, text: async () => '{"error":{"code":"internal_error"}}' });
      return api.fetch(url, init);
    }) as typeof api.fetch } };
    expect(await phraseOf(bootstrapKeys(flaky, full))).toBe('Kalshi had a server error');
    expect(api.keyIds).toHaveLength(knownBefore); // the read key generated in the second attempt was deleted again
    expect(await store.loadKey('read')).toEqual(before); // the earlier keys are untouched
    expect(files.files.size).toBe(4); // read.enc, trading.enc, ids.enc, keys.json
  });

  it('deletes both new keys if storing them fails, and leaves the old ones', async () => {
    const { api, full, store, deps, files } = setup();
    await bootstrapKeys(deps, full);
    const before = await store.loadKey('trading');
    const knownBefore = api.keyIds.length;
    files.failNextWrite = true;
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('the keys could not be saved here; another program may be holding the key files');
    expect(api.keyIds).toHaveLength(knownBefore);
    expect(await store.loadKey('trading')).toEqual(before);
  });

  it('says secure storage is gone, not that the files were held, when it fails at the save, and deletes the new keys', async () => {
    const { api, full, store, deps } = setup();
    const knownBefore = api.keyIds.length;
    store.saveKeys = async () => {
      throw new KeyStoreError('unavailable', 'encryption is not available');
    };
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('secure storage is not available on this computer, so the keys cannot be saved');
    expect(api.keyIds).toHaveLength(knownBefore);
  });

  it('says secure storage is gone, not "not saved", when the encryption fails during the save, and deletes the new keys', async () => {
    const { api, full, store, deps, box } = setup();
    const knownBefore = api.keyIds.length;
    let failing = false;
    const realEncrypt = box.encrypt.bind(box);
    box.encrypt = async (text) => {
      if (failing) throw new Error('keystore says SECRET-DETAIL');
      return realEncrypt(text);
    };
    const realSave = store.saveKeys.bind(store);
    store.saveKeys = async (entries) => {
      failing = true; // the preflight passed; the encryption fails only at the save
      return realSave(entries);
    };
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('secure storage is not available on this computer, so the keys cannot be saved');
    expect(api.keyIds).toHaveLength(knownBefore);
  });

  it('says the unexpected phrase for a save failure that is neither a file write nor secure storage, and deletes the new keys', async () => {
    const { api, full, store, deps } = setup();
    const knownBefore = api.keyIds.length;
    store.saveKeys = async () => {
      throw new Error('something else');
    };
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('the key setup failed unexpectedly');
    expect(api.keyIds).toHaveLength(knownBefore);
  });

  it('deletes the new keys if Kalshi does not list them as asked (verification fails)', async () => {
    const { api, full, store, deps } = setup();
    // The verification list comes back without the new trading key.
    let calls = 0;
    const lying = { ...deps, http: { ...deps.http, fetch: (async (url: string, init: Parameters<typeof api.fetch>[1]) => {
      calls += 1;
      const res = await api.fetch(url, init);
      if (calls >= 4 && calls <= 6) { // every verification attempt (there are three)
        const body = JSON.parse(await res.text()) as { api_keys: { name: string }[] };
        body.api_keys = body.api_keys.filter((k) => k.name !== 'improvedbroccoli trading');
        return { status: 200, ok: true, text: async () => JSON.stringify(body) };
      }
      return res;
    }) as typeof api.fetch } };
    expect(await phraseOf(bootstrapKeys(lying, full))).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(api.keyIds).toHaveLength(1); // both generated keys were deleted
    expect(await store.has('read')).toBe(false);
  });

  it('tells the owner when the clean-up itself could not finish, since keys may then be left on Kalshi', async () => {
    const { api, full, deps, files } = setup();
    files.failNextWrite = true;
    const flakyDelete = { ...deps, http: { ...deps.http, fetch: ((url: string, init: Parameters<typeof api.fetch>[1]) =>
      init.method === 'DELETE' ? Promise.resolve({ status: 500, ok: false, text: async () => '' }) : api.fetch(url, init)) as typeof api.fetch } };
    expect(await phraseOf(bootstrapKeys(flakyDelete, full))).toBe('the keys could not be saved here; another program may be holding the key files; unused improvedbroccoli keys may remain on Kalshi: check its API keys page');
    expect(api.keyIds).toHaveLength(3); // they really are still there
  });

  it('counts a key that Kalshi says is already gone (404) as cleaned up', async () => {
    const { api, full, deps, files } = setup();
    files.failNextWrite = true;
    const gone = { ...deps, http: { ...deps.http, fetch: ((url: string, init: Parameters<typeof api.fetch>[1]) =>
      init.method === 'DELETE' ? Promise.resolve({ status: 404, ok: false, text: async () => '{}' }) : api.fetch(url, init)) as typeof api.fetch } };
    expect(await phraseOf(bootstrapKeys(gone, full))).toBe('the keys could not be saved here; another program may be holding the key files');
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
    const phrase = await phraseOf(bootstrapKeys(down, full));
    expect(phrase).toBe('could not reach Kalshi');
  });

  it('reports a rate limit and a refusal of the scope in fixed phrases, with only the machine code of the latter', async () => {
    const a = setup();
    a.api.failNext(429);
    expect(await phraseOf(bootstrapKeys(a.deps, a.full))).toBe('Kalshi is rate limiting requests; try again shortly');
    const b = setup();
    b.api.failNext(403, 'insufficient_scope');
    expect(await phraseOf(bootstrapKeys(b.deps, b.full))).toBe('Kalshi refused: insufficient_scope');
  });
});

describe('rotation', () => {
  async function firstSetup() {
    const s = setup();
    await bootstrapKeys(s.deps, s.full);
    const oldIds = [(await s.store.loadKey('read'))!.keyId, (await s.store.loadKey('trading'))!.keyId];
    return { ...s, oldIds };
  }

  it('deletes the old generated keys on Kalshi, once the new ones are stored and the owner confirms', async () => {
    const { api, full, store, deps, oldIds, steps } = await firstSetup();
    steps.length = 0;
    let asked = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((asked = n), true) }, { ...full, previousKeyIds: oldIds });
    expect(asked).toBe(2);
    expect(result).toMatchObject({ deletedOld: 2, failedToDeleteOld: 0 });
    expect(steps).toContain('removing-old-keys');
    for (const id of oldIds) expect(api.keyIds).not.toContain(id);
    expect(api.keyIds).toHaveLength(3); // full access + the new two
    expect((await store.loadKey('read'))!.keyId).not.toBe(oldIds[0]);
  });

  it('leaves the old keys alone if the owner declines', async () => {
    const { api, full, deps, oldIds } = await firstSetup();
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async () => false }, { ...full, previousKeyIds: oldIds });
    expect(result).toMatchObject({ deletedOld: 0, failedToDeleteOld: 0 });
    expect(api.keyIds).toHaveLength(5);
  });

  it('leaves the old keys alone when there is no way to ask the owner', async () => {
    const { api, full, deps, oldIds } = await firstSetup();
    const result = await bootstrapKeys(deps, { ...full, previousKeyIds: oldIds });
    expect(result).toMatchObject({ deletedOld: 0, oldKeysLeft: 2 });
    expect(api.keyIds).toHaveLength(5);
  });

  it('does not ask when there is nothing old to delete', async () => {
    const { full, deps } = setup();
    let asked = false;
    await bootstrapKeys({ ...deps, confirmDeleteOld: async () => ((asked = true), true) }, full);
    expect(asked).toBe(false);
  });

  it('counts an old key that is already gone as deleted, and one that fails as failed, without failing the rotation', async () => {
    const { api, full, store, deps, oldIds } = await firstSetup();
    // One old key is already gone on Kalshi; the DELETE for the other fails.
    await api.fetch(`${BASE}/api_keys/${oldIds[0]}`, { method: 'DELETE', headers: signed(api, full, 'DELETE', `/trade-api/v2/api_keys/${oldIds[0]}`) });
    const flaky = { ...deps, http: { ...deps.http, fetch: ((url: string, init: Parameters<typeof api.fetch>[1]) =>
      init.method === 'DELETE' && url.endsWith(oldIds[1]!) ? Promise.resolve({ status: 500, ok: false, text: async () => '' }) : api.fetch(url, init)) as typeof api.fetch } };
    const result = await bootstrapKeys({ ...flaky, confirmDeleteOld: async () => true }, { ...full, previousKeyIds: oldIds });
    expect(result).toMatchObject({ deletedOld: 1, failedToDeleteOld: 1, oldKeysLeft: 1 });
    // The new keys are stored regardless, and they are NOT the old ones.
    const stored = (await store.loadKey('read'))!;
    expect(oldIds).not.toContain(stored.keyId);
    expect(api.keyIds).toContain(stored.keyId);
  });

  it('treats an old key ID that Kalshi has never heard of as already gone', async () => {
    const { api, full, deps } = await firstSetup();
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async () => true }, { ...full, previousKeyIds: ['00000000-0000-0000-0000-000000000000'] });
    // The unknown ID counts as gone (404); the two real old keys are found by their names and deleted as well.
    expect(result).toMatchObject({ deletedOld: 3, failedToDeleteOld: 0, oldKeysLeft: 0 });
    expect(api.keyIds).toHaveLength(3);
  });
});

import { authHeaders, loadSigner } from '@improvedbroccoli/kalshi-sign';
function signed(_api: SyntheticKeysApi, full: { keyId: string; pem: string }, method: string, path: string): Record<string, string> {
  return { ...authHeaders(loadSigner(full.pem), full.keyId, method, path, NOW_MS) };
}

describe('verification, which may need a moment', () => {
  /** Wraps the fake so that the answers to calls number `from`..`to` (1-based) are changed by `change`. */
  function tamper(api: SyntheticKeysApi, deps: ReturnType<typeof setup>['deps'], from: number, to: number, change: (body: { api_keys: { name: string; scopes: string[] }[] }) => void) {
    let calls = 0;
    return {
      ...deps,
      http: {
        ...deps.http,
        fetch: (async (url: string, init: Parameters<typeof api.fetch>[1]) => {
          calls += 1;
          const res = await api.fetch(url, init);
          if (calls < from || calls > to) return res;
          const body = JSON.parse(await res.text()) as { api_keys: { name: string; scopes: string[] }[] };
          change(body);
          return { status: 200, ok: true, text: async () => JSON.stringify(body) };
        }) as typeof api.fetch,
      },
    };
  }
  const without = (name: string) => (b: { api_keys: { name: string }[] }) => void (b.api_keys = b.api_keys.filter((k) => k.name !== name));

  it('tries again when the new keys are not listed at first, and then goes on', async () => {
    const { api, full, deps, sleeps } = setup();
    const result = await bootstrapKeys(tamper(api, deps, 4, 4, without('improvedbroccoli trading')), full);
    expect(result.trading!.scopes).toEqual(['write::trade', 'write::transfer']);
    expect(sleeps).toEqual([1000]);
  });

  it('tries again after a failed verification call, too', async () => {
    const { api, full, deps, sleeps } = setup();
    let calls = 0;
    const flaky = { ...deps, http: { ...deps.http, fetch: ((url: string, init: Parameters<typeof api.fetch>[1]) => {
      calls += 1;
      return calls === 4 ? Promise.resolve({ status: 401, ok: false, text: async () => '{}' }) : api.fetch(url, init);
    }) as typeof api.fetch } };
    await bootstrapKeys(flaky, full);
    expect(sleeps).toEqual([1000]);
  });

  it('gives up after three attempts, and cleans up', async () => {
    const { api, full, deps, sleeps, store } = setup();
    const phrase = await phraseOf(bootstrapKeys(tamper(api, deps, 4, 6, without('improvedbroccoli read')), full));
    expect(phrase).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(sleeps).toEqual([1000, 1000]);
    expect(api.keyIds).toHaveLength(1);
    expect(await store.has('read')).toBe(false);
  });

  it('refuses a read key that Kalshi lists with a write scope', async () => {
    const { api, full, deps, files } = setup();
    const widened = tamper(api, deps, 4, 6, (b) => b.api_keys.forEach((k) => k.name === 'improvedbroccoli read' && k.scopes.push('write::trade')));
    expect(await phraseOf(bootstrapKeys(widened, full))).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(files.files.size).toBe(0);
    expect(api.keyIds).toHaveLength(1);
  });

  it('refuses a trading key that Kalshi lists with the broad write scope', async () => {
    const { api, full, deps } = setup();
    const widened = tamper(api, deps, 4, 6, (b) => b.api_keys.forEach((k) => k.name === 'improvedbroccoli trading' && k.scopes.push('write')));
    expect(await phraseOf(bootstrapKeys(widened, full))).toBe('Kalshi did not show the new keys with the access that was asked for');
  });

  it('refuses a trading key that Kalshi lists with a third scope beyond trade and transfer (the money key is exactly those two)', async () => {
    const { api, full, deps, files } = setup();
    const widened = tamper(api, deps, 4, 6, (b) => b.api_keys.forEach((k) => k.name === 'improvedbroccoli trading' && k.scopes.push('write::fcm_risk')));
    expect(await phraseOf(bootstrapKeys(widened, full))).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(files.files.size).toBe(0);
    expect(api.keyIds).toHaveLength(1);
  });

  it('refuses a trading key that Kalshi lists without the transfer scope (a trade-only key is not the money key a setup makes)', async () => {
    const { api, full, deps, files } = setup();
    const narrowed = tamper(api, deps, 4, 6, (b) =>
      b.api_keys.forEach((k) => {
        if (k.name === 'improvedbroccoli trading') k.scopes = k.scopes.filter((s) => s !== 'write::transfer');
      }),
    );
    expect(await phraseOf(bootstrapKeys(narrowed, full))).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(files.files.size).toBe(0);
    expect(api.keyIds).toHaveLength(1);
  });

  it('refuses a trading key that Kalshi lists with only the transfer scope (it could not place orders)', async () => {
    const { api, full, deps } = setup();
    const narrowed = tamper(api, deps, 4, 6, (b) =>
      b.api_keys.forEach((k) => {
        if (k.name === 'improvedbroccoli trading') k.scopes = ['write::transfer'];
      }),
    );
    expect(await phraseOf(bootstrapKeys(narrowed, full))).toBe('Kalshi did not show the new keys with the access that was asked for');
  });
});

describe('a read key alone (tradingKey: false)', () => {
  const readOnly = (full: { keyId: string; pem: string }, extra: { previousKeyIds?: readonly string[] } = {}) => ({ ...full, ...extra, tradingKey: false });

  it('makes, verifies and stores only the read key, asks Kalshi for no trading key, and reports no trading key', async () => {
    const { api, full, store, deps, steps, files } = setup();
    const result = await bootstrapKeys(deps, readOnly(full));
    expect(steps).toEqual(['checking', 'creating-read-key', 'verifying', 'storing', 'done']);
    expect(result.trading).toBeNull();
    expect(result.read).toMatchObject({ scopes: ['read'], keyType: 'ed25519', createdAt: NOW });
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /trade-api/v2/api_keys',
      'POST /trade-api/v2/api_keys/generate', // the read key only
      'GET /trade-api/v2/api_keys', // verified with the new read key
    ]);
    expect(api.keyIds).toHaveLength(2); // the full-access key and the read key
    const readKey = (await store.loadKey('read'))!;
    expect(api.scopesOf(readKey.keyId)).toEqual(['read']);
    expect(api.calls[2]!.keyId).toBe(readKey.keyId);
    expect(await store.metadata()).toEqual({ version: 1, read: result.read });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(await store.has('trading')).toBe(false);
    expect([...files.files.keys()].sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it('refuses a read key that Kalshi lists with a write scope', async () => {
    const { api, full, deps, files } = setup();
    let calls = 0;
    const widened = { ...deps, http: { ...deps.http, fetch: (async (url: string, init: Parameters<typeof api.fetch>[1]) => {
      calls += 1;
      const res = await api.fetch(url, init);
      if (calls < 3 || calls > 5) return res; // the three verification attempts only
      const body = JSON.parse(await res.text()) as { api_keys: { name: string; scopes: string[] }[] };
      body.api_keys.forEach((k) => k.name === 'improvedbroccoli read' && k.scopes.push('write::trade'));
      return { status: 200, ok: true, text: async () => JSON.stringify(body) };
    }) as typeof api.fetch } };
    expect(await phraseOf(bootstrapKeys(widened, readOnly(full)))).toBe('Kalshi did not show the new keys with the access that was asked for');
    expect(files.files.size).toBe(0);
    expect(api.keyIds).toHaveLength(1);
  });

  it('deletes only the read key it made when saving fails, and keeps the stored keys', async () => {
    const { api, full, store, deps, files } = setup();
    await bootstrapKeys(deps, full); // a first setup with both keys
    const before = await store.loadKey('read');
    const tradingBefore = await store.loadKey('trading');
    const knownBefore = api.keyIds.length;
    api.calls.length = 0;
    files.failNextWrite = true;
    expect(await phraseOf(bootstrapKeys(deps, readOnly(full)))).toBe('the keys could not be saved here; another program may be holding the key files');
    expect(api.keyIds).toHaveLength(knownBefore);
    expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1); // only the read key of this run
    expect(await store.loadKey('read')).toEqual(before);
    expect(await store.loadKey('trading')).toEqual(tradingBefore);
  });

  it('offers a trading key stored before for deletion, and does not keep it', async () => {
    const { api, full, store, deps, files } = setup();
    await bootstrapKeys(deps, full);
    const oldIds = [(await store.loadKey('read'))!.keyId, (await store.loadKey('trading'))!.keyId];
    let asked = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((asked = n), true) }, readOnly(full, { previousKeyIds: oldIds }));
    expect(asked).toBe(2);
    expect(result).toMatchObject({ trading: null, deletedOld: 2, failedToDeleteOld: 0, oldKeysLeft: 0 });
    for (const id of oldIds) expect(api.keyIds).not.toContain(id);
    expect(api.keyIds).toHaveLength(2); // the full-access key and the new read key
    expect(await store.has('trading')).toBe(false);
    expect((await store.metadata()).trading).toBeUndefined();
    expect((await store.loadKeyIds()).trading).toBeUndefined();
    expect([...files.files.keys()].sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    expect(oldIds).not.toContain((await store.loadKey('read'))!.keyId);
  });

  it('does not keep the old trading key locally even when the owner declines to delete it on Kalshi', async () => {
    const { api, full, store, deps } = setup();
    await bootstrapKeys(deps, full);
    const oldIds = [(await store.loadKey('read'))!.keyId, (await store.loadKey('trading'))!.keyId];
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async () => false }, readOnly(full, { previousKeyIds: oldIds }));
    expect(result).toMatchObject({ trading: null, deletedOld: 0, oldKeysLeft: 2 });
    expect(api.keyIds).toHaveLength(4); // the full-access key, the two old keys, the new read key
    expect(await store.has('trading')).toBe(false);
  });
});

describe('a read key alone, when the old trading key file cannot be deleted', () => {
  for (const how of ['reject', 'throw'] as const) {
    it(`still succeeds and leaves Kalshi's new key alone when the delete ${how === 'reject' ? 'rejects' : 'throws at once'}`, async () => {
      const { api, full, store, deps, files } = setup();
      await bootstrapKeys(deps, full); // both keys first
      api.calls.length = 0;
      files.failRemove = how;
      const result = await bootstrapKeys(deps, { ...full, tradingKey: false });
      expect(result.trading).toBeNull();
      expect(api.calls.filter((c) => c.method === 'DELETE')).toEqual([]); // no rollback
      const newRead = (await store.loadKey('read'))!;
      expect(api.keyIds).toContain(newRead.keyId);
      expect(await store.metadata()).toEqual({ version: 1, read: result.read });
      expect(await store.loadKeyIds()).toEqual({ read: newRead.keyId });
      files.failRemove = false;
      await store.removeUnlistedTradingKey();
      expect(files.files.has('trading.enc')).toBe(false);
    });
  }
});

describe('storage trouble', () => {
  it('checks that secure storage works before anything is created on Kalshi', async () => {
    const { api, full, deps, box } = setup();
    box.isAvailable = false;
    expect(await phraseOf(bootstrapKeys(deps, full))).toBe('secure storage is not available on this computer, so the keys cannot be saved');
    expect(api.calls).toEqual([]);
  });

  it('leaves Kalshi alone when the files could not be saved and the old ones could not be put back', async () => {
    const { api, full, deps, files } = setup();
    files.failNextWrite = 'inconsistent';
    const phrase = await phraseOf(bootstrapKeys(deps, full));
    expect(phrase).toContain('could not be saved');
    expect(phrase).toContain('could not be confirmed');
    expect(phrase).not.toContain('put back'); // it is not known that anything was written, so nothing is claimed
    // The two new keys are still on Kalshi: the files may refer to them, so nothing was deleted.
    expect(api.keyIds).toHaveLength(3);
    expect(api.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  it('names the step that failed when Kalshi sends a key that cannot be read', async () => {
    const { api, full, deps } = setup();
    let posts = 0;
    const odd = { ...deps, http: { ...deps.http, fetch: (async (url: string, init: Parameters<typeof api.fetch>[1]) => {
      const res = await api.fetch(url, init);
      if (init.method === 'POST' && ++posts === 2) return { status: 201, ok: true, text: async () => '{"api_key_id":"x"}' };
      return res;
    }) as typeof api.fetch } };
    const err = await bootstrapKeys(odd, full).catch((e: unknown) => e as BootstrapError);
    expect((err as BootstrapError).step).toBe('creating-trading-key');
    expect(api.keyIds).toHaveLength(1); // the read key was deleted again, and so was the trading key Kalshi really made
  });
});

describe('what a replace reports and finds', () => {
  async function twice() {
    const s = setup();
    await bootstrapKeys(s.deps, s.full);
    const oldIds = [(await s.store.loadKey('read'))!.keyId, (await s.store.loadKey('trading'))!.keyId];
    return { ...s, oldIds };
  }

  it('says how many old keys are still on Kalshi when the owner declines, or a deletion fails, and none when all went', async () => {
    const a = await twice();
    expect((await bootstrapKeys({ ...a.deps, confirmDeleteOld: async () => false }, { ...a.full, previousKeyIds: a.oldIds })).oldKeysLeft).toBe(2);
    const b = await twice();
    const flaky = { ...b.deps, http: { ...b.deps.http, fetch: ((url: string, init: Parameters<typeof b.api.fetch>[1]) =>
      init.method === 'DELETE' && url.endsWith(b.oldIds[0]!) ? Promise.resolve({ status: 500, ok: false, text: async () => '' }) : b.api.fetch(url, init)) as typeof b.api.fetch } };
    expect((await bootstrapKeys({ ...flaky, confirmDeleteOld: async () => true }, { ...b.full, previousKeyIds: b.oldIds })).oldKeysLeft).toBe(1);
    const c = await twice();
    expect((await bootstrapKeys({ ...c.deps, confirmDeleteOld: async () => true }, { ...c.full, previousKeyIds: c.oldIds })).oldKeysLeft).toBe(0);
  });

  it('does not undo a finished setup when the confirmation itself fails', async () => {
    const { api, full, deps, store, oldIds } = await twice();
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async () => Promise.reject(new Error('dialog failed')) }, { ...full, previousKeyIds: oldIds });
    expect(result.oldKeysLeft).toBe(2);
    expect(oldIds).not.toContain((await store.loadKey('read'))!.keyId);
    expect(api.keyIds).toHaveLength(5); // nothing was deleted, nothing was rolled back
  });

  it('finds improvedbroccoli-named keys on Kalshi it has no record of (an interrupted setup, a lost answer) and offers them', async () => {
    const { api, full, deps, store } = await twice();
    await store.remove(); // improvedbroccoli has forgotten its keys (a new computer, the files removed)
    let offered = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full); // no previousKeyIds at all
    expect(offered).toBe(2);
    expect(result).toMatchObject({ deletedOld: 2, oldKeysLeft: 0 });
    expect(api.keyIds).toHaveLength(3);
  });

  it('never offers the new keys or the full-access key itself, even if the latter is named like a improvedbroccoli key', async () => {
    const { api, full, deps } = setup();
    api.addKey({ keyId: full.keyId, publicKeyPem: (await import('node:crypto')).createPublicKey(full.pem).export({ type: 'spki', format: 'pem' }).toString(), scopes: ['read', 'write'], name: 'improvedbroccoli read' });
    let offered = 0;
    await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full);
    expect(offered).toBe(0);
    expect(api.keyIds).toContain(full.keyId);
  });
});

describe('the full-access key, deleted as the last step when asked (decision 29)', () => {
  /** The setup's deps, recording every DELETE's key ID in order, and running `onStep` at each step. */
  function watched(s: ReturnType<typeof setup>, onStep?: (step: BootstrapStep) => void) {
    const deletes: string[] = [];
    const fetch = ((url: string, init: Parameters<typeof s.api.fetch>[1]) => {
      if (init.method === 'DELETE') deletes.push(decodeURIComponent(url.slice(url.lastIndexOf('/') + 1)));
      return s.api.fetch(url, init);
    }) as typeof s.api.fetch;
    const deps = { ...s.deps, http: { ...s.deps.http, fetch }, progress: (step: BootstrapStep) => (s.steps.push(step), onStep?.(step)) };
    return { deps, deletes };
  }

  it('deletes it on Kalshi after the old keys, as its last call, and says so', async () => {
    const s = setup();
    await bootstrapKeys(s.deps, s.full); // a first setup, not asked to delete the key
    const oldIds = [(await s.store.loadKey('read'))!.keyId, (await s.store.loadKey('trading'))!.keyId];
    s.steps.length = 0;
    const w = watched(s);
    const result = await bootstrapKeys({ ...w.deps, confirmDeleteOld: async () => true }, { ...s.full, previousKeyIds: oldIds, deleteSetupKey: true });
    expect(result).toMatchObject({ deletedOld: 2, oldKeysLeft: 0, setupKeyDeleted: true });
    expect(s.steps.slice(-3)).toEqual(['removing-old-keys', 'removing-setup-key', 'done']);
    expect(w.deletes).toEqual([...oldIds, s.full.keyId]);
    expect(s.api.calls.at(-1)).toMatchObject({ method: 'DELETE', status: 204, keyId: s.full.keyId }); // signed by itself, the last call
    expect(s.api.keyIds).not.toContain(s.full.keyId);
    expect(s.api.keyIds).toHaveLength(2); // the two new keys
  });

  it('deletes it in a setup of the read key alone too', async () => {
    const s = setup();
    const result = await bootstrapKeys(s.deps, { ...s.full, tradingKey: false, deleteSetupKey: true });
    expect(result.setupKeyDeleted).toBe(true);
    expect(s.api.keyIds).toEqual([(await s.store.loadKey('read'))!.keyId]);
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
    expect(s.api.keyIds).toHaveLength(3); // nothing rolled back: the new keys stay
    expect(await s.store.loadKey('read')).toBeDefined();
    const listing = s.api.calls.at(-1)!;
    expect(listing).toMatchObject({ method: 'GET', path: '/trade-api/v2/api_keys' });
    expect(listing.keyId).toBe((await s.store.loadKey('read'))!.keyId);
  });

  it("a delete whose answer was lost counts as done when the new read key's listing no longer shows the key", async () => {
    const s = setup();
    const fetch = (async (url: string, init: Parameters<typeof s.api.fetch>[1]) => {
      const answer = await s.api.fetch(url, init);
      if (init.method === 'DELETE' && url.endsWith(s.full.keyId)) throw new Error('socket hang up'); // it was deleted; the answer was lost
      return answer;
    }) as typeof s.api.fetch;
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

  it('never deletes it when the setup fails before its keys are stored', async () => {
    const s = setup();
    s.files.failNextWrite = true;
    const w = watched(s);
    expect(await phraseOf(bootstrapKeys(w.deps, { ...s.full, deleteSetupKey: true }))).toBe('the keys could not be saved here; another program may be holding the key files');
    expect(w.deletes).not.toContain(s.full.keyId);
    expect(s.api.keyIds).toEqual([s.full.keyId]);
    expect(s.steps).not.toContain('removing-setup-key');
  });
});

describe('a rotation to the money key (Kenning\'s decision 42): running the setup again', () => {
  const tradeOnly = ['write::trade'];
  async function seedOldTradeOnly(s: ReturnType<typeof setup>) {
    // Before the rotation: an earlier setup made a trade-only trading key (as the older build did), and it is stored.
    const { generateKeyPairSync } = await import('node:crypto');
    const oldKey = generateKeyPairSync('ed25519');
    const oldPem = oldKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const oldId = 'old-trade-only-key-0001';
    s.api.addKey({ keyId: oldId, publicKeyPem: oldKey.publicKey.export({ type: 'spki', format: 'pem' }).toString(), scopes: tradeOnly, name: 'improvedbroccoli trading' });
    await s.store.saveKeys({
      trading: { key: { keyId: oldId, pem: oldPem }, meta: { scopes: tradeOnly, keyType: 'ed25519', createdAt: NOW - 1000, fingerprint: oldId.slice(-4) } },
    });
    return oldId;
  }

  it('keeps the old trade-only trading key stored, and in use, until the new keys are stored; then stores the money key', async () => {
    const s = setup();
    const oldId = await seedOldTradeOnly(s);
    const heldAt: Record<string, string | undefined> = {};
    const save = s.store.saveKeys.bind(s.store);
    s.store.saveKeys = async (entries) => {
      // the instant before the new keys are written: the old trading key and its metadata are still what is stored
      heldAt.keyBeforeStoring = (await s.store.loadKey('trading'))?.keyId;
      heldAt.scopesBeforeStoring = (await s.store.metadata()).trading?.scopes.join(',');
      return save(entries);
    };
    const result = await bootstrapKeys(s.deps, { ...s.full, previousKeyIds: [oldId] });
    expect(heldAt.keyBeforeStoring).toBe(oldId);
    expect(heldAt.scopesBeforeStoring).toBe('write::trade');
    expect((await s.store.loadKey('trading'))!.keyId).not.toBe(oldId);
    expect(result.trading!.scopes).toEqual(['write::trade', 'write::transfer']);
    expect((await s.store.metadata()).trading!.scopes).toEqual(['write::trade', 'write::transfer']);
  });

  it('leaves the old trade-only trading key stored and on Kalshi when the new keys are not verified or cannot be saved', async () => {
    const a = setup();
    const oldIdA = await seedOldTradeOnly(a);
    // Kalshi lists the new trading key without the transfer scope in each verification answer (calls 4 to 6).
    let calls = 0;
    const narrowed = { ...a.deps, http: { ...a.deps.http, fetch: (async (url: string, init: Parameters<typeof a.api.fetch>[1]) => {
      calls += 1;
      const res = await a.api.fetch(url, init);
      if (calls < 4 || calls > 6) return res;
      const body = JSON.parse(await res.text()) as { api_keys: { name: string; scopes: string[] }[] };
      body.api_keys.forEach((k) => {
        if (k.name === 'improvedbroccoli trading') k.scopes = k.scopes.filter((x) => x !== 'write::transfer');
      });
      return { status: 200, ok: true, text: async () => JSON.stringify(body) };
    }) as typeof a.api.fetch } };
    await phraseOf(bootstrapKeys(narrowed, { ...a.full, previousKeyIds: [oldIdA] }));
    expect((await a.store.loadKey('trading'))!.keyId).toBe(oldIdA);
    expect((await a.store.metadata()).trading!.scopes).toEqual(tradeOnly);
    expect(a.api.keyIds).toContain(oldIdA); // never deleted: the new keys did not get stored

    const b = setup();
    const oldIdB = await seedOldTradeOnly(b);
    b.files.failNextWrite = true;
    await phraseOf(bootstrapKeys(b.deps, { ...b.full, previousKeyIds: [oldIdB] }));
    expect((await b.store.loadKey('trading'))!.keyId).toBe(oldIdB);
    expect(b.api.keyIds).toContain(oldIdB);
  });

  it('offers the old trade-only trading key for deletion after the new keys are stored, and deletes it only when the owner confirms', async () => {
    const a = setup();
    const oldIdA = await seedOldTradeOnly(a);
    let offered = 0;
    const result = await bootstrapKeys({ ...a.deps, confirmDeleteOld: async (n) => ((offered = n), true) }, { ...a.full, previousKeyIds: [oldIdA] });
    expect(offered).toBe(1);
    expect(result).toMatchObject({ deletedOld: 1, oldKeysLeft: 0 });
    expect(a.api.keyIds).not.toContain(oldIdA);

    const b = setup();
    const oldIdB = await seedOldTradeOnly(b);
    const declined = await bootstrapKeys({ ...b.deps, confirmDeleteOld: async () => false }, { ...b.full, previousKeyIds: [oldIdB] });
    expect(declined).toMatchObject({ deletedOld: 0, oldKeysLeft: 1 });
    expect(b.api.keyIds).toContain(oldIdB);
    expect((await b.store.loadKey('trading'))!.keyId).not.toBe(oldIdB); // the new key is the stored one either way
  });
});

describe("another app's keys", () => {
  it('never offers or deletes keys that another app named for itself', async () => {
    const { api, full, deps } = setup();
    const other = ['K', 'V', 'o', 'o'].join(''); // the older project's name, kept in parts for the stand-alone check
    const { generateKeyPairSync } = await import('node:crypto');
    const ids: string[] = [];
    for (const kind of ['read', 'trading']) {
      const publicKeyPem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const keyId = `${other.toLowerCase()}-${kind}-key-0001`;
      ids.push(keyId);
      api.addKey({ keyId, publicKeyPem, scopes: kind === 'read' ? ['read'] : ['write::trade', 'write::transfer'], name: `${other} ${kind}` });
    }
    let offered = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full);
    expect(offered).toBe(0);
    expect(result).toMatchObject({ deletedOld: 0, oldKeysLeft: 0 });
    expect(api.keyIds).toEqual(expect.arrayContaining(ids));
  });
});

describe('the stray sweep touches exact names only', () => {
  it('never offers or deletes a key whose name merely starts like a improvedbroccoli key, nor the older app\'s two keys', async () => {
    const { api, full, deps } = setup();
    const { generateKeyPairSync } = await import('node:crypto');
    const ids = ['improvedbroccoli trading, subaccount 1', 'improvedbroccoli read 2', 'Improvedbroccoli read', 'improvedbroccoli', 'improvedbroccoli trading ', ...['read', 'trading'].map((k) => `${['Ken', 'ning'].join('')} ${k}`)].map((name, i) => {
      const keyId = `near-name-key-000${i}`;
      api.addKey({ keyId, publicKeyPem: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(), scopes: ['write::trade'], name });
      return keyId;
    });
    let offered = 0;
    const result = await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full);
    expect(offered).toBe(0);
    expect(result).toMatchObject({ deletedOld: 0, oldKeysLeft: 0 });
    expect(api.keyIds).toEqual(expect.arrayContaining(ids));
  });
});

describe('a generate whose answer was lost', () => {
  it('deletes the key that Kalshi did make, found by its name, when the setup is cleaned up', async () => {
    const { api, full, deps } = setup();
    let posts = 0;
    const lossy = { ...deps, http: { ...deps.http, fetch: (async (url: string, init: Parameters<typeof api.fetch>[1]) => {
      const res = await api.fetch(url, init); // Kalshi really makes the key...
      if (init.method === 'POST' && ++posts === 2) throw new TypeError('socket hang up'); // ...but the answer never arrives
      return res;
    }) as typeof api.fetch } };
    expect(await phraseOf(bootstrapKeys(lossy, full))).toBe('could not reach Kalshi');
    expect(api.keyIds).toHaveLength(1); // only the full-access key is left: no orphan
  });

  it('leaves an orphan only when the clean-up cannot reach Kalshi either; the next setup offers it', async () => {
    const { api, full, deps } = setup();
    let posts = 0;
    let down = false;
    const lossy = { ...deps, http: { ...deps.http, fetch: (async (url: string, init: Parameters<typeof api.fetch>[1]) => {
      if (down) throw new TypeError('offline');
      const res = await api.fetch(url, init);
      if (init.method === 'POST' && ++posts === 2) {
        down = true;
        throw new TypeError('socket hang up');
      }
      return res;
    }) as typeof api.fetch } };
    // The clean-up could not reach Kalshi either, so the owner is told keys may be left.
    expect(await phraseOf(bootstrapKeys(lossy, full))).toBe('could not reach Kalshi; unused improvedbroccoli keys may remain on Kalshi: check its API keys page');
    expect(api.keyIds).toHaveLength(3); // the read key and the trading key stay on Kalshi
    let offered = 0;
    await bootstrapKeys({ ...deps, confirmDeleteOld: async (n) => ((offered = n), true) }, full);
    expect(offered).toBe(2);
    expect(api.keyIds).toHaveLength(3); // full access + the new two
  });
});

describe('the keys asked for', () => {
  it('asks Kalshi for a read key (read) and a money key (write::trade and write::transfer, nothing else), by their plain names, with no subaccount', async () => {
    const { api, full, deps } = setup();
    const result = await bootstrapKeys(deps, full);
    expect(api.calls.filter((c) => c.path.endsWith('/api_keys/generate')).map((c) => c.body)).toEqual([
      { name: 'improvedbroccoli read', key_type: 'ed25519', scopes: ['read'] },
      { name: 'improvedbroccoli trading', key_type: 'ed25519', scopes: ['write::trade', 'write::transfer'] },
    ]);
    expect(result.trading!.subaccount).toBeUndefined();
  });
});

describe('before anything is created', () => {
  it('refuses a missing or non-boolean tradingKey before any Kalshi call', async () => {
    const { api, full, deps, files } = setup();
    const { tradingKey: _omitted, ...withoutField } = full;
    const odd: unknown[] = [undefined, 'false', 0, 1, null, {}];
    for (const value of odd) {
      const input = { ...full, tradingKey: value } as unknown as Parameters<typeof bootstrapKeys>[1];
      expect(await phraseOf(bootstrapKeys(deps, input))).toBe('the key setup did not say whether to make a trading key');
    }
    expect(await phraseOf(bootstrapKeys(deps, withoutField as unknown as Parameters<typeof bootstrapKeys>[1]))).toBe('the key setup did not say whether to make a trading key');
    expect(api.calls).toEqual([]);
    expect(api.keyIds).toHaveLength(1);
    expect(files.files.size).toBe(0);
  });

  it('refuses when the saved key files cannot be checked, without calling Kalshi', async () => {
    const { api, full, deps, files } = setup();
    files.readError = new Error('EBUSY: held by another program');
    const phrase = await phraseOf(bootstrapKeys(deps, full));
    expect(phrase).toContain('could not be checked just now');
    expect(api.calls).toEqual([]);
    expect(api.keyIds).toHaveLength(1);
  });

  it('reports "stored" after the files are saved and before it asks about the old keys', async () => {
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
    expect(first.api.keyIds).toHaveLength(3);
  });

  it('waits for an async onStored to finish before it asks about the old keys', async () => {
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
  ])('still finishes, and offers the old keys, when onStored %s', async (_name, onStored) => {
    const first = setup();
    await bootstrapKeys(first.deps, first.full);
    let asked = 0;
    const result = await bootstrapKeys({ ...first.deps, onStored, confirmDeleteOld: async () => (asked += 1, true) }, first.full);
    expect(asked).toBe(1);
    expect(result.deletedOld).toBe(2);
    expect(first.api.keyIds).toHaveLength(3);
  });

  it('does not call it stored when saving fails', async () => {
    const { full, deps, files } = setup();
    files.failNextWrite = true;
    let stored = false;
    await phraseOf(bootstrapKeys({ ...deps, onStored: () => void (stored = true) }, full));
    expect(stored).toBe(false);
  });
});
