/**
 * Where the keys live: each key in its own `safeStorage`-encrypted file, plus a plain `keys.json` with only
 * non-secret facts. The encryption (`SecretBox`) and the files (`KeyFiles`) are injected, so this is tested without
 * Electron and without a disk.
 *
 * - A missing file means "no such key". A file that can't be read or decrypted is an ERROR (`KeyStoreError`), never "no
 *   key", so a temporary `safeStorage` problem can't look like a deleted key.
 * - Reads are retried with a delay (the keystore may not be ready right after login), and a blob that `safeStorage` says
 *   should be re-encrypted is re-encrypted quietly, and only if the file is still the one that was read
 *   (`KeyFiles.writeIfUnchanged`), so a key saved in the meantime is never overwritten with the old key.
 * - Keys, their IDs and the metadata are written together, as one transaction (`KeyFiles.writeAll`): either every file is
 *   replaced or the old ones are put back. If even the putting-back fails, the error says so (`inconsistent`), so the
 *   caller does not go on to delete keys on Kalshi that the files may now refer to.
 * - The key IDs are kept in their own encrypted file (`ids.enc`), so that learning which keys improvedbroccoli made last time (to
 *   offer their deletion) never needs a private key decrypted.
 * - The number of the app's perps subaccount (decisions 49 and 50, 125a) is kept in a plain file of its own, `perps.json`
 *   (`{ version: 1, perpsSubaccount: n }`): written once (`setPerpsSubaccount`), read on its own (`perpsSubaccount()`), and never
 *   touched by `saveKeys` or `remove`, so neither a key rotation, a damaged `keys.json` nor the removal of both keys loses it. A number
 *   recorded in `keys.json` before that file existed counts as recorded too, and the first save or removal moves it into `perps.json`.
 */
import { isSubaccount, type KeyMeta, type KeysMetadata, type KeyKind, type StoredKey } from './types';

export interface SecretBox {
  /** Whether encryption can be used right now. */
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Uint8Array>;
  decrypt(data: Uint8Array): Promise<{ text: string; shouldReEncrypt: boolean }>;
}

export interface KeyFiles {
  read(name: string): Promise<Uint8Array | null>;
  /**
   * Writes every file as one transaction: either all of them are replaced, or the old ones are restored and the original
   * error is thrown. Throws `FilesInconsistentError` if the old ones could NOT be restored.
   */
  writeAll(entries: { name: string; data: Uint8Array }[]): Promise<void>;
  /**
   * Replaces `name` with `data` only if its bytes are still exactly `expected`, as one step in the files' one-at-a-time order: true if
   * replaced, false if the file changed (or is gone) meanwhile, and nothing was written. Used to re-encrypt a key without overwriting a
   * newer one.
   */
  writeIfUnchanged(name: string, expected: Uint8Array, data: Uint8Array): Promise<boolean>;
  remove(name: string): Promise<void>;
}

/** `KeyFiles.writeAll` failed part-way AND could not put the old files back: what is on disk may be a mixture. */
export class FilesInconsistentError extends Error {
  constructor() {
    super('the key files could not be restored after a failed write');
    this.name = 'FilesInconsistentError';
  }
}

export class KeyStoreError extends Error {
  constructor(
    /**
     * `unavailable`: encryption can't be used (yet). `unreadable`: a file is there but can't be decrypted or parsed.
     * `inconsistent`: a write failed and the old files could not be restored. `not-written`: the key files could not be
     * written (a lock held by another program, a full disk) and the old ones were put back. `already-recorded`: a perps subaccount
     * is recorded already (`setPerpsSubaccount`), and nothing was written.
     */
    readonly kind: 'unavailable' | 'unreadable' | 'inconsistent' | 'not-written' | 'already-recorded',
    message: string,
  ) {
    super(message);
    this.name = 'KeyStoreError';
  }
}

const FILE = { read: 'read.enc', trading: 'trading.enc', metadata: 'keys.json', ids: 'ids.enc', perps: 'perps.json' } as const;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

/** `keys.json` as stored: it may still hold a perps subaccount's number recorded before `perps.json` existed. */
type StoredMetadata = KeysMetadata & { perpsSubaccount?: number };

