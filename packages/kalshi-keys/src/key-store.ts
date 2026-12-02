/**
 * Where the read key lives: `read.enc`, encrypted by `safeStorage`; `ids.enc`, its ID, encrypted on its own; and a plain `keys.json`
 * with only non-secret facts. The encryption (`SecretBox`) and the files (`KeyFiles`) are injected, so this is tested without Electron
 * and without a disk.
 *
 * - A missing file means "no key". A file that can't be read or decrypted is an ERROR (`KeyStoreError`), never "no key", so a
 *   temporary `safeStorage` problem can't look like a deleted key.
 * - Reads are retried with a delay (the keystore may not be ready right after login), and a blob that `safeStorage` says should be
 *   re-encrypted is re-encrypted quietly, and only if the file is still the one that was read (`KeyFiles.writeIfUnchanged`), so a key
 *   saved in the meantime is never overwritten with the old key.
 * - The key, its ID and the metadata are written together, as one transaction (`KeyFiles.writeAll`): either every file is replaced
 *   or the old ones are put back. If even the putting-back fails, the error says so (`inconsistent`), so the caller does not go on
 *   to delete a key on Kalshi that the files may now refer to.
 * - The key's ID is kept in its own encrypted file (`ids.enc`), so that learning which key improvedbroccoli made last time (to offer
 *   its deletion) never needs the private key decrypted.
 * - A computer set up before decision 53 also holds a trading key (`trading.enc`, a `trading` entry in `keys.json`, its ID in
 *   `ids.enc`) and maybe the perps subaccount's record (`perps.json`, or a `perpsSubaccount` in `keys.json`). `cleanLegacy` takes all
 *   of that away; until it has run, the reads ignore it.
 */
import type { KeyMeta, KeysMetadata, StoredKey } from './types';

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
   * replaced, false if the file changed (or is gone) meanwhile, and nothing was written. Used to re-encrypt the key without overwriting a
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
     * written (a lock held by another program, a full disk) and the old ones were put back.
     */
    readonly kind: 'unavailable' | 'unreadable' | 'inconsistent' | 'not-written',
    message: string,
  ) {
    super(message);
    this.name = 'KeyStoreError';
  }
}

const FILE = { read: 'read.enc', metadata: 'keys.json', ids: 'ids.enc' } as const;
/** The files of a setup made before decision 53. Nothing writes them; `cleanLegacy` and `remove` delete them. */
const LEGACY_FILES = ['trading.enc', 'perps.json'] as const;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

/** The ID of the stored key, read without decrypting the key itself. */
export interface KeyIds {
  read: string | null;
}

export interface KeyStoreOptions {
  box: SecretBox;
  files: KeyFiles;
  /** Delays before each retry of a read that failed. Default 1 s, 2 s, 4 s. */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

/** A read key's entry of `keys.json`, or null when there is none; throws when the entry is not one. Fields it doesn't know are dropped. */
function readMetaOf(parsed: Record<string, unknown>): KeyMeta | null {
  const m = parsed.read;
  if (m === undefined || m === null) return null;
  if (typeof m !== 'object') throw new Error('entry');
  const e = m as Record<string, unknown>;
  if (!Array.isArray(e.scopes) || (e.keyType !== 'ed25519' && e.keyType !== 'rsa') || typeof e.createdAt !== 'number' || typeof e.fingerprint !== 'string') {
    throw new Error('entry');
  }
  return { scopes: e.scopes.filter((s): s is string => typeof s === 'string'), keyType: e.keyType, createdAt: e.createdAt, fingerprint: e.fingerprint };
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
   * The non-secret facts about the key. A missing file is "no key"; a damaged one throws, so it isn't mistaken for "no key". Entries
   * other than `read` (a `trading` entry or a `perpsSubaccount` left by a setup made before decision 53) are ignored.
   */
  async metadata(): Promise<KeysMetadata> {
    const raw = await this.files.read(FILE.metadata);
    if (raw === null) return { version: 1, read: null };
    try {
      const parsed = JSON.parse(dec(raw)) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || (parsed as { version?: unknown }).version !== 1) throw new Error('version');
      return { version: 1, read: readMetaOf(parsed as Record<string, unknown>) };
    } catch {
      throw new KeyStoreError('unreadable', 'the key information file is damaged');
    }
  }

  /**
   * Whether a key could be stored right now, checked before anything is created on Kalshi: encryption must work, and the key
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

  /** Saves the read key, its ID and its metadata together, replacing whatever was stored. */
  async saveKeys(read: { key: StoredKey; meta: KeyMeta }): Promise<void> {
    if (!(await this.box.available())) throw new KeyStoreError('unavailable', 'encryption is not available');
    // An encryption that fails is secure storage failing, not the files: said as `unavailable`, never with the box's own text.
    const encrypt = async (text: string): Promise<Uint8Array> => {
      try {
        return await this.box.encrypt(text);
      } catch {
        throw new KeyStoreError('unavailable', 'encryption failed');
      }
    };
    const next: KeysMetadata = { version: 1, read: read.meta };
    const files = [
      { name: FILE.read, data: await encrypt(JSON.stringify({ v: 1, keyId: read.key.keyId, pem: read.key.pem })) },
      { name: FILE.ids, data: await encrypt(JSON.stringify({ v: 1, read: read.key.keyId })) },
      { name: FILE.metadata, data: enc(JSON.stringify(next)) },
    ];
    try {
      await this.files.writeAll(files);
    } catch (err) {
      // Fixed messages: the file layer's own text (a path, a system error) is never passed on.
      if (err instanceof FilesInconsistentError) throw new KeyStoreError('inconsistent', err.message);
      throw new KeyStoreError('not-written', 'the key files could not be written');
    }
  }

