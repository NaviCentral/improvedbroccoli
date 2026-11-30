import { describe, expect, it } from 'vitest';
import { KeyStore, KeyStoreError } from './key-store';
import { FakeBox, MemFiles } from './test-helpers';
import type { KeyMeta, StoredKey } from './types';

const readKey: StoredKey = { keyId: '11111111-2222-3333-4444-555555555551', pem: '-----BEGIN PRIVATE KEY-----\nREADSECRET\n-----END PRIVATE KEY-----\n' };
const tradeKey: StoredKey = { keyId: '11111111-2222-3333-4444-555555555552', pem: '-----BEGIN PRIVATE KEY-----\nTRADESECRET\n-----END PRIVATE KEY-----\n' };
const readMeta: KeyMeta = { scopes: ['read'], keyType: 'ed25519', createdAt: 1000, fingerprint: '5551' };
const tradeMeta: KeyMeta = { scopes: ['write::trade'], keyType: 'ed25519', createdAt: 1000, fingerprint: '5552' };

function setup() {
  const box = new FakeBox();
  const files = new MemFiles();
  const sleeps: number[] = [];
  const store = new KeyStore({ box, files, sleep: async (ms) => void sleeps.push(ms) });
  return { box, files, store, sleeps };
}

describe('saving and loading', () => {
  it('round-trips both keys, and stores no secret or key ID in the clear', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    expect(await store.loadKey('read')).toEqual(readKey);
    expect(await store.loadKey('trading')).toEqual(tradeKey);
    const dump = files.dump();
    for (const secret of ['READSECRET', 'TRADESECRET', readKey.keyId, tradeKey.keyId, 'BEGIN PRIVATE KEY']) {
      expect(dump, secret).not.toContain(secret);
    }
  });

  it('keeps only non-secret facts in the plain metadata file: scopes, type, time and a 4-character fingerprint', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    const text = new TextDecoder().decode(files.files.get('keys.json')!);
    expect(JSON.parse(text)).toEqual({ version: 1, read: readMeta, trading: tradeMeta });
    expect(text).not.toContain(readKey.keyId);
    expect(text).not.toContain('SECRET');
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta, trading: tradeMeta });
  });

  it('says there are no keys when there are none', async () => {
    const { store } = setup();
    expect(await store.metadata()).toEqual({ version: 1 });
    expect(await store.loadKey('read')).toBeNull();
    expect(await store.has('read')).toBe(false);
  });

  it('writes the keys and the metadata in one step, so a failed write leaves the old keys in place', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    files.failNextWrite = true;
    await expect(store.saveKeys({ read: { key: { keyId: 'new-id-0000', pem: 'NEWSECRET' }, meta: { ...readMeta, fingerprint: '0000' } } })).rejects.toThrow();
    expect(await store.loadKey('read')).toEqual(readKey);
    expect((await store.metadata()).read?.fingerprint).toBe('5551');
  });

  it('keeps the other key when only one is saved', async () => {
    const { store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    const replaced: StoredKey = { keyId: 'replaced-key-0000', pem: 'PEM2' };
    await store.saveKeys({ read: { key: replaced, meta: { ...readMeta, fingerprint: '0000' } } });
    expect(await store.loadKey('read')).toEqual(replaced);
    expect(await store.loadKey('trading')).toEqual(tradeKey);
    expect((await store.metadata()).trading).toEqual(tradeMeta);
  });

  it('refuses to save while encryption is not available, and writes nothing', async () => {
    const { box, files, store } = setup();
    box.isAvailable = false;
    await expect(store.saveKeys({ read: { key: readKey, meta: readMeta } })).rejects.toMatchObject({ kind: 'unavailable' });
    expect(files.files.size).toBe(0);
  });
});