/** `perps.json`'s one record. */
const perpsFile = (n: number): { name: string; data: Uint8Array } => ({ name: FILE.perps, data: enc(JSON.stringify({ version: 1, perpsSubaccount: n })) });

export interface KeyStoreOptions {
  box: SecretBox;
  files: KeyFiles;
  /** Delays before each retry of a read that failed. Default 1 s, 2 s, 4 s. */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export class KeyStore {
  private readonly box: SecretBox;
  private readonly files: KeyFiles;
  private readonly retryDelaysMs: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: KeyStoreOptions) {
    this.box = opts.box;
    this.files = opts.files;
    this.retryDelaysMs = opts.retryDelaysMs ?? [1000, 2000, 4000];
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * The non-secret facts about the keys. A missing file is "no keys"; a damaged one throws, so it isn't mistaken for "no keys". The perps
   * subaccount's number is not among them: it is read with `perpsSubaccount()`.
   */
  async metadata(): Promise<KeysMetadata> {
    const { perpsSubaccount: _legacy, ...out } = await this.storedMetadata();
    return out;
  }

  /** `keys.json` as stored, with a number recorded there before `perps.json` existed. */
  private async storedMetadata(): Promise<StoredMetadata> {
    const raw = await this.files.read(FILE.metadata);
    if (raw === null) return { version: 1 };
    try {
      const parsed = JSON.parse(dec(raw)) as Partial<StoredMetadata> | null;
      if (!parsed || parsed.version !== 1) throw new Error('version');
      const out: StoredMetadata = { version: 1 };
      // An absent `perpsSubaccount` means none was recorded here; a present one that is not a whole number from 1 to 63 is a damaged file (fail closed).
      const perps: unknown = parsed.perpsSubaccount;
      if (perps !== undefined && !isSubaccount(perps)) throw new Error('perps');
      if (perps !== undefined) out.perpsSubaccount = perps;
      for (const kind of ['read', 'trading'] as const) {
        const m = parsed[kind];
        if (m === undefined) continue;
        if (!m || !Array.isArray(m.scopes) || (m.keyType !== 'ed25519' && m.keyType !== 'rsa') || typeof m.createdAt !== 'number' || typeof m.fingerprint !== 'string') {
          throw new Error('entry');
        }
        // An absent `subaccount` means "not restricted"; a present one that is not a whole number from 1 to 63 is a damaged file (fail closed).
        const sub: unknown = m.subaccount;
        if (sub !== undefined && (typeof sub !== 'number' || !Number.isInteger(sub) || sub < 1 || sub > 63)) throw new Error('entry');
        out[kind] = {
          scopes: m.scopes.filter((s): s is string => typeof s === 'string'),
          keyType: m.keyType,
          createdAt: m.createdAt,
          fingerprint: m.fingerprint,
          ...(typeof sub === 'number' ? { subaccount: sub } : {}),
        };
      }
      return out;
    } catch {
      throw new KeyStoreError('unreadable', 'the key information file is damaged');
    }
  }

  /**
   * Whether keys could be stored right now, checked before anything is created on Kalshi: encryption must work, and the key
   * files must be in a state that can be written (an earlier interrupted write is rolled back by this very read).
   */
  async preflight(): Promise<'ok' | 'no-encryption' | 'files'> {
    if (!(await this.box.available())) return 'no-encryption';
    try {
      await this.files.read(FILE.metadata);
      return 'ok';
    } catch {
      return 'files';
    }
  }

  /**
   * Saves the given keys, their IDs and their metadata together; a key not given keeps whatever it was. `trading: null` drops the
   * stored trading key instead (a setup that made a read key alone replaces what was stored): it leaves the metadata and the IDs
   * at once, with the rest, and its file is deleted after that write succeeded (a file that can't be deleted stays, unreferenced:
   * nothing lists it and the next trading key replaces it).
   */
  async saveKeys(entries: { read?: { key: StoredKey; meta: KeyMeta }; trading?: { key: StoredKey; meta: KeyMeta } | null }): Promise<void> {
    // A subaccount that is not a whole number from 1 to 63 is refused before anything is read or written (the metadata parser would call the file damaged).
    for (const kind of ['read', 'trading'] as const) {
      const meta = entries[kind]?.meta;
      if (meta && meta.subaccount !== undefined && !isSubaccount(meta.subaccount)) throw new KeyStoreError('not-written', 'the key information holds a subaccount that is not valid, so nothing was saved');
    }
    if (!(await this.box.available())) throw new KeyStoreError('unavailable', 'encryption is not available');
    // A key that is not being replaced and is stored (`trading: null` drops the trading key, so it is not kept) must stay as it is: when its metadata or its ID
    // can't be read, nothing is written, so a damaged file is never rewritten without the kept key in it.
    let keepsAKey = false;
    for (const kind of ['read', 'trading'] as const) {
      if (entries[kind] !== undefined) continue;
      try {
        if (await this.has(kind)) keepsAKey = true;
      } catch {
        keepsAKey = true; // not even its file can be looked at: treated as stored
      }
    }
    const unreadable = new KeyStoreError('not-written', 'the stored key information could not be read, so nothing was saved');
    const current: StoredMetadata = await this.storedMetadata().catch(() => {
      if (keepsAKey) throw unreadable;
      return { version: 1 as const };
    });
    const dropTrading = entries.trading === null;
    // A number still in `keys.json` (from before `perps.json`) is moved into `perps.json` in this same write, or kept where it is.
    const legacy = await this.legacyPlan(current.perpsSubaccount);
    const next: StoredMetadata = {
      version: 1,
      ...(legacy.keep ? { perpsSubaccount: current.perpsSubaccount } : {}),
      ...(current.read ? { read: current.read } : {}),
      ...(current.trading && !dropTrading ? { trading: current.trading } : {}),
    };
    // The current IDs are needed only to keep the ID of a key that is not being replaced.
    const ids: KeyIds =
      entries.read && entries.trading
        ? {}
        : {
            ...(await this.loadKeyIds().catch(() => {
              if (keepsAKey) throw unreadable;
              return {};
            })),
          };
    if (dropTrading) delete ids.trading;
    // An encryption that fails is secure storage failing, not the files: said as `unavailable`, never with the box's own text.
    const encrypt = async (text: string): Promise<Uint8Array> => {
      try {
        return await this.box.encrypt(text);
      } catch {
        throw new KeyStoreError('unavailable', 'encryption failed');
      }
    };
    const files: { name: string; data: Uint8Array }[] = [];
    for (const kind of ['read', 'trading'] as const) {
      const entry = entries[kind];
      if (!entry) continue; // not given, or (trading) null: dropped
      files.push({ name: FILE[kind], data: await encrypt(JSON.stringify({ v: 1, keyId: entry.key.keyId, pem: entry.key.pem })) });
      next[kind] = entry.meta;
      ids[kind] = entry.key.keyId;
    }
    files.push({ name: FILE.ids, data: await encrypt(JSON.stringify({ v: 1, ...ids })) });
    files.push({ name: FILE.metadata, data: enc(JSON.stringify(next)) });
    if (legacy.move) files.push(legacy.move);
    try {
      await this.files.writeAll(files);
    } catch (err) {
      // Fixed messages: the file layer's own text (a path, a system error) is never passed on.
      if (err instanceof FilesInconsistentError) throw new KeyStoreError('inconsistent', err.message);
      throw new KeyStoreError('not-written', 'the key files could not be written');
    }
    if (dropTrading) {
      // The save is done and must stay done: a delete that fails (or throws at once) is not an error of the save. The leftover file is
      // unreferenced (nothing lists it), and `removeUnlistedTradingKey` or the next trading key takes it away. A rejection here would
      // make a setup roll back the new keys on Kalshi while the new local files still refer to them.
      try {
        await this.files.remove(FILE.trading);
      } catch {
        /* left for removeUnlistedTradingKey */
      }
    }
  }

  /**
   * The number (1 to 63) of the app's perps subaccount (decisions 49 and 50), or null when none is recorded. It is read from `perps.json`;
   * when that file is absent, from `keys.json`, where a number recorded before `perps.json` existed may still be. Throws `KeyStoreError`
   * `unreadable` when the file that decides is damaged (a present `perps.json` that is not `{ version: 1, perpsSubaccount: 1 to 63 }`, or,
   * with no `perps.json`, a damaged `keys.json`), so a damaged record is never taken for "none". A file layer's own error is passed on.
   */
  async perpsSubaccount(): Promise<number | null> {
    const raw = await this.files.read(FILE.perps);
    if (raw === null) return (await this.storedMetadata()).perpsSubaccount ?? null;
    try {
      const parsed = JSON.parse(dec(raw)) as { version?: unknown; perpsSubaccount?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !isSubaccount(parsed.perpsSubaccount)) throw new Error('shape');
      return parsed.perpsSubaccount;
    } catch {
      throw new KeyStoreError('unreadable', 'the perps subaccount file is damaged');
    }
  }

  /**
   * Records the number of the app's perps subaccount (decision 50), once: one perps subaccount, made once. Refused with `already-recorded`
   * when one is recorded already (in `perps.json`, or in `keys.json` from before it), with `not-written` when the number is not a whole
   * number from 1 to 63, when the record can't be read (`perpsSubaccount()` throws: a damaged file is never rewritten), or when the file
   * can't be written; nothing is written then. Only `perps.json` is written, as one transaction: the keys, their IDs and `keys.json` are
   * left as they are.
   */
  async setPerpsSubaccount(n: number): Promise<void> {
    if (!isSubaccount(n)) throw new KeyStoreError('not-written', 'the perps subaccount number is not valid, so nothing was saved');
    let current: number | null;
    try {
      current = await this.perpsSubaccount();
    } catch {
      throw new KeyStoreError('not-written', 'the perps subaccount record could not be read, so nothing was saved');
    }
    if (current !== null) throw new KeyStoreError('already-recorded', 'a perps subaccount is recorded already, so nothing was saved');
    try {
      await this.files.writeAll([perpsFile(n)]);
    } catch (err) {
      if (err instanceof FilesInconsistentError) throw new KeyStoreError('inconsistent', err.message);
      throw new KeyStoreError('not-written', 'the key files could not be written');
    }
  }

  /**
   * Removes a trading key file that the metadata doesn't list (left behind when its delete failed after a read-key-only save), as a best
   * effort: never throws, does nothing when the metadata can't be read or lists a trading key.
   */
  async removeUnlistedTradingKey(): Promise<void> {
    try {
      if ((await this.metadata()).trading) return;
      await this.files.remove(FILE.trading);
    } catch {
      /* best effort: a damaged metadata file or a file that can't be deleted is left as it is */
    }
  }

  /**
   * Decrypts one key: null if there is none; `KeyStoreError` if there is one that can't be decrypted (after retries). Any
   * other error (the file layer's own: a lock, an I/O error, `FilesInconsistentError`) is passed on as it is.
   */
  loadKey(kind: KeyKind): Promise<StoredKey | null> {
    return this.readBlob(FILE[kind], (text) => {
      const parsed = JSON.parse(text) as { v?: unknown; keyId?: unknown; pem?: unknown };
      if (parsed.v !== 1 || typeof parsed.keyId !== 'string' || typeof parsed.pem !== 'string') throw new Error('shape');
      return { keyId: parsed.keyId, pem: parsed.pem };
    });
  }

  /** The IDs of the stored keys, without decrypting any private key. Empty if there are none. */
  async loadKeyIds(): Promise<KeyIds> {
    const ids = await this.readBlob(FILE.ids, (text) => {
      const parsed = JSON.parse(text) as { v?: unknown; read?: unknown; trading?: unknown };
      if (parsed.v !== 1) throw new Error('shape');
      const out: KeyIds = {};
      if (typeof parsed.read === 'string') out.read = parsed.read;
      if (typeof parsed.trading === 'string') out.trading = parsed.trading;
      return out;
    });
    return ids ?? {};
  }

  /** Reads and decrypts one file, with retries; null if the file is not there. Re-encrypts a blob `safeStorage` says is old. */
  private async readBlob<T>(name: string, parse: (text: string) => T): Promise<T | null> {
    let lastError: KeyStoreError | undefined;
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      if (attempt > 0) await this.sleep(this.retryDelaysMs[attempt - 1]!);
      const raw = await this.files.read(name);
      if (raw === null) return null;
      if (!(await this.box.available())) {
        lastError = new KeyStoreError('unavailable', 'encryption is not available');
        continue;
      }
      try {
        const { text, shouldReEncrypt } = await this.box.decrypt(raw);
        const value = parse(text);
        if (shouldReEncrypt) {
          try {
            // Only if the file is still exactly what was read: a key saved meanwhile must not be overwritten with the old one.
            await this.files.writeIfUnchanged(name, raw, await this.box.encrypt(text));
          } catch {
            /* try again at the next load (a file that changed meanwhile is simply left as it is) */
          }
        }
        return value;
      } catch {
        lastError = new KeyStoreError('unreadable', 'a key file could not be decrypted');
      }
    }
    throw lastError ?? new KeyStoreError('unreadable', 'a key file could not be read');
  }

