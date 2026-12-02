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

describe('the perps subaccount\'s number (decision 50, 125a: a file of its own)', () => {
  const text = (files: MemFiles, name: string) => new TextDecoder().decode(files.files.get(name)!);
  const json = (files: MemFiles, name: string) => JSON.parse(text(files, name)) as Record<string, unknown>;
  const put = (files: MemFiles, name: string, value: unknown) => files.files.set(name, new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)));
  const kindOf = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as KeyStoreError).kind;

  it('records the number once, in perps.json only, and reads it back', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    const keysJson = files.files.get('keys.json');
    const ids = files.files.get('ids.enc');
    expect(await store.perpsSubaccount()).toBeNull();
    await store.setPerpsSubaccount(7);
    expect(json(files, 'perps.json')).toEqual({ version: 1, perpsSubaccount: 7 });
    expect(await store.perpsSubaccount()).toBe(7);
    expect(files.files.get('keys.json')).toBe(keysJson); // keys.json, the keys and their IDs are not rewritten
    expect(files.files.get('ids.enc')).toBe(ids);
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta, trading: tradeMeta }); // not among the keys' facts
    expect(await store.loadKey('trading')).toEqual(tradeKey);
  });

  it('records it with no keys stored, and writes no keys.json', async () => {
    const { files, store } = setup();
    await store.setPerpsSubaccount(1);
    expect(await store.perpsSubaccount()).toBe(1);
    expect(files.files.has('keys.json')).toBe(false);
  });

  it('refuses to set it twice, and writes nothing', async () => {
    const { files, store } = setup();
    await store.setPerpsSubaccount(3);
    const writes = files.writes;
    for (const n of [3, 4]) {
      const err = await store.setPerpsSubaccount(n).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KeyStoreError);
      expect((err as KeyStoreError).kind).toBe('already-recorded');
    }
    expect(files.writes).toBe(writes);
    expect(await store.perpsSubaccount()).toBe(3);
  });

  it.each([0, 64, -1, 2.5, Number.NaN])('refuses %s before reading or writing anything', async (bad) => {
    const { files, store } = setup();
    expect(await kindOf(store.setPerpsSubaccount(bad))).toBe('not-written');
    expect(files.writes).toBe(0);
  });

  it('refuses over a damaged perps.json, and leaves it as it is', async () => {
    const { files, store } = setup();
    put(files, 'perps.json', '{damaged');
    expect(await kindOf(store.setPerpsSubaccount(3))).toBe('not-written');
    expect(text(files, 'perps.json')).toBe('{damaged');
    expect(files.writes).toBe(0);
  });

  it('refuses over a damaged keys.json while there is no perps.json (it might hold an older record), and writes nothing', async () => {
    const { files, store } = setup();
    put(files, 'keys.json', '{damaged');
    expect(await kindOf(store.perpsSubaccount())).toBe('unreadable');
    expect(await kindOf(store.setPerpsSubaccount(3))).toBe('not-written');
    expect(files.writes).toBe(0);
    expect(files.files.has('perps.json')).toBe(false);
  });

  it('reads a recorded number past a damaged keys.json', async () => {
    const { files, store } = setup();
    await store.setPerpsSubaccount(4);
    put(files, 'keys.json', '{damaged');
    expect(await store.perpsSubaccount()).toBe(4);
  });

  it('says a write that fails as not-written, or inconsistent', async () => {
    const { files, store } = setup();
    files.failNextWrite = true;
    expect(await kindOf(store.setPerpsSubaccount(3))).toBe('not-written');
    files.failNextWrite = 'inconsistent';
    expect(await kindOf(store.setPerpsSubaccount(3))).toBe('inconsistent');
    expect(await store.perpsSubaccount()).toBeNull();
  });

  it('treats a perps.json that is not { version: 1, perpsSubaccount: 1 to 63 } as damaged', async () => {
    const { files, store } = setup();
    for (const bad of [{ version: 1, perpsSubaccount: 0 }, { version: 1, perpsSubaccount: 64 }, { version: 1, perpsSubaccount: 2.5 }, { version: 1, perpsSubaccount: '3' }, { version: 1, perpsSubaccount: null }, { version: 1 }, { version: 2, perpsSubaccount: 3 }, { perpsSubaccount: 3 }, null, [3], '{not json']) {
      put(files, 'perps.json', bad);
      expect(await kindOf(store.perpsSubaccount()), JSON.stringify(bad)).toBe('unreadable');
    }
    for (const good of [1, 63]) {
      put(files, 'perps.json', { version: 1, perpsSubaccount: good });
      expect(await store.perpsSubaccount()).toBe(good);
    }
  });

  it('passes on a file layer\'s own error', async () => {
    const { files, store } = setup();
    files.readError = new Error('EBUSY');
    await expect(store.perpsSubaccount()).rejects.toThrow('EBUSY');
  });

  it('keeps the number through a rotation of both keys, a read key alone, a dropped trading key, and the removal of both keys', async () => {
    const { files, store } = setup();
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    await store.setPerpsSubaccount(5);
    const perps = files.files.get('perps.json');
    await store.saveKeys({ read: { key: { ...readKey, keyId: '11111111-2222-3333-4444-555555555553' }, meta: { ...readMeta, fingerprint: '5553' } }, trading: { key: tradeKey, meta: { ...tradeMeta, createdAt: 2000 } } });
    await store.saveKeys({ read: { key: readKey, meta: readMeta } });
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: null });
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta });
    await store.remove(['trading']);
    await store.remove();
    expect(files.files.has('keys.json')).toBe(false);
    expect(files.files.get('perps.json')).toBe(perps); // never rewritten
    expect(await store.perpsSubaccount()).toBe(5);
    expect(await kindOf(store.setPerpsSubaccount(6))).toBe('already-recorded');
  });

  it('keeps the number through a rotation while keys.json is damaged', async () => {
    const { files, store } = setup();
    await store.setPerpsSubaccount(8);
    put(files, 'keys.json', '{damaged');
    await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
    expect(await store.metadata()).toEqual({ version: 1, read: readMeta, trading: tradeMeta });
    expect(await store.perpsSubaccount()).toBe(8);
  });

  describe('a number recorded in keys.json before perps.json existed', () => {
    const legacy = (files: MemFiles, n: unknown, keys = true) => put(files, 'keys.json', { version: 1, perpsSubaccount: n, ...(keys ? { read: readMeta, trading: tradeMeta } : {}) });

    it('counts as recorded, and is not among the keys\' facts', async () => {
      const { files, store } = setup();
      legacy(files, 9);
      expect(await store.perpsSubaccount()).toBe(9);
      expect(await store.metadata()).toEqual({ version: 1, read: readMeta, trading: tradeMeta });
      expect(await kindOf(store.setPerpsSubaccount(10))).toBe('already-recorded');
      expect(files.writes).toBe(0);
    });

    it('makes keys.json damaged when it is not a whole number from 1 to 63', async () => {
      const { files, store } = setup();
      for (const bad of [0, 64, 2.5, '3', null, true]) {
        legacy(files, bad);
        expect(await kindOf(store.metadata()), String(bad)).toBe('unreadable');
        expect(await kindOf(store.perpsSubaccount()), String(bad)).toBe('unreadable');
      }
    });

    it('is moved into perps.json by the first save, in the same write', async () => {
      const { files, store } = setup();
      await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
      legacy(files, 9);
      const writes = files.writes;
      await store.saveKeys({ read: { key: readKey, meta: readMeta } });
      expect(files.writes).toBe(writes + 1);
      expect(json(files, 'perps.json')).toEqual({ version: 1, perpsSubaccount: 9 });
      expect('perpsSubaccount' in json(files, 'keys.json')).toBe(false);
      expect(await store.perpsSubaccount()).toBe(9);
    });

    it('is kept in keys.json by a save that fails', async () => {
      const { files, store } = setup();
      legacy(files, 9, false);
      files.failNextWrite = true;
      expect(await kindOf(store.saveKeys({ read: { key: readKey, meta: readMeta } }))).toBe('not-written');
      expect(files.files.has('perps.json')).toBe(false);
      expect(await store.perpsSubaccount()).toBe(9);
    });

    it('is moved into perps.json by a removal of one key, or of both', async () => {
      for (const kinds of [['trading'], ['read', 'trading']] as const) {
        const { files, store } = setup();
        await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
        legacy(files, 9);
        await store.remove(kinds);
        expect(json(files, 'perps.json'), kinds.join()).toEqual({ version: 1, perpsSubaccount: 9 });
        expect(await store.perpsSubaccount()).toBe(9);
      }
    });

    it('is kept by a removal of both keys whose move into perps.json fails', async () => {
      const { files, store } = setup();
      await store.saveKeys({ read: { key: readKey, meta: readMeta }, trading: { key: tradeKey, meta: tradeMeta } });
      legacy(files, 9);
      files.failNextWrite = true;
      await expect(store.remove()).rejects.toThrow();
      expect(await store.perpsSubaccount()).toBe(9);
    });

    it('stays in keys.json, never lost, when perps.json is there already', async () => {
      const { files, store } = setup();
      legacy(files, 9);
      put(files, 'perps.json', { version: 1, perpsSubaccount: 12 });
      await store.saveKeys({ read: { key: readKey, meta: readMeta } });
      expect(json(files, 'keys.json').perpsSubaccount).toBe(9);
      await store.remove();
      expect(json(files, 'keys.json')).toEqual({ version: 1, perpsSubaccount: 9 });
      expect(await store.perpsSubaccount()).toBe(12); // perps.json decides
      expect(await store.metadata()).toEqual({ version: 1 });
    });
  });
});
