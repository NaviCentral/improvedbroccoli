import { describe, expect, it } from 'vitest';
import { KeyStore, KeyStoreError } from './key-store';
import { FakeBox, MemFiles } from './test-helpers';
import type { KeyMeta, StoredKey } from './types';

const readKey: StoredKey = { keyId: '11111111-2222-3333-4444-555555555551', pem: '-----BEGIN PRIVATE KEY-----\nREADSECRET\n-----END PRIVATE KEY-----\n' };
const readMeta: KeyMeta = { scopes: ['read'], keyType: 'ed25519', createdAt: 1000, fingerprint: '5551' };
const newKey: StoredKey = { keyId: '11111111-2222-3333-4444-555555555559', pem: '-----BEGIN PRIVATE KEY-----\nNEWSECRET\n-----END PRIVATE KEY-----\n' };
const newMeta: KeyMeta = { ...readMeta, fingerprint: '5559' };
/** The trading key of a setup made before decision 53, as its files held it. */
const tradeId = '11111111-2222-3333-4444-555555555552';
const tradeMeta = { scopes: ['write::trade', 'write::transfer'], keyType: 'ed25519', createdAt: 1000, fingerprint: '5552' };

function setup() {
  const box = new FakeBox();
  const files = new MemFiles();
  const sleeps: number[] = [];
  const store = new KeyStore({ box, files, sleep: async (ms) => void sleeps.push(ms) });
  return { box, files, store, sleeps };
}
const text = (files: MemFiles, name: string) => new TextDecoder().decode(files.files.get(name)!);
const json = (files: MemFiles, name: string) => JSON.parse(text(files, name)) as Record<string, unknown>;
const put = (files: MemFiles, name: string, value: unknown) => files.files.set(name, new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)));
const names = (files: MemFiles) => [...files.files.keys()].sort();

