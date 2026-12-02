/**
 * The key store and the setup on the REAL file layer (`createKeyFiles`, a temporary folder), not the in-memory fake: the
 * transaction, the rollback and the recovery are exercised together with the code that depends on them.
 */
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrapKeys, BootstrapError, KeyStore, SyntheticKeysApi } from '@improvedbroccoli/kalshi-keys';
import { FakeBox, newFullAccessKey, NOW, NOW_MS } from '@improvedbroccoli/kalshi-keys/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKeyFiles, type KeyFileOps } from './key-files';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';
let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-real-keys-'));
  dir = path.join(root, 'keys');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(ops: Partial<KeyFileOps> = {}) {
  const api = new SyntheticKeysApi({ now: () => NOW_MS });
  const full = newFullAccessKey(api); // the setup makes the read key alone (decision 53)
  const box = new FakeBox();
  const open = (o: Partial<KeyFileOps> = ops) => new KeyStore({ box, files: createKeyFiles(dir, o), sleep: async () => undefined });
  const deps = (store: KeyStore) => ({ http: { fetch: api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, store, now: () => NOW, sleep: async () => undefined });
  return { api, full, open, deps };
}

/** A rename that works until the nth call, then fails (once, or from then on). */
const failingFrom = (n: number, always: boolean): Partial<KeyFileOps> => {
  let calls = 0;
  return {
    rename: async (from, to) => {
      calls += 1;
      if (calls === n || (always && calls > n)) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      await rename(from, to);
    },
  };
};

const phraseOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BootstrapError);
    return (e as BootstrapError).phrase;
  }
  throw new Error('expected a failure');
};