describe('when encryption is not ready', () => {
  it('retries a failed read with growing delays, and succeeds once the keystore is ready', async () => {
    const { box, store, sleeps } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    box.decryptFailures = 2;
    expect(await store.loadKey('read')).toEqual(readKey);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('gives up after three retries with an error, never with "no key"', async () => {
    const { box, store, sleeps } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    box.decryptFailures = 99;
    await expect(store.loadKey('read')).rejects.toBeInstanceOf(KeyStoreError);
    await expect(store.loadKey('read')).rejects.toMatchObject({ kind: 'unreadable' });
    expect(sleeps.slice(0, 3)).toEqual([1000, 2000, 4000]);
  });

  it('reports "unavailable" while the box is not available, and recovers when it is', async () => {
    const { box, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    box.isAvailable = false;
    await expect(store.loadKey('read')).rejects.toMatchObject({ kind: 'unavailable' });
    box.isAvailable = true;
    expect(await store.loadKey('read')).toEqual(readKey);
  });

  it('does not mistake a file that cannot be read for a missing key', async () => {
    const { files, store } = setup();
    files.files.set('read.enc', new Uint8Array([1, 2, 3]));
    await expect(store.loadKey('read')).rejects.toMatchObject({ kind: 'unreadable' });
    expect(await store.has('read')).toBe(true);
  });

  it('treats a damaged metadata file as an error, not as "no keys"', async () => {
    const { files, store } = setup();
    files.files.set('keys.json', new TextEncoder().encode('{not json'));
    await expect(store.metadata()).rejects.toMatchObject({ kind: 'unreadable' });
    files.files.set('keys.json', new TextEncoder().encode(JSON.stringify({ version: 2 })));
    await expect(store.metadata()).rejects.toMatchObject({ kind: 'unreadable' });
    files.files.set('keys.json', new TextEncoder().encode(JSON.stringify({ version: 1, read: { scopes: 'read' } })));
    await expect(store.metadata()).rejects.toMatchObject({ kind: 'unreadable' });
  });
});

describe('the subaccount in a key\'s metadata (KaDesk\'s decision 56)', () => {
  const restrictedMeta: KeyMeta = { ...tradeMeta, subaccount: 3 };

  it('keeps the subaccount of a restricted trading key through a save and a read, and its absence for the others', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: restrictedMeta } });
    expect(JSON.parse(new TextDecoder().decode(files.files.get('keys.json')!))).toEqual({ version: 1, read: readMeta, trading: restrictedMeta });
    const meta = await store.metadata();
    expect(meta.trading).toEqual(restrictedMeta);
    expect(meta.read).toEqual(readMeta);
    expect('subaccount' in meta.read!).toBe(false);
  });

  it('keeps a restricted trading key\'s subaccount when only the read key is replaced', async () => {
    const { store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: restrictedMeta } });
    await store.saveKeys({ read: { key: readKey, meta: { ...readMeta, fingerprint: '0000' } } });
    expect((await store.metadata()).trading).toEqual(restrictedMeta);
  });

  it('replaces only the trading key when only it is saved (a restricted one), keeping the read key', async () => {
    const { store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    const newKey: StoredKey = { keyId: '11111111-2222-3333-4444-555555555559', pem: 'NEWPEM' };
    await store.saveKeys({ trading: { key: newKey, meta: restrictedMeta } });
    expect(await store.loadKey('read')).toEqual(readKey);
    expect(await store.loadKey('trading')).toEqual(newKey);
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId, trading: newKey.keyId });
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta, trading: restrictedMeta });
  });

  it('treats a subaccount that is not a whole number from 1 to 63 as a damaged file, and an absent one as none', async () => {
    const { files, store } = setup();
    for (const bad of [0, 64, -1, 1.5, '3', null, true]) {
      files.files.set('keys.json', new TextEncoder().encode(JSON.stringify({ version: 1, trading: { ...tradeMeta, subaccount: bad } })));
      await expect(store.metadata(), String(bad)).rejects.toMatchObject({ kind: 'unreadable' });
    }
    for (const good of [1, 63]) {
      files.files.set('keys.json', new TextEncoder().encode(JSON.stringify({ version: 1, trading: { ...tradeMeta, subaccount: good } })));
      expect((await store.metadata()).trading?.subaccount).toBe(good);
    }
    files.files.set('keys.json', new TextEncoder().encode(JSON.stringify({ version: 1, trading: tradeMeta })));
    expect((await store.metadata()).trading).toEqual(tradeMeta);
  });
});