  /**
   * Decrypts the read key: null if there is none; `KeyStoreError` if there is one that can't be decrypted (after retries). Any
   * other error (the file layer's own: a lock, an I/O error, `FilesInconsistentError`) is passed on as it is.
   */
  loadKey(): Promise<StoredKey | null> {
    return this.readBlob(FILE.read, (text) => {
      const parsed = JSON.parse(text) as { v?: unknown; keyId?: unknown; pem?: unknown };
      if (parsed.v !== 1 || typeof parsed.keyId !== 'string' || typeof parsed.pem !== 'string') throw new Error('shape');
      return { keyId: parsed.keyId, pem: parsed.pem };
    });
  }

  /** The ID of the stored key, without decrypting the private key; `read: null` if there is none. A trading key's ID left in the file is dropped. */
  async loadKeyIds(): Promise<KeyIds> {
    const ids = await this.readBlob(FILE.ids, (text) => {
      const parsed = JSON.parse(text) as { v?: unknown; read?: unknown };
      if (parsed.v !== 1) throw new Error('shape');
      return { read: typeof parsed.read === 'string' ? parsed.read : null };
    });
    return ids ?? { read: null };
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

  /** Whether the key file exists (without decrypting it). */
  async has(): Promise<boolean> {
    return (await this.files.read(FILE.read)) !== null;
  }

  /**
   * Deletes the local files of the read key, its ID and its metadata; a failure there is passed on. The files of a setup made before
   * decision 53 go too, as a best effort: one that stays is reported by the next `cleanLegacy`.
   */
  async remove(): Promise<void> {
    for (const name of [FILE.read, FILE.ids, FILE.metadata]) await this.files.remove(name);
    for (const name of LEGACY_FILES) await this.files.remove(name).catch(() => undefined);
  }

  /**
   * Takes away what a setup made before decision 53 left: `trading.enc`, `perps.json`, every entry of `keys.json` other than the read
   * key's, and the trading key's ID in `ids.enc`. `removed` when any of it was there and all of it went; `none` when nothing was there;
   * `failed` when something could not be looked at or removed. Never throws. The files are rewritten first, as one transaction, so
   * nothing lists a key whose file is gone; a damaged `keys.json` is left as it is (`metadata()` says so). An `ids.enc` that cannot be
   * looked at (encryption unavailable, the file unreadable or undecryptable) ends the clean-up as `failed` before anything is rewritten
   * or removed, so the layout stays whole for one clean pass later; `ids.enc` is read once here, without `loadKeyIds()`'s retries (the
   * next start tries again). The read key's entry is rewritten with its known fields alone.
   */
  async cleanLegacy(): Promise<'none' | 'removed' | 'failed'> {
    let found = false;
    let failed = false;
    const rewrites: { name: string; data: Uint8Array }[] = [];
    const removes: string[] = [];

    /** `keys.json` as an object, or null when it is absent or unparsable (then it is not a file this clean-up knows: `metadata()` reports it damaged). */
    const parsedMetadata = (raw: Uint8Array | null): Record<string, unknown> | null => {
      if (raw === null) return null;
      try {
        const parsed = JSON.parse(dec(raw)) as unknown;
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };
    try {
      const entries = parsedMetadata(await this.files.read(FILE.metadata));
      if (entries && Object.keys(entries).some((k) => k !== 'version' && k !== 'read')) {
        found = true;
        if (entries.read === undefined || entries.read === null) removes.push(FILE.metadata);
        else {
          // The read entry with its known fields alone (a `subaccount` the older build put on it goes); an entry that is not one is kept as it is.
          let read: unknown;
          try {
            read = readMetaOf(entries);
          } catch {
            read = entries.read;
          }
          rewrites.push({ name: FILE.metadata, data: enc(JSON.stringify({ version: entries.version, read })) });
        }
      }
    } catch {
      failed = true; // the file could not be looked at
    }

    // `ids.enc`, once and without retries: anything that keeps it from being looked at ends the clean-up whole, before any write or remove.
    try {
      const raw = await this.files.read(FILE.ids);
      if (raw !== null) {
        if (!(await this.box.available())) return 'failed';
        const { text } = await this.box.decrypt(raw);
        const parsed = JSON.parse(text) as { v?: unknown; read?: unknown; trading?: unknown };
        if (parsed.v !== 1) throw new Error('shape');
        if (parsed.trading !== undefined) {
          found = true;
          if (typeof parsed.read !== 'string') removes.push(FILE.ids);
          else rewrites.push({ name: FILE.ids, data: await this.box.encrypt(JSON.stringify({ v: 1, read: parsed.read })) });
        }
      }
    } catch {
      return 'failed';
    }

    for (const name of LEGACY_FILES) {
      try {
        if ((await this.files.read(name)) !== null) {
          found = true;
          removes.push(name);
        }
      } catch {
        failed = true;
      }
    }

    if (rewrites.length > 0) {
      try {
        await this.files.writeAll(rewrites);
      } catch {
        return 'failed';
      }
    }
    for (const name of removes) {
      try {
        await this.files.remove(name);
      } catch {
        failed = true;
      }
    }
    if (failed) return 'failed';
    return found ? 'removed' : 'none';
  }
}
