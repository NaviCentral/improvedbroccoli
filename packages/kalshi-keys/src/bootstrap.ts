/**
 * Creating the keys (docs/desktop.md, "Keys").
 *
 * Starting from a full-access key the owner made on Kalshi's website, this creates a read key (scope `read`) and, if the caller
 * says so (`BootstrapInput.tradingKey`), a trading key (the money key, Kenning's decision 42: `write::trade` and `write::transfer`, nothing else; the
 * read key can neither trade nor move cash), both Ed25519, and stores them. With `tradingKey: false` (the read key alone, when main's rule says no; KaDesk's decision 20) only the read key is
 * made, verified and stored, and a trading key stored before is dropped: the setup replaces what was stored. The setup does not
 * know the environment; the caller decides, and there is no default. Below, "both keys" means the keys this run makes. The order
 * matters:
 *   1. check that secure storage works and that the full-access key can create keys, and note which improvedbroccoli keys already exist;
 *   2. generate both keys (held only in memory);
 *   3. VERIFY them: ask Kalshi, signed with the NEW read key, for the key list, and check both appear with the
 *      access asked for (the read key `read` alone; the trading key both its scopes, and `read` is accepted on it), so the read key is known to work before anything is stored;
 *   4. store them, together (the old keys, if any, stay in place until this succeeds);
 *   5. after the owner confirms, delete the OLD improvedbroccoli keys on Kalshi: the ones improvedbroccoli stored last time, and any other key named
 *      "improvedbroccoli read" or "improvedbroccoli trading" (left by a setup that was interrupted or whose answer was lost);
 *   6. when the caller asks for it (`deleteSetupKey`, decision 29), delete the full-access key the setup was given, on Kalshi, signed by itself,
 *      as the setup's last call. Kalshi's docs don't say whether a key may delete itself (read 2026-11-30): when the delete isn't answered as
 *      done, the new read key's listing decides, and a key still listed, or a listing that can't be read, is reported (`setupKeyDeleted:
 *      false`) for the owner to delete on Kalshi's site. Nothing here can undo the setup: it is done and stored.
 * If anything fails after a key was generated, the keys generated so far are deleted again (best effort), as is any improvedbroccoli-named
 * key that appeared during this run (a generate whose answer was lost), so a failed setup does not leave unused keys on the
 * account. The one exception: if the key files could not be saved AND could not be restored, nothing on Kalshi is touched,
 * since the files on disk may refer to either set.
 *
 * No secret is ever put in an error, a progress step or a return value.
 */
import { loadSigner, type Signer } from '@improvedbroccoli/kalshi-sign';
import { canTrade } from './capability';
import { KeyStoreError, type KeyStore } from './key-store';
import { fingerprintOf, isPlausibleKeyId, parseApiKeys, parseGenerated, type GeneratedKey } from './parse';
import { KeyApiError, signedCall, type KalshiHttp } from './signed-request';
import type { ApiKeyInfo, ApiKeysResponse, KeyKind, KeyMeta, KeyType } from './types';

/** A setup started without saying whether to make a trading key: a fixed phrase, safe to show. */
export const TRADING_KEY_UNSET = 'the key setup did not say whether to make a trading key';

/** A setup whose new keys couldn't be written to this computer (a lock, a full disk): a fixed phrase, safe to show. */
export const KEYS_NOT_SAVED = 'the keys could not be saved here; another program may be holding the key files';

/** Secure storage unavailable (no encryption, or it failed): a fixed phrase, safe to show. */
export const NO_STORAGE = 'secure storage is not available on this computer, so the keys cannot be saved';

export type BootstrapStep = 'checking' | 'creating-read-key' | 'creating-trading-key' | 'verifying' | 'storing' | 'removing-old-keys' | 'removing-setup-key' | 'done';

export class BootstrapError extends Error {
  constructor(
    /** A fixed phrase, safe to show to the owner. */
    readonly phrase: string,
    readonly step: BootstrapStep,
  ) {
    super(phrase);
    this.name = 'BootstrapError';
  }
}

export interface BootstrapDeps {
  http: KalshiHttp;
  store: KeyStore;
  /** Unix seconds. Injectable for tests. */
  now?: () => number;
  progress?: (step: BootstrapStep) => void;
  /**
   * Asked once the new keys are verified and stored, if there are old improvedbroccoli keys on Kalshi. Return true to delete them (a
   * native confirmation in the app).
   */
  confirmDeleteOld?: (count: number) => Promise<boolean>;
  /** Waits between verification attempts. Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Called once the new keys are saved, and awaited before the old keys are offered for deletion (so the app can hand the core the new keys while the
   * old ones still exist): from here a quit can no longer leave keys nobody holds. A throw or a rejection is dropped (never logged: it could carry
   * anything) and does not stop the setup.
   */
  onStored?: () => void | Promise<void>;
}