describe('saveKeys refuses a subaccount that is not valid, before it writes anything', () => {
  it('refuses 0, 64, a negative, a fraction, a string, null and NaN, for either key, with a fixed message and no write', async () => {
    for (const kind of ['read', 'trading'] as const) {
      for (const bad of [0, 64, -1, 1.5, '3', null, Number.NaN, Infinity]) {
        const { files, store, box } = setup();
        const key = kind === 'read' ? readKey : tradeKey;
        const meta = { ...(kind === 'read' ? readMeta : tradeMeta), subaccount: bad as unknown as number };
        const err = await store.saveKeys({ [kind]: { key, meta } }).catch((e: unknown) => e);
        expect(err, `${kind} ${String(bad)}`).toBeInstanceOf(KeyStoreError);
        expect(err).toMatchObject({ kind: 'not-written', message: 'the key information holds a subaccount that is not valid, so nothing was saved' });
        expect(files.writes).toBe(0);
        expect(files.files.size).toBe(0);
        expect(box.encryptCalls).toBe(0);
      }
    }
  });

  it('refuses before the encryption check too, and does not touch the stored keys', async () => {
    const { files, store, box } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    const before = new Map(files.files);
    const writes = files.writes;
    await expect(store.saveKeys({ trading: { key: tradeKey, meta: { ...tradeMeta, subaccount: 64 } } })).rejects.toMatchObject({ kind: 'not-written' });
    box.isAvailable = false; // a bad subaccount is said first
    await expect(store.saveKeys({ trading: { key: tradeKey, meta: { ...tradeMeta, subaccount: 0 } } })).rejects.toMatchObject({ kind: 'not-written' });
    expect(files.writes).toBe(writes);
    expect([...files.files]).toEqual([...before]);
  });

  it('saves the first and the last numbered subaccount', async () => {
    for (const good of [1, 63]) {
      const { store } = setup();
      await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: { ...tradeMeta, subaccount: good } } });
      expect((await store.metadata()).trading?.subaccount).toBe(good);
    }
  });
});

describe('saveKeys keeps a stored key it is not replacing, or refuses', () => {
  const garbage = new Uint8Array([9, 9, 9]);
  const damagedMeta = new TextEncoder().encode('{not json');
  const stored = async () => {
    const w = setup();
    await w.store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    return w;
  };
  const snapshot = (files: MemFiles) => JSON.stringify([...files.files].map(([k, v]) => [k, [...v]]));

  it('refuses when the read key is kept and the metadata is damaged: nothing is written', async () => {
    const { files, store } = await stored();
    files.files.set('keys.json', damagedMeta);
    const before = snapshot(files);
    const writes = files.writes;
    const err = await store.saveKeys({ trading: { key: tradeKey, meta: tradeMeta } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyStoreError);
    expect(err).toMatchObject({ kind: 'not-written', message: 'the stored key information could not be read, so nothing was saved' });
    expect(files.writes).toBe(writes);
    expect(snapshot(files)).toBe(before);
  });

  it('refuses when the trading key is kept and the metadata is damaged', async () => {
    const { files, store } = await stored();
    files.files.set('keys.json', damagedMeta);
    const before = snapshot(files);
    await expect(store.saveKeys({ read: { key: readKey, meta: readMeta } })).rejects.toMatchObject({ kind: 'not-written' });
    expect(snapshot(files)).toBe(before);
  });

  it('refuses when a kept key\'s ID file is unreadable (the metadata is fine)', async () => {
    const { files, store } = await stored();
    files.files.set('ids.enc', garbage);
    const before = snapshot(files);
    const writes = files.writes;
    await expect(store.saveKeys({ trading: { key: tradeKey, meta: tradeMeta } })).rejects.toMatchObject({ kind: 'not-written', message: 'the stored key information could not be read, so nothing was saved' });
    await expect(store.saveKeys({ read: { key: readKey, meta: readMeta } })).rejects.toMatchObject({ kind: 'not-written' });
    expect(files.writes).toBe(writes);
    expect(snapshot(files)).toBe(before);
  });

  it('refuses when the files cannot be read at all and a key is kept', async () => {
    const { files, store } = await stored();
    files.readError = new Error('EBUSY: held by another program');
    const writes = files.writes;
    const err = await store.saveKeys({ trading: { key: tradeKey, meta: tradeMeta } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'not-written' });
    expect(String((err as Error).message)).not.toContain('EBUSY');
    expect(files.writes).toBe(writes);
  });

  it('does not take a trading key that is being dropped for a kept key: a read key alone over damaged files is saved', async () => {
    const { files, store } = await stored();
    files.files.set('keys.json', damagedMeta);
    files.files.set('ids.enc', garbage);
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: null });
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
  });

  it('repairs damaged files when both keys are replaced (nothing is kept)', async () => {
    const { files, store } = await stored();
    files.files.set('keys.json', damagedMeta);
    files.files.set('ids.enc', garbage);
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta, trading: tradeMeta });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId, trading: tradeKey.keyId });
  });

  it('saves a key over damaged files when no other key is stored', async () => {
    const { files, store } = setup();
    files.files.set('keys.json', damagedMeta);
    files.files.set('ids.enc', garbage);
    await store.saveKeys({ trading: { key: tradeKey, meta: tradeMeta } }); // no read file: nothing is kept
    expect(await store.metadata()).toEqual({ version: 1, trading: tradeMeta });
    expect(await store.loadKeyIds()).toEqual({ trading: tradeKey.keyId });
    const other = setup();
    other.files.files.set('keys.json', damagedMeta);
    await other.store.saveKeys({ read: { key: readKey, meta: readMeta } }); // no trading file
    expect(await other.store.metadata()).toEqual({ version: 1, read: readMeta });
  });

  it('still keeps the other key and its ID when the files are fine', async () => {
    const { store } = await stored();
    const newTrade: StoredKey = { keyId: '11111111-2222-3333-4444-555555555559', pem: 'NEWPEM' };
    await store.saveKeys({ trading: { key: newTrade, meta: tradeMeta } });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId, trading: newTrade.keyId });
    expect((await store.metadata()).read).toEqual(readMeta);
  });
});

