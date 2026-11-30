/** Test doubles for the key packages: an in-memory "encryption", an in-memory folder, and a throwaway full-access key. */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { FilesInconsistentError, type KeyFiles, type SecretBox } from './key-store';
import { SyntheticKeysApi } from './synthetic-keys-api';

/** A reversible scrambling: not secure, but the stored bytes never contain the plain text, which is what tests check. */
export class FakeBox implements SecretBox {
  isAvailable = true;
  /** Make decrypt throw this many times first (a keystore that is not ready yet). */
  decryptFailures = 0;
  reEncrypt = false;
  encryptCalls = 0;
  decryptCalls = 0;
  async available(): Promise<boolean> {
    return this.isAvailable;
  }
  async encrypt(text: string): Promise<Uint8Array> {
    this.encryptCalls += 1;
    const bytes = new TextEncoder().encode(text);
    return Uint8Array.from(bytes, (b, i) => (b ^ (0x5a + (i % 7))) & 0xff).reverse();
  }
  async decrypt(data: Uint8Array): Promise<{ text: string; shouldReEncrypt: boolean }> {
    this.decryptCalls += 1;
    if (this.decryptFailures > 0) {
      this.decryptFailures -= 1;
      throw new Error('keystore not ready');
    }
    const copy = Uint8Array.from(data).reverse();
    const bytes = Uint8Array.from(copy, (b, i) => (b ^ (0x5a + (i % 7))) & 0xff);
    return { text: new TextDecoder().decode(bytes), shouldReEncrypt: this.reEncrypt };
  }
}

export class MemFiles implements KeyFiles {
  readonly files = new Map<string, Uint8Array>();
  /** Fail the next writeAll or writeIfUnchanged (a full disk, a locked file). Nothing is written when it does; 'inconsistent': it could not restore either. */
  failNextWrite: boolean | 'inconsistent' = false;
  writes = 0;
  /** Make every read fail (a folder that can't be listed, a file held by another program). */
  readError: Error | null = null;
  /** Make every `remove` fail: 'reject' rejects, 'throw' throws at once (before returning a promise), as a file layer might. */
  failRemove: false | 'reject' | 'throw' = false;
  async read(name: string): Promise<Uint8Array | null> {
    if (this.readError) throw this.readError;
    return this.files.get(name) ?? null;
  }
  async writeAll(entries: { name: string; data: Uint8Array }[]): Promise<void> {
    this.writes += 1;
    if (this.failNextWrite) {
      const how = this.failNextWrite;
      this.failNextWrite = false;
      throw how === 'inconsistent' ? new FilesInconsistentError() : new Error('disk full');
    }
    for (const e of entries) this.files.set(e.name, e.data);
  }
  async writeIfUnchanged(name: string, expected: Uint8Array, data: Uint8Array): Promise<boolean> {
    this.writes += 1;
    if (this.failNextWrite) {
      const how = this.failNextWrite;
      this.failNextWrite = false;
      throw how === 'inconsistent' ? new FilesInconsistentError() : new Error('disk full');
    }
    const current = this.files.get(name);
    if (!current || !Buffer.from(current).equals(Buffer.from(expected))) return false;
    this.files.set(name, data);
    return true;
  }
  remove(name: string): Promise<void> {
    if (this.failRemove === 'throw') throw new Error('EBUSY: held by another program');
    if (this.failRemove) return Promise.reject(new Error('EBUSY: held by another program'));
    this.files.delete(name);
    return Promise.resolve();
  }
  /** Everything stored, as one string, to check that no secret is in it. */
  dump(): string {
    return [...this.files.entries()].map(([n, d]) => `${n}:${Buffer.from(d).toString('latin1')}`).join('\n');
  }
}

/** A throwaway full-access key registered with a fake Kalshi. Returns what the owner would have: its ID and PEM. */
export function newFullAccessKey(api: SyntheticKeysApi, scopes: string[] = ['read', 'write']): { keyId: string; pem: string } {
  const pair = generateKeyPairSync('ed25519');
  const keyId = randomUUID();
  api.addKey({ keyId, publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), scopes, name: 'website key' });
  return { keyId, pem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

export const NOW_MS = Date.UTC(2026, 10, 7, 12, 0, 0);
export const NOW = NOW_MS / 1000;