describe('saving and loading', () => {
  it('round-trips the key, and stores no secret or key ID in the clear', async () => {
    const { files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    expect(await store.loadKey()).toEqual(readKey);
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    const dump = files.dump();
    for (const secret of ['READSECRET', readKey.keyId, 'BEGIN PRIVATE KEY']) expect(dump, secret).not.toContain(secret);
  });

  it('keeps only non-secret facts in the plain metadata file: scopes, type, time and a 4-character fingerprint', async () => {
    const { files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    expect(json(files, 'keys.json')).toEqual({ version: 1, read: readMeta });
    expect(text(files, 'keys.json')).not.toContain(readKey.keyId);
    expect(text(files, 'keys.json')).not.toContain('SECRET');
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta });
  });

  it('says there is no key when there is none', async () => {
    const { store } = setup();
    expect(await store.metadata()).toEqual({ version: 1, read: null });
    expect(await store.loadKey()).toBeNull();
    expect(await store.has()).toBe(false);
    expect(await store.loadKeyIds()).toEqual({ read: null });
  });

  it('writes the key, its ID and the metadata in one step, so a failed write leaves the old key in place', async () => {
    const { files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    files.failNextWrite = true;
    await expect(store.saveKeys({ key: newKey, meta: newMeta })).rejects.toThrow();
    expect(await store.loadKey()).toEqual(readKey);
    expect((await store.metadata()).read?.fingerprint).toBe('5551');
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
  });

  it('replaces the stored key, its ID and its metadata', async () => {
    const { store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    await store.saveKeys({ key: newKey, meta: newMeta });
    expect(await store.loadKey()).toEqual(newKey);
    expect(await store.loadKeyIds()).toEqual({ read: newKey.keyId });
    expect(await store.metadata()).toEqual({ version: 1, read: newMeta });
  });

  it('saves over damaged files', async () => {
    const { files, store } = setup();
    put(files, 'keys.json', '{not json');
    files.files.set('ids.enc', new Uint8Array([9, 9, 9]));
    await store.saveKeys({ key: readKey, meta: readMeta });
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
  });

  it('refuses to save while encryption is not available, and writes nothing', async () => {
    const { box, files, store } = setup();
    box.isAvailable = false;
    await expect(store.saveKeys({ key: readKey, meta: readMeta })).rejects.toMatchObject({ kind: 'unavailable' });
    expect(files.files.size).toBe(0);
  });
});

describe('when encryption is not ready', () => {
  it('retries a failed read with growing delays, and succeeds once the keystore is ready', async () => {
    const { box, store, sleeps } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    box.decryptFailures = 2;
    expect(await store.loadKey()).toEqual(readKey);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('gives up after three retries with an error, never with "no key"', async () => {
    const { box, store, sleeps } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    box.decryptFailures = 99;
    await expect(store.loadKey()).rejects.toBeInstanceOf(KeyStoreError);
    await expect(store.loadKey()).rejects.toMatchObject({ kind: 'unreadable' });
    expect(sleeps.slice(0, 3)).toEqual([1000, 2000, 4000]);
  });

  it('reports "unavailable" while the box is not available, and recovers when it is', async () => {
    const { box, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    box.isAvailable = false;
    await expect(store.loadKey()).rejects.toMatchObject({ kind: 'unavailable' });
    box.isAvailable = true;
    expect(await store.loadKey()).toEqual(readKey);
  });

  it('does not mistake a file that cannot be read for a missing key', async () => {
    const { files, store } = setup();
    files.files.set('read.enc', new Uint8Array([1, 2, 3]));
    await expect(store.loadKey()).rejects.toMatchObject({ kind: 'unreadable' });
    expect(await store.has()).toBe(true);
  });

  it('treats a damaged metadata file as an error, not as "no key"', async () => {
    const { files, store } = setup();
    for (const bad of ['{not json', { version: 2 }, { version: 1, read: { scopes: 'read' } }, { version: 1, read: 5 }, [1], null]) {
      put(files, 'keys.json', bad);
      await expect(store.metadata(), JSON.stringify(bad)).rejects.toMatchObject({ kind: 'unreadable' });
    }
  });
});

describe('re-encryption', () => {
  it('re-encrypts a blob that safeStorage says is out of date, quietly, and the key still loads', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    const before = files.writes;
    const encryptedBefore = box.encryptCalls;
    box.reEncrypt = true;
    expect(await store.loadKey()).toEqual(readKey);
    expect(files.writes).toBe(before + 1);
    expect(box.encryptCalls).toBe(encryptedBefore + 1);
    box.reEncrypt = false;
    expect(await store.loadKey()).toEqual(readKey); // and what was rewritten is readable
  });

  it('still returns the key if the re-encryption write fails', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    box.reEncrypt = true;
    files.failNextWrite = true;
    expect(await store.loadKey()).toEqual(readKey);
  });

  it('replaces the file when nothing changed it since it was read', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    const old = files.files.get('read.enc')!;
    const encryptedBefore = box.encryptCalls;
    box.reEncrypt = true;
    expect(await store.loadKey()).toEqual(readKey);
    expect(files.files.get('read.enc')).not.toBe(old); // a new array: the file was replaced
    expect(files.files.get('read.enc')).toEqual(old); // FakeBox's encryption is deterministic: same text, same bytes
    expect(box.encryptCalls).toBe(encryptedBefore + 1);
  });

  it('writes the freshly encrypted bytes, compared against the bytes it read (a box whose new encryption differs)', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    const old = files.files.get('read.enc')!;
    const realEncrypt = box.encrypt.bind(box);
    // safeStorage's encryption is not deterministic: the re-encrypted bytes differ from the old ones.
    box.encrypt = async (text) => Uint8Array.from([0xee, ...(await realEncrypt(text))]);
    box.reEncrypt = true;
    expect(await store.loadKey()).toEqual(readKey);
    const now = files.files.get('read.enc')!;
    expect(now[0]).toBe(0xee);
    expect(Array.from(now.slice(1))).toEqual(Array.from(old));
  });

  it('leaves a newer file alone when another write replaced it between the read and the re-encryption', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    box.reEncrypt = true;
    const realDecrypt = box.decrypt.bind(box);
    box.decrypt = async (data) => {
      const result = await realDecrypt(data);
      // a key setup commits while this read is between its decryption and its re-encryption
      box.decrypt = realDecrypt;
      box.reEncrypt = false;
      await store.saveKeys({ key: newKey, meta: newMeta });
      box.reEncrypt = true;
      return result;
    };
    const writesBefore = files.writes;
    expect(await store.loadKey()).toEqual(readKey); // what was read is still returned
    expect(files.writes).toBe(writesBefore + 2); // the setup's writeAll, and the refused re-encryption: nothing written by it
    expect(await store.loadKey()).toEqual(newKey); // the newer key stays
    expect(await store.loadKeyIds()).toEqual({ read: newKey.keyId });
  });

  it('does not fail the read when the compare-and-swap says the file changed', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    box.reEncrypt = true;
    files.writeIfUnchanged = async () => false;
    expect(await store.loadKey()).toEqual(readKey);
  });
});