export interface BootstrapInput {
  /** The full-access key's ID, typed by the owner. */
  keyId: string;
  /** Its private key (PEM), read from the file the owner picked. Not kept. */
  pem: string;
  /** IDs of the keys improvedbroccoli stored last time, to delete after confirmation (rotation). */
  previousKeyIds?: readonly string[];
  /**
   * Whether to make the trading key (the money key) too (true), or the read key alone (false: the read key alone, when main's rule says no;
   * KaDesk's decision 20). The caller decides; there is no default, so a setup never makes a trading key by omission.
   */
  tradingKey: boolean;
  /**
   * Whether the setup deletes the full-access key it was given, on Kalshi, as its last step (decision 29). Only exactly `true` deletes it, so
   * leaving it out keeps the key (the owner deletes it). The desktop asks for it against Kalshi, not against the simulated Kalshi, whose
   * throwaway key a later setup in the same run needs.
   */
  deleteSetupKey?: boolean;
}

export interface BootstrapResult {
  read: KeyMeta;
  /** Null when no trading key was made (`tradingKey: false`). */
  trading: KeyMeta | null;
  deletedOld: number;
  failedToDeleteOld: number;
  /** Old improvedbroccoli keys still on Kalshi after this (declined, or a deletion failed): the owner deletes them on Kalshi's site. */
  oldKeysLeft: number;
  /**
   * Only when `deleteSetupKey` asked for it (decision 29): whether the full-access key the setup was given is known to be gone from Kalshi.
   * False: it may still be there, and the owner deletes it on Kalshi's site.
   */
  setupKeyDeleted?: boolean;
}

const SCOPES: Record<KeyKind, string[]> = { read: ['read'], trading: ['write::trade', 'write::transfer'] };
const NAMES: Record<KeyKind, string> = { read: 'improvedbroccoli read', trading: 'improvedbroccoli trading' };
/**
 * The keys the stray sweep may offer for deletion: the two plain names only.
 */
const isImprovedbroccoliKey = (k: ApiKeyInfo): boolean => k.name === NAMES.read || k.name === NAMES.trading;

/** Kalshi may take a moment to list a new key: the verification is tried up to three times, a second apart. */
const VERIFY_RETRY_MS = 1000;
const VERIFY_ATTEMPTS = 3;

