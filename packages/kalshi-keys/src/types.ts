/**
 * Types for the one API key improvedbroccoli holds: the read key (decision 53). Nothing here holds a secret except `StoredKey`,
 * which only the key store and the bootstrap ever see.
 */

export type KeyType = 'ed25519' | 'rsa';

/** A key's secret material. Held in memory only as long as it is needed; stored only encrypted. */
export interface StoredKey {
  keyId: string;
  /** PEM, PKCS#8 for Ed25519. */
  pem: string;
}

/** Non-secret facts about the stored key, kept in plain `keys.json`. */
export interface KeyMeta {
  scopes: string[];
  keyType: KeyType;
  /** Unix seconds. */
  createdAt: number;
  /** The last 4 characters of the key ID: enough to recognise a key on screen, not to use or find it. */
  fingerprint: string;
}

export interface KeysMetadata {
  version: 1;
  /** The read key's facts; null when none is stored. */
  read: KeyMeta | null;
}

/**
 * What improvedbroccoli can do with the key it holds. `unavailable` means a key may exist but cannot be read (`safeStorage` is not
 * available, or a file can't be decrypted).
 */
export type Capability = 'public' | 'read-only' | 'unavailable';

/** One entry of `GET /api_keys`. */
export interface ApiKeyInfo {
  apiKeyId: string;
  name: string;
  keyType: KeyType | null;
  scopes: string[];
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