describe('removing', () => {
  it('deletes the key, its ID and the metadata', async () => {
    const { files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    await store.remove();
    expect(files.files.size).toBe(0);
    expect(await store.metadata()).toEqual({ version: 1, read: null });
    expect(await store.loadKeyIds()).toEqual({ read: null });
  });

  it('deletes the files of a setup made before decision 53 too, and still succeeds when one of them cannot be deleted', async () => {
    const { files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    files.files.set('trading.enc', new Uint8Array([1, 2, 3]));
    put(files, 'perps.json', { version: 1, perpsSubaccount: 3 });
    const realRemove = files.remove.bind(files);
    files.remove = (name) => (name === 'trading.enc' ? Promise.reject(new Error('EBUSY')) : realRemove(name));
    await store.remove();
    expect(names(files)).toEqual(['trading.enc']);
    files.remove = realRemove;
    await store.remove();
    expect(files.files.size).toBe(0);
  });

  it("passes on a failure to delete the key's own files", async () => {
    const { files, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    files.failRemove = 'reject';
    await expect(store.remove()).rejects.toThrow();
    expect(await store.loadKey()).toEqual(readKey);
  });
});

describe('the key ID, kept apart from the private key', () => {
  it('reads the ID by decrypting one small file, never the private key', async () => {
    const { box, store } = setup();
    await store.saveKeys({ key: readKey, meta: readMeta });
    box.decryptCalls = 0;
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(box.decryptCalls).toBe(1); // ids.enc only
  });

  it('treats an IDs file that cannot be read as an error, not as "no ID"', async () => {
    const { files, store } = setup();
    files.files.set('ids.enc', new Uint8Array([9, 9, 9]));
    await expect(store.loadKeyIds()).rejects.toMatchObject({ kind: 'unreadable' });
  });

  it("drops a trading key's ID left in the file by a setup made before decision 53", async () => {
    const { box, files, store } = setup();
    files.files.set('ids.enc', await box.encrypt(JSON.stringify({ v: 1, read: readKey.keyId, trading: tradeId })));
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    files.files.set('ids.enc', await box.encrypt(JSON.stringify({ v: 1, trading: tradeId })));
    expect(await store.loadKeyIds()).toEqual({ read: null });
  });
});

describe('a write that fails and cannot be undone', () => {
  it('is reported as "inconsistent", so the caller knows not to clean up on Kalshi', async () => {
    const { files, store } = setup();
    files.failNextWrite = 'inconsistent';
    await expect(store.saveKeys({ key: readKey, meta: readMeta })).rejects.toMatchObject({ name: 'KeyStoreError', kind: 'inconsistent' });
  });

  it('is reported as "not-written", with a fixed message and never the file layer\'s text, when the old files were put back', async () => {
    const { files, store } = setup();
    files.failNextWrite = true;
    const err = await store.saveKeys({ key: readKey, meta: readMeta }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyStoreError);
    expect(err).toMatchObject({ kind: 'not-written', message: 'the key files could not be written' });
    expect((err as Error).message).not.toContain('disk full');
  });

  it('is reported as "unavailable", with a fixed message, when the encryption itself fails, and nothing is written', async () => {
    const { box, files, store } = setup();
    box.encrypt = async () => {
      throw new Error('keystore says SECRET-DETAIL');
    };
    const err = await store.saveKeys({ key: readKey, meta: readMeta }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyStoreError);
    expect(err).toMatchObject({ kind: 'unavailable', message: 'encryption failed' });
    expect(files.writes).toBe(0);
    expect(files.files.size).toBe(0);
  });

  it('is reported as "unavailable" too when only the second encryption (the IDs file) fails', async () => {
    const { box, files, store } = setup();
    const realEncrypt = box.encrypt.bind(box);
    let calls = 0;
    box.encrypt = async (text) => {
      if (++calls === 2) throw new Error('boom');
      return realEncrypt(text);
    };
    await expect(store.saveKeys({ key: readKey, meta: readMeta })).rejects.toMatchObject({ kind: 'unavailable' });
    expect(files.writes).toBe(0);
  });
});

describe('what a setup made before decision 53 left behind', () => {
  /** The files as the older build wrote them: both keys, their IDs, and the perps subaccount recorded twice over. */
  async function legacy(opts: { read?: boolean; perpsFile?: boolean } = {}) {
    const ctx = setup();
    const { box, files } = ctx;
    const withRead = opts.read ?? true;
    if (withRead) files.files.set('read.enc', await box.encrypt(JSON.stringify({ v: 1, keyId: readKey.keyId, pem: readKey.pem })));
    files.files.set('trading.enc', await box.encrypt(JSON.stringify({ v: 1, keyId: tradeId, pem: 'TRADESECRET' })));
    files.files.set('ids.enc', await box.encrypt(JSON.stringify({ v: 1, ...(withRead ? { read: readKey.keyId } : {}), trading: tradeId })));
    put(files, 'keys.json', { version: 1, perpsSubaccount: 7, ...(withRead ? { read: { ...readMeta, subaccount: 3 } } : {}), trading: tradeMeta });
    if (opts.perpsFile ?? true) put(files, 'perps.json', { version: 1, perpsSubaccount: 7 });
    files.writes = 0;
    return ctx;
  }

  it('is read past by metadata() and loadKeyIds(), which give the read key alone', async () => {
    const { store } = await legacy();
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta }); // no `subaccount`, no `trading`, no `perpsSubaccount`
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(await store.loadKey()).toEqual(readKey);
  });

  it('is taken away by cleanLegacy, which answers "removed" once and "none" after', async () => {
    const { files, store } = await legacy();
    expect(await store.cleanLegacy()).toBe('removed');
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    expect(json(files, 'keys.json')).toEqual({ version: 1, read: readMeta }); // the read entry with its known fields alone: the `subaccount` is gone
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(await store.loadKey()).toEqual(readKey);
    expect(files.dump()).not.toContain(tradeId);
    const writes = files.writes;
    expect(await store.cleanLegacy()).toBe('none');
    expect(files.writes).toBe(writes);
  });

  it('removes the metadata and the IDs files too when only the trading key was stored', async () => {
    const { files, store } = await legacy({ read: false });
    expect(await store.cleanLegacy()).toBe('removed');
    expect(files.files.size).toBe(0);
    expect(await store.metadata()).toEqual({ version: 1, read: null });
  });

  it('removes each leftover on its own: a perps.json alone, a trading entry alone, a trading ID alone', async () => {
    const a = setup();
    await a.store.saveKeys({ key: readKey, meta: readMeta });
    put(a.files, 'perps.json', { version: 1, perpsSubaccount: 7 });
    expect(await a.store.cleanLegacy()).toBe('removed');
    expect(names(a.files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);

    const b = setup();
    await b.store.saveKeys({ key: readKey, meta: readMeta });
    put(b.files, 'keys.json', { version: 1, read: readMeta, trading: tradeMeta });
    expect(await b.store.cleanLegacy()).toBe('removed');
    expect(json(b.files, 'keys.json')).toEqual({ version: 1, read: readMeta });

    const c = setup();
    await c.store.saveKeys({ key: readKey, meta: readMeta });
    c.files.files.set('ids.enc', await c.box.encrypt(JSON.stringify({ v: 1, read: readKey.keyId, trading: tradeId })));
    expect(await c.store.cleanLegacy()).toBe('removed');
    expect(await c.store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(c.files.dump()).not.toContain(tradeId);
  });

  it('answers "none", and writes nothing, for an empty store and for a store with the read key alone', async () => {
    const empty = setup();
    expect(await empty.store.cleanLegacy()).toBe('none');
    expect(empty.files.writes).toBe(0);
    const clean = setup();
    await clean.store.saveKeys({ key: readKey, meta: readMeta });
    const writes = clean.files.writes;
    expect(await clean.store.cleanLegacy()).toBe('none');
    expect(clean.files.writes).toBe(writes);
    expect(names(clean.files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it('answers "failed", and never throws, when a file cannot be deleted; the next run finishes the job', async () => {
    const { files, store } = await legacy();
    files.failRemove = 'reject';
    expect(await store.cleanLegacy()).toBe('failed');
    expect(json(files, 'keys.json')).toEqual({ version: 1, read: readMeta }); // the rewrite came first
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(files.files.has('trading.enc')).toBe(true);
    files.failRemove = 'throw';
    expect(await store.cleanLegacy()).toBe('failed');
    files.failRemove = false;
    expect(await store.cleanLegacy()).toBe('removed');
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it('answers "failed", and deletes nothing, when the rewrite of keys.json and ids.enc fails', async () => {
    const { files, store } = await legacy();
    files.failNextWrite = true;
    expect(await store.cleanLegacy()).toBe('failed');
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'perps.json', 'read.enc', 'trading.enc']);
    expect(json(files, 'keys.json').trading).toEqual(tradeMeta);
    expect(await store.cleanLegacy()).toBe('removed');
  });

  const ALL_FIVE = ['ids.enc', 'keys.json', 'perps.json', 'read.enc', 'trading.enc'];

  it('answers "failed", touching nothing, when the files cannot be looked at or the IDs file cannot be decrypted', async () => {
    const a = await legacy();
    a.files.readError = new Error('EBUSY');
    expect(await a.store.cleanLegacy()).toBe('failed');
    expect(a.files.writes).toBe(0);
    expect(names(a.files)).toEqual(ALL_FIVE);
    const b = await legacy();
    b.files.files.set('ids.enc', new Uint8Array([9, 9, 9]));
    const damaged = b.files.dump();
    expect(await b.store.cleanLegacy()).toBe('failed');
    expect(b.files.writes).toBe(0);
    expect(b.files.dump()).toBe(damaged); // a damaged file is left as it is, and so is everything else
  });

  it('answers "failed" while encryption is not available, with all five files still there, and without the read retries', async () => {
    const { box, files, sleeps, store } = await legacy();
    box.isAvailable = false;
    expect(await store.cleanLegacy()).toBe('failed');
    expect(names(files)).toEqual(ALL_FIVE);
    expect(files.writes).toBe(0);
    expect(json(files, 'keys.json').trading).toEqual(tradeMeta);
    expect(sleeps).toEqual([]); // ids.enc is read once: the next start tries again
    box.isAvailable = true;
    expect(await store.cleanLegacy()).toBe('removed');
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  it('answers "failed", touching nothing, when the IDs file cannot be decrypted just now; a healthy next run answers "removed"', async () => {
    const { box, files, sleeps, store } = await legacy();
    box.decryptFailures = 1; // the keystore is not ready for this one read
    const before = files.dump();
    expect(await store.cleanLegacy()).toBe('failed');
    expect(names(files)).toEqual(ALL_FIVE);
    expect(files.writes).toBe(0);
    expect(files.dump()).toBe(before);
    expect(sleeps).toEqual([]);
    expect(await store.cleanLegacy()).toBe('removed');
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
    expect(await store.loadKey()).toEqual(readKey);
  });

  it('leaves a damaged keys.json alone (metadata() reports it) and still takes the rest away', async () => {
    const { files, store } = await legacy();
    put(files, 'keys.json', '{not json');
    expect(await store.cleanLegacy()).toBe('removed');
    expect(text(files, 'keys.json')).toBe('{not json');
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    await expect(store.metadata()).rejects.toMatchObject({ kind: 'unreadable' });
  });

  it('is replaced by a save of the read key, which lists the read key alone; the leftover files stay for cleanLegacy', async () => {
    const { files, store } = await legacy();
    await store.saveKeys({ key: newKey, meta: newMeta });
    expect(json(files, 'keys.json')).toEqual({ version: 1, read: newMeta });
    expect(await store.loadKeyIds()).toEqual({ read: newKey.keyId });
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'perps.json', 'read.enc', 'trading.enc']);
    expect(await store.cleanLegacy()).toBe('removed');
    expect(names(files)).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });
});