describe('re-encryption', () => {
  it('re-encrypts a blob that safeStorage says is out of date, quietly, and the key still loads', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    const before = files.writes;
    const encryptedBefore = box.encryptCalls;
    box.reEncrypt = true;
    expect(await store.loadKey('read')).toEqual(readKey);
    expect(files.writes).toBe(before + 1);
    expect(box.encryptCalls).toBe(encryptedBefore + 1);
    box.reEncrypt = false;
    expect(await store.loadKey('read')).toEqual(readKey); // and what was rewritten is readable
  });

  it('still returns the key if the re-encryption write fails', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    box.reEncrypt = true;
    files.failNextWrite = true;
    expect(await store.loadKey('read')).toEqual(readKey);
  });

  it('replaces the file when nothing changed it since it was read', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    const old = files.files.get('read.enc')!;
    const encryptedBefore = box.encryptCalls;
    box.reEncrypt = true;
    expect(await store.loadKey('read')).toEqual(readKey);
    expect(files.files.get('read.enc')).not.toBe(old); // a new array: the file was replaced
    expect(files.files.get('read.enc')).toEqual(old); // FakeBox's encryption is deterministic: same text, same bytes
    expect(box.encryptCalls).toBe(encryptedBefore + 1);
  });

  it('writes the freshly encrypted bytes, compared against the bytes it read (a box whose new encryption differs)', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    const old = files.files.get('read.enc')!;
    const realEncrypt = box.encrypt.bind(box);
    // safeStorage's encryption is not deterministic: the re-encrypted bytes differ from the old ones.
    box.encrypt = async (text) => Uint8Array.from([0xee, ...(await realEncrypt(text))]);
    box.reEncrypt = true;
    expect(await store.loadKey('read')).toEqual(readKey);
    const now = files.files.get('read.enc')!;
    expect(now[0]).toBe(0xee);
    expect(Array.from(now.slice(1))).toEqual(Array.from(old));
  });

  it('leaves a newer file alone when another write replaced it between the read and the re-encryption', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    box.reEncrypt = true;
    const newKey: StoredKey = { keyId: '11111111-2222-3333-4444-555555555559', pem: '-----BEGIN PRIVATE KEY-----\nNEWSECRET\n-----END PRIVATE KEY-----\n' };
    const realDecrypt = box.decrypt.bind(box);
    box.decrypt = async (data) => {
      const result = await realDecrypt(data);
      // a key setup commits while this read is between its decryption and its re-encryption
      box.decrypt = realDecrypt;
      box.reEncrypt = false;
      await store.saveKeys({ read: { key: newKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
      box.reEncrypt = true;
      return result;
    };
    const writesBefore = files.writes;
    expect(await store.loadKey('read')).toEqual(readKey); // what was read is still returned
    expect(files.writes).toBe(writesBefore + 2); // the setup's writeAll, and the refused re-encryption: nothing written by it
    expect(await store.loadKey('read')).toEqual(newKey); // the newer key stays
    expect(await store.loadKeyIds()).toEqual({ read: newKey.keyId, trading: tradeKey.keyId });
  });

  it('does not fail the read when the compare-and-swap says the file changed', async () => {
    const { box, files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    box.reEncrypt = true;
    files.writeIfUnchanged = async () => false;
    expect(await store.loadKey('read')).toEqual(readKey);
  });
});

describe('saving a read key and dropping the trading key (trading: null)', () => {
  it('replaces the read key and removes the stored trading key, its metadata and its ID, in the same save', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    const replaced: StoredKey = { keyId: 'replaced-key-0000', pem: 'PEM2' };
    await store.saveKeys({ read: { key: replaced, meta: { ...readMeta, fingerprint: '0000' } }, trading: null });
    expect([...files.files.keys()].sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    expect(await store.loadKey('read')).toEqual(replaced);
    expect(await store.has('trading')).toBe(false);
    expect(await store.metadata()).toEqual({ version: 1, read: { ...readMeta, fingerprint: '0000' } });
    expect(await store.loadKeyIds()).toEqual({ read: 'replaced-key-0000' });
  });

  it('keeps the old trading key when the write fails', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    files.failNextWrite = true;
    await expect(store.saveKeys({ read: { key: { keyId: 'new-id-0000', pem: 'NEW' }, meta: readMeta }, trading: null })).rejects.toMatchObject({ kind: 'not-written' });
    expect(await store.loadKey('trading')).toEqual(tradeKey);
    expect(await store.loadKey('read')).toEqual(readKey);
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta, trading: tradeMeta });
  });

  it('works with no trading key stored before', async () => {
    const { store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: null });
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
  });
});

