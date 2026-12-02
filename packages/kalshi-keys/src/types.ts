/**
 * Types for the API keys. Nothing here holds a secret except `StoredKey`, which only the key store and the
 * bootstrap ever see.
 */

/** The most subaccounts Kalshi allows (numbers 1 to 63; 0 is the primary account). */
export const MAX_SUBACCOUNT = 63;

/** A numbered subaccount: a whole number from 1 to 63 (0 is the primary account, so it is not one). */
export const isSubaccount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_SUBACCOUNT;

/** The two keys improvedbroccoli creates: a read key (scope `read`) and a trading key, the money key (`write::trade` and `write::transfer`, Kenning's decision 42). */
export type KeyKind = 'read' | 'trading';

export type KeyType = 'ed25519' | 'rsa';

/** A key's secret material. Held in memory only as long as it is needed; stored only encrypted. */
export interface StoredKey {
  keyId: string;
  /** PEM, PKCS#8 for Ed25519. */
  pem: string;
}

/** Non-secret facts about a stored key, kept in plain `keys.json`. */
export interface KeyMeta {
  scopes: string[];
  keyType: KeyType;
  /** Unix seconds. */
  createdAt: number;
  /** The last 4 characters of the key ID: enough to recognise a key on screen, not to use or find it. */
  fingerprint: string;
  /**
   * The subaccount (1 to 63) a trading key is restricted to (KaDesk's decision 56); absent for a key that is not restricted, the primary account's. Only a
   * trading key made restricted has it, and nothing makes one now: the retired subaccount steps (KaDesk's decisions 56 and 59) were left behind at the import.
   */
  subaccount?: number;
}

export interface KeysMetadata {
  version: 1;
  read?: KeyMeta;
  trading?: KeyMeta;
  // The app's perps subaccount's number (decisions 49 and 50) is not here: it belongs to the account, not to a key, and is kept in a file
  // of its own (125a), read with `KeyStore.perpsSubaccount()` and recorded once with `KeyStore.setPerpsSubaccount`.
}

/**
 * What improvedbroccoli can do with the keys it holds. `unavailable` means keys may exist but cannot be read
 * (`safeStorage` is not available, or a file can't be decrypted).
 */
export type Capability = 'public' | 'read-only' | 'trading' | 'unavailable';

/** One entry of `GET /api_keys`. */
export interface ApiKeyInfo {
  apiKeyId: string;
  name: string;
  keyType: KeyType | null;
  scopes: string[];
  subaccount: number | null;
}

export interface ApiKeysResponse {
  keys: ApiKeyInfo[];
  /** Unix seconds when the account's location attestation expires; null if it never attested. A past value means lapsed. */
  attestationExpiresAt: number | null;
  /** True when Kalshi sent the date in a form improvedbroccoli cannot read (as opposed to not sending one). */
  attestationMalformed: boolean;
}

/** The result of the periodic check made by the core with the read key. */
export interface AttestationStatus {
  /** Whether the read key was accepted by Kalshi at `checkedAt`. */
  ok: boolean;
  expiresAt: number | null;
  checkedAt: number;
  /** A fixed phrase when `ok` is false (never Kalshi's own text). */
  problem?: string;
}