export async function bootstrapKeys(deps: BootstrapDeps, input: BootstrapInput): Promise<BootstrapResult> {
  const { http, store } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let step: BootstrapStep = 'checking';
  const go = (s: BootstrapStep) => {
    step = s;
    deps.progress?.(s);
  };
  const fail = (phrase: string): never => {
    throw new BootstrapError(phrase, step);
  };
  const toError = (err: unknown): BootstrapError => {
    if (err instanceof BootstrapError) return err;
    if (err instanceof KeyApiError) return new BootstrapError(err.phrase, step);
    if (err instanceof KeyStoreError && err.kind === 'unavailable') return new BootstrapError(NO_STORAGE, step);
    return new BootstrapError('the key setup failed unexpectedly', step);
  };

  // No default: a missing or odd value must not quietly mean "both keys" (or "read key alone"), and nothing is created before this.
  if (typeof input.tradingKey !== 'boolean') fail(TRADING_KEY_UNSET);
  // Read once: a caller changing its object later changes nothing.
  const deleteSetupKey = input.deleteSetupKey === true;
  if (!isPlausibleKeyId(input.keyId)) fail('that does not look like a Kalshi key ID');
  let full: Signer;
  try {
    full = loadSigner(input.pem);
  } catch {
    return fail('that file is not a usable private key');
  }
  // Before anything is created on Kalshi: keys that cannot be stored must not be made.
  const ready = await store.preflight();
  if (ready === 'no-encryption') fail(NO_STORAGE);
  if (ready === 'files') fail('the saved key files could not be checked just now (another program may be holding them): try again, or restart improvedbroccoli');

  const asFull = (method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) =>
    signedCall(http, { signer: full, keyId: input.keyId, method, path, body });

  const generated: GeneratedKey[] = [];
  /** The keys that existed before this run (known once the first listing succeeds). */
  let knownBefore: Set<string> | undefined;
  /** Best effort. Returns whether it could confirm that nothing it made is left on Kalshi. */
  const rollback = async (): Promise<boolean> => {
    let clean = true;
    const drop = async (id: string): Promise<void> => {
      try {
        await asFull('DELETE', `/api_keys/${encodeURIComponent(id)}`);
      } catch (err) {
        if (!(err instanceof KeyApiError && err.status === 404)) clean = false; // 404: already gone
      }
    };
    for (const g of generated) await drop(g.keyId);
    // A generate whose answer was lost (a timeout) may still have made a key: any improvedbroccoli-named key that is new is ours.
    if (!knownBefore) return clean;
    try {
      const listed = parseApiKeys(await asFull('GET', '/api_keys'));
      for (const k of listed.keys) if (isImprovedbroccoliKey(k) && !knownBefore.has(k.apiKeyId)) await drop(k.apiKeyId);
    } catch {
      clean = false; // could not look: a key may have been made without us hearing of it
    }
    return clean;
  };

  let noRollback = false; // set once the keys are stored, or when the files may refer to either set
  try {
    // 1. Can this key create keys? Which improvedbroccoli keys exist already?
    go('checking');
    const mine = parseApiKeys(await asFull('GET', '/api_keys'));
    knownBefore = new Set(mine.keys.map((k) => k.apiKeyId));
    const self = mine.keys.find((k) => k.apiKeyId === input.keyId);
    if (self && (!self.scopes.includes('write') || !self.scopes.includes('read'))) {
      fail('that key cannot create keys: it needs the full read and write access');
    }
    const strays = mine.keys.filter((k) => isImprovedbroccoliKey(k) && k.apiKeyId !== input.keyId).map((k) => k.apiKeyId);

    // 2. Generate the keys (the trading key only if asked for).
    go('creating-read-key');
    const readKey = await generate(http, full, input.keyId, 'read', step);
    generated.push(readKey);
    let tradingKey: GeneratedKey | undefined;
    if (input.tradingKey) {
      go('creating-trading-key');
      tradingKey = await generate(http, full, input.keyId, 'trading', step);
      generated.push(tradingKey);
    }

    // 3. Verify, using the NEW read key.
    go('verifying');
    let readSigner: Signer;
    try {
      readSigner = loadSigner(readKey.pem);
      if (tradingKey) loadSigner(tradingKey.pem); // the trading key must at least be a usable key
    } catch {
      return fail('Kalshi sent a key that could not be used');
    }
    let readMeta: KeyMeta | null = null;
    let tradingMeta: KeyMeta | null = null;
    let lastError: KeyApiError | undefined;
    for (let attempt = 0; attempt < VERIFY_ATTEMPTS && !(readMeta && (tradingMeta || !tradingKey)); attempt++) {
      if (attempt > 0) await sleep(VERIFY_RETRY_MS);
      try {
        const listed: ApiKeysResponse = parseApiKeys(await signedCall(http, { signer: readSigner, keyId: readKey.keyId, method: 'GET', path: '/api_keys' }));
        lastError = undefined;
        readMeta = metaFrom(listed, readKey, 'read', now());
        tradingMeta = tradingKey ? metaFrom(listed, tradingKey, 'trading', now()) : null;
      } catch (err) {
        if (!(err instanceof KeyApiError)) throw err;
        lastError = err;
      }
    }
    if (lastError) throw lastError;
    if (!readMeta || (tradingKey && !tradingMeta)) return fail('Kalshi did not show the new keys with the access that was asked for');

    // 4. Store both, together.
    go('storing');
    try {
      await store.saveKeys({
        read: { key: { keyId: readKey.keyId, pem: readKey.pem }, meta: readMeta },
        // null: the setup replaces what was stored, so a trading key stored before is not kept
        trading: input.tradingKey ? { key: { keyId: tradingKey!.keyId, pem: tradingKey!.pem }, meta: tradingMeta! } : null,
      });
    } catch (err) {
      if (err instanceof KeyStoreError && err.kind === 'inconsistent') {
        // The files on disk may refer to either set of keys: leave everything on Kalshi alone and say so.
        noRollback = true;
        fail('the new keys could not be saved, and the state of the saved key files could not be confirmed: restart improvedbroccoli, check the keys it shows, and delete any unused improvedbroccoli keys on Kalshi');
      }
      // Files that could not be written (a lock held by another program, a full disk) are said plainly; secure storage gone is said
      // as such (toError); anything else is the unexpected phrase (toError). The new keys on Kalshi are deleted again, as for any
      // failure here.
      if (err instanceof KeyStoreError && err.kind === 'not-written') fail(KEYS_NOT_SAVED);
      throw err;
    }
    noRollback = true;
    generated.length = 0; // they are kept now: nothing to roll back
    try {
      await deps.onStored?.();
    } catch {
      /* the setup is done and stored: a failed hand-over must not stop it, and nothing about it is logged */
    }

    // 5. Rotation: remove the old improvedbroccoli keys, if the owner agrees. Nothing here can undo the setup: it is done and stored.
    const newIds = new Set([readKey.keyId, ...(tradingKey ? [tradingKey.keyId] : []), input.keyId]);
    const old = [...new Set([...(input.previousKeyIds ?? []), ...strays])].filter((id) => !newIds.has(id));
    let deletedOld = 0;
    let failedToDeleteOld = 0;
    if (old.length > 0) {
      let agreed = false;
      try {
        agreed = deps.confirmDeleteOld ? await deps.confirmDeleteOld(old.length) : false;
      } catch {
        agreed = false;
      }
      if (agreed) {
        go('removing-old-keys');
        for (const id of old) {
          try {
            await asFull('DELETE', `/api_keys/${encodeURIComponent(id)}`);
            deletedOld += 1;
          } catch (err) {
            if (err instanceof KeyApiError && err.status === 404) deletedOld += 1; // already gone
            else failedToDeleteOld += 1;
          }
        }
      }
    }

    // 6. The full-access key this setup was given (decision 29), deleted with its own signature, after every call that needs it.
    let setupKeyDeleted: boolean | undefined;
    if (deleteSetupKey) {
      go('removing-setup-key');
      setupKeyDeleted = await removeSetupKey(http, { signer: full, keyId: input.keyId }, { signer: readSigner, keyId: readKey.keyId });
    }
    go('done');
    return {
      read: readMeta,
      trading: tradingKey ? tradingMeta : null,
      deletedOld,
      failedToDeleteOld,
      oldKeysLeft: old.length - deletedOld,
      ...(setupKeyDeleted === undefined ? {} : { setupKeyDeleted }),
    };
  } catch (err) {
    // Nothing has been created before the first generate, so a failure while checking needs no clean-up.
    const clean = noRollback || step === 'checking' ? true : await rollback();
    const error = toError(err);
    throw clean ? error : new BootstrapError(`${error.phrase}; unused improvedbroccoli keys may remain on Kalshi: check its API keys page`, error.step);
  }
}