describe('the key store on real files', () => {
  it('sets up, and a new start of the app (a new store on the same folder) finds the same keys', async () => {
    const { api, full, open, deps } = setup();
    const result = await bootstrapKeys(deps(open()), full);
    expect((await readdir(dir)).sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    const later = open();
    expect((await later.metadata()).read).toEqual(result.read);
    const read = (await later.loadKey())!;
    expect(api.scopesOf(read.keyId)).toEqual(['read']);
    expect(await later.loadKeyIds()).toEqual({ read: read.keyId });
  });

  it('a rename that fails while saving puts the old keys back, and the new keys on Kalshi are deleted', async () => {
    const { api, full, open, deps } = setup();
    await bootstrapKeys(deps(open()), full);
    const before = await open().loadKey();
    const knownBefore = api.keyIds.length;
    // The next save: read.enc is moved and replaced, then ids.enc cannot be replaced (the 4th rename).
    const store = open(failingFrom(4, false));
    expect(await phraseOf(bootstrapKeys(deps(store), full))).toBe('the keys could not be saved here; another program may be holding the key files');
    expect(api.keyIds).toHaveLength(knownBefore); // the keys made by this attempt were deleted again
    expect(await open().loadKey()).toEqual(before); // and the files are the old ones, all of them
    expect((await open().metadata()).read?.fingerprint).toBe(before!.keyId.slice(-4));
    expect((await readdir(dir)).sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it('a failure that cannot be undone leaves Kalshi alone, and the next start restores the old files', async () => {
    const { api, full, open, deps } = setup();
    await bootstrapKeys(deps(open()), full);
    const before = await open().loadKey();
    const store = open(failingFrom(4, true)); // every rename from the 4th on fails, the undoing included
    const phrase = await phraseOf(bootstrapKeys(deps(store), full));
    expect(phrase).toContain('could not be confirmed');
    expect(api.keyIds).toHaveLength(3); // the new key was NOT deleted: the files may refer to it
    expect(api.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    // A new start: the interrupted write is undone before anything is read.
    expect(await open().loadKey()).toEqual(before);
    expect((await readdir(dir)).sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it('while the files are in that state a new setup refuses, before creating anything on Kalshi', async () => {
    const { api, full, open, deps } = setup();
    await bootstrapKeys(deps(open()), full);
    const stuck = open(failingFrom(4, true)); // the undoing fails too: a journal is left behind
    await phraseOf(bootstrapKeys(deps(stuck), full));
    const calls = api.calls.length;
    const phrase = await phraseOf(bootstrapKeys(deps(stuck), full)); // the same locked process: the recovery fails again
    expect(phrase).toContain('could not be checked just now');
    expect(api.calls).toHaveLength(calls); // nothing was asked of Kalshi
    expect(api.keyIds).toHaveLength(3); // the key of the first failed attempt is still there (it is found by name next time)
  });

  it('removing the keys deletes all three files', async () => {
    const { full, open, deps } = setup();
    const store = open();
    await bootstrapKeys(deps(store), full);
    await store.remove();
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('the files of a computer set up before decision 53, on real files', () => {
  const readKey = { keyId: '11111111-2222-3333-4444-555555555551', pem: '-----BEGIN PRIVATE KEY-----\nREADSECRET\n-----END PRIVATE KEY-----\n' };
  const readMeta = { scopes: ['read'], keyType: 'ed25519' as const, createdAt: 1000, fingerprint: '5551' };
  const tradeId = '11111111-2222-3333-4444-555555555552';
  const tradeMeta = { scopes: ['write::trade', 'write::transfer'], keyType: 'ed25519', createdAt: 1000, fingerprint: '5552' };
  const ALL_FIVE = ['ids.enc', 'keys.json', 'perps.json', 'read.enc', 'trading.enc'];

  /**
   * The read key saved through the store, then the older build's leftovers added through the same files and box the store uses (so
   * they decrypt): `trading.enc`, `perps.json`, a `trading` entry in `keys.json` and the trading key's ID in `ids.enc`.
   */
  async function legacy() {
    const box = new FakeBox();
    const files = createKeyFiles(dir);
    const open = (o: Partial<KeyFileOps> = {}) => new KeyStore({ box, files: createKeyFiles(dir, o), sleep: async () => undefined });
    await open().saveKeys({ key: readKey, meta: readMeta });
    const text = (s: string) => new TextEncoder().encode(s);
    await files.writeAll([
      { name: 'trading.enc', data: await box.encrypt(JSON.stringify({ v: 1, keyId: tradeId, pem: 'TRADESECRET' })) },
      { name: 'perps.json', data: text(JSON.stringify({ version: 1, perpsSubaccount: 7 })) },
      { name: 'keys.json', data: text(JSON.stringify({ version: 1, perpsSubaccount: 7, read: readMeta, trading: tradeMeta })) },
      { name: 'ids.enc', data: await box.encrypt(JSON.stringify({ v: 1, read: readKey.keyId, trading: tradeId })) },
    ]);
    expect((await readdir(dir)).sort()).toEqual(ALL_FIVE);
    return { box, open };
  }

  it('cleanLegacy takes the leftovers away, keeps the read key and its ID, and answers "none" after', async () => {
    const { open } = await legacy();
    expect(await open().cleanLegacy()).toBe('removed');
    expect((await readdir(dir)).sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    const later = open();
    expect(await later.loadKey()).toEqual(readKey);
    expect(await later.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(await later.metadata()).toEqual({ version: 1, read: readMeta });
    expect(await later.cleanLegacy()).toBe('none');
    expect((await readdir(dir)).sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it('a rename that fails during the rewrite leaves all five files, and the next call finishes "removed"', async () => {
    const { open } = await legacy();
    // The rewrite of keys.json and ids.enc is the first write: its first rename fails, and the transaction is rolled back.
    expect(await open(failingFrom(1, false)).cleanLegacy()).toBe('failed');
    expect((await readdir(dir)).sort()).toEqual(ALL_FIVE);
    const stillLegacy = open();
    expect(await stillLegacy.loadKeyIds()).toEqual({ read: readKey.keyId }); // readable as before
    expect(await stillLegacy.loadKey()).toEqual(readKey);
    expect(await stillLegacy.cleanLegacy()).toBe('removed');
    expect((await readdir(dir)).sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    expect(await open().loadKey()).toEqual(readKey);
  });
});