describe('a trading key file that cannot be deleted after a read-key-only save', () => {
  const withLeftover = async (how: 'reject' | 'throw') => {
    const ctx = setup();
    await ctx.store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    ctx.files.failRemove = how;
    const replaced: StoredKey = { keyId: 'replaced-key-0000', pem: 'PEM2' };
    await ctx.store.saveKeys({ read: { key: replaced, meta: { ...readMeta, fingerprint: '0000' } }, trading: null }); // must resolve
    ctx.files.failRemove = false;
    return { ...ctx, replaced };
  };

  for (const how of ['reject', 'throw'] as const) {
    it(`still resolves when the delete ${how === 'reject' ? 'rejects' : 'throws at once'}, and the metadata and IDs list no trading key`, async () => {
      const { files, store, replaced } = await withLeftover(how);
      expect(files.files.has('trading.enc')).toBe(true); // the leftover
      expect(await store.metadata()).toEqual({ version: 1, read: { ...readMeta, fingerprint: '0000' } });
      expect(await store.loadKeyIds()).toEqual({ read: 'replaced-key-0000' });
      expect(await store.loadKey('read')).toEqual(replaced);
    });
  }

  it('is replaced by a later save with a trading key', async () => {
    const { files, store } = await withLeftover('reject');
    const newer: StoredKey = { keyId: 'newer-trade-0000', pem: 'PEM3' };
    await store.saveKeys({ trading: { key: newer, meta: tradeMeta } });
    expect(await store.loadKey('trading')).toEqual(newer);
    expect((await store.metadata()).trading).toEqual(tradeMeta);
    expect(files.files.has('trading.enc')).toBe(true);
  });

  it('is removed by removeUnlistedTradingKey', async () => {
    const { files, store } = await withLeftover('throw');
    await store.removeUnlistedTradingKey();
    expect(files.files.has('trading.enc')).toBe(false);
    expect([...files.files.keys()].sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });
});

describe('removeUnlistedTradingKey', () => {
  it('leaves a listed trading key alone', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    await store.removeUnlistedTradingKey();
    expect(files.files.has('trading.enc')).toBe(true);
    expect(await store.loadKey('trading')).toEqual(tradeKey);
  });

  it('does nothing, and does not throw, when there is no trading file', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    await expect(store.removeUnlistedTradingKey()).resolves.toBeUndefined();
    expect([...files.files.keys()].sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
  });

  for (const how of ['reject', 'throw'] as const) {
    it(`never throws when the delete ${how === 'reject' ? 'rejects' : 'throws at once'}`, async () => {
      const { files, store } = setup();
      await store.saveKeys({ read: { key: readKey, meta: readMeta } });
      files.files.set('trading.enc', new Uint8Array([1, 2, 3]));
      files.failRemove = how;
      await expect(store.removeUnlistedTradingKey()).resolves.toBeUndefined();
      expect(files.files.has('trading.enc')).toBe(true);
    });
  }

  it('does nothing, and does not throw, when the metadata cannot be read', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    files.files.set('trading.enc', new Uint8Array([1, 2, 3]));
    files.files.set('keys.json', new TextEncoder().encode('not json'));
    await expect(store.removeUnlistedTradingKey()).resolves.toBeUndefined(); // damaged
    expect(files.files.has('trading.enc')).toBe(true);
    files.files.set('keys.json', new TextEncoder().encode(JSON.stringify({ version: 1 })));
    files.readError = new Error('EBUSY');
    await expect(store.removeUnlistedTradingKey()).resolves.toBeUndefined(); // unreadable
    expect(files.files.has('trading.enc')).toBe(true);
  });
});