/**
 * Deletes the full-access key a one-off action was given (the key setup's, decision 29; the perps subaccount's, decision 50), on Kalshi,
 * signed by itself, as the action's last call. Never throws. True when the delete is answered as done; when it isn't (a refusal, or an
 * answer that was lost), the read key's listing decides: true when the key is no longer listed, false when it still is or the listing
 * can't be read, for the owner to delete it on Kalshi's site.
 */
export async function removeSetupKey(
  http: KalshiHttp,
  setup: { signer: Signer; keyId: string },
  reader: { signer: Signer; keyId: string },
): Promise<boolean> {
  try {
    await signedCall(http, { signer: setup.signer, keyId: setup.keyId, method: 'DELETE', path: `/api_keys/${encodeURIComponent(setup.keyId)}` });
    return true;
  } catch {
    // A refusal, or an answer that was lost: the read key's listing says whether the key is still there.
    try {
      const listed = parseApiKeys(await signedCall(http, { signer: reader.signer, keyId: reader.keyId, method: 'GET', path: '/api_keys' }));
      return !listed.keys.some((k) => k.apiKeyId === setup.keyId);
    } catch {
      return false; // could not look: the owner checks Kalshi's site
    }
  }
}

async function generate(
  http: KalshiHttp,
  signer: Signer,
  keyId: string,
  kind: KeyKind,
  step: BootstrapStep,
): Promise<GeneratedKey> {
  const body = await signedCall(http, {
    signer,
    keyId,
    method: 'POST',
    path: '/api_keys/generate',
    body: { name: NAMES[kind], key_type: 'ed25519', scopes: SCOPES[kind] },
  });
  try {
    return parseGenerated(body);
  } catch {
    throw new BootstrapError('Kalshi sent a new key in a form that could not be read', step);
  }
}

/**
 * The metadata for a new key, from what Kalshi LISTS for it (not from what was asked for); null if it isn't there as asked.
 * The read key must have `read` and nothing that writes; the trading key (the money key, Kenning's decision 42) must have both `write::trade` and
 * `write::transfer` (SCOPES) and no scope outside TRADING_KEY_SCOPES (`canTrade`), so not the broad `write` and nothing Kalshi adds later.
 */
function metaFrom(listed: ApiKeysResponse, key: GeneratedKey, kind: KeyKind, createdAt: number): KeyMeta | null {
  const entry = listed.keys.find((k) => k.apiKeyId === key.keyId);
  if (!entry || !SCOPES[kind].every((s) => entry.scopes.includes(s))) return null;
  if (kind === 'read' && entry.scopes.some((s) => s.startsWith('write'))) return null;
  if (kind === 'trading' && !canTrade(entry.scopes)) return null;
  const keyType: KeyType = entry.keyType ?? key.keyType ?? 'ed25519';
  return { scopes: entry.scopes, keyType, createdAt, fingerprint: fingerprintOf(key.keyId) };
}