  /** Whether a key file exists (without decrypting it). */
  async has(kind: KeyKind): Promise<boolean> {
    return (await this.files.read(FILE[kind])) !== null;
  }

  /**
   * What becomes of a number still in `keys.json` (recorded before `perps.json` existed) when `keys.json` is rewritten or deleted: moved
   * into `perps.json` (`move`, written in the same transaction, or first) when that file is absent; otherwise, or when `perps.json` can't
   * even be looked at, kept in `keys.json` as it is (`keep`), so it is never lost.
   */
  private async legacyPlan(n: number | undefined): Promise<{ move?: { name: string; data: Uint8Array }; keep: boolean }> {
    if (n === undefined) return { keep: false };
    try {
      return (await this.files.read(FILE.perps)) === null ? { move: perpsFile(n), keep: false } : { keep: true };
    } catch {
      return { keep: true };
    }
  }

  /**
   * Deletes the local files of one key, or both, and their metadata and IDs. `perps.json` is never touched; a number still in `keys.json`
   * is moved into it first (or, when it can't be, `keys.json` stays, holding the number alone).
   */
  async remove(kinds: readonly KeyKind[] = ['read', 'trading']): Promise<void> {
    const current: StoredMetadata = await this.storedMetadata().catch(() => ({ version: 1 as const }));
    const ids: KeyIds = await this.loadKeyIds().catch(() => ({}));
    const legacy = await this.legacyPlan(current.perpsSubaccount);
    const next: StoredMetadata = { version: 1, ...(legacy.keep ? { perpsSubaccount: current.perpsSubaccount } : {}) };
    const keptIds: KeyIds = {};
    for (const kind of ['read', 'trading'] as const) {
      if (kinds.includes(kind)) await this.files.remove(FILE[kind]);
      else {
        if (current[kind]) next[kind] = current[kind];
        if (ids[kind]) keptIds[kind] = ids[kind];
      }
    }
    if (!next.read && !next.trading) {
      if (legacy.move) await this.files.writeAll([legacy.move]); // the number first: a failure here leaves keys.json, and the number, as they are
      await this.files.remove(FILE.ids);
      if (legacy.keep) await this.files.writeAll([{ name: FILE.metadata, data: enc(JSON.stringify(next)) }]);
      else await this.files.remove(FILE.metadata);
      return;
    }
    const files: { name: string; data: Uint8Array }[] = [{ name: FILE.metadata, data: enc(JSON.stringify(next)) }];
    if (legacy.move) files.push(legacy.move);
    try {
      files.push({ name: FILE.ids, data: await this.box.encrypt(JSON.stringify({ v: 1, ...keptIds })) });
    } catch {
      /* the IDs file keeps an ID that is no longer stored: harmless, it only offers a deletion on Kalshi that finds nothing */
    }
    await this.files.writeAll(files);
  }
}

export type KeyIds = Partial<Record<KeyKind, string>>;