describe('removing', () => {
  it('deletes both keys and the metadata', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    await store.remove();
    expect(files.files.size).toBe(0);
    expect(await store.metadata()).toEqual({ version: 1 });
  });

  it('deletes one key and keeps the other, with its metadata', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    await store.remove(['trading']);
    expect([...files.files.keys()].sort()).toEqual(['ids.enc', 'keys.json', 'read.enc']);
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta });
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId });
  });
});

describe('key IDs, kept apart from the private keys', () => {
  it('reads the IDs by decrypting one small file, never a private key', async () => {
    const { box, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    box.decryptCalls = 0;
    expect(await store.loadKeyIds()).toEqual({ read: readKey.keyId, trading: tradeKey.keyId });
    expect(box.decryptCalls).toBe(1); // ids.enc only
  });

  it('has no IDs when there are no keys, and keeps the other ID when only one key is saved', async () => {
    const { store } = setup();
    expect(await store.loadKeyIds()).toEqual({});
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    await store.saveKeys({ read: { key: { keyId: 'replaced-key-0000', pem: 'PEM2' }, meta: { ...readMeta, fingerprint: '0000' } } });
    expect(await store.loadKeyIds()).toEqual({ read: 'replaced-key-0000', trading: tradeKey.keyId });
  });

  it('is removed with the keys', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    await store.remove();
    expect(files.files.has('ids.enc')).toBe(false);
    expect(await store.loadKeyIds()).toEqual({});
  });

  it('treats an IDs file that cannot be read as an error, not as "no IDs"', async () => {
    const { files, store } = setup();
    files.files.set('ids.enc', new Uint8Array([9, 9, 9]));
    await expect(store.loadKeyIds()).rejects.toMatchObject({ kind: 'unreadable' });
  });
});

describe('a write that fails and cannot be undone', () => {
  it('is reported as "inconsistent", so the caller knows not to clean up on Kalshi', async () => {
    const { files, store } = setup();
    files.failNextWrite = 'inconsistent';
    await expect(store.saveKeys({ read: { key: readKey, meta: readMeta } })).rejects.toMatchObject({ name: 'KeyStoreError', kind: 'inconsistent' });
  });

  it('is reported as "not-written", with a fixed message and never the file layer\'s text, when the old files were put back', async () => {
    const { files, store } = setup();
    files.failNextWrite = true;
    const err = await store.saveKeys({ read: { key: readKey, meta: readMeta } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyStoreError);
    expect(err).toMatchObject({ kind: 'not-written', message: 'the key files could not be written' });
    expect((err as Error).message).not.toContain('disk full');
  });

  it('is reported as "unavailable", with a fixed message, when the encryption itself fails, and nothing is written', async () => {
    const { box, files, store } = setup();
    box.encrypt = async () => {
      throw new Error('keystore says SECRET-DETAIL');
    };
    const err = await store.saveKeys({ read: { key: readKey, meta: readMeta } }).catch((e: unknown) => e);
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
    await expect(store.saveKeys({ read: { key: readKey, meta: readMeta } })).rejects.toMatchObject({ kind: 'unavailable' });
    expect(files.writes).toBe(0);
  });
});
