/** Reading what Kalshi's key endpoints send. Tolerant of fields improvedbroccoli doesn't use, strict about the ones it relies on. */
import type { ApiKeyInfo, ApiKeysResponse, KeyType } from './types';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const keyType = (v: unknown): KeyType | null => (v === 'ed25519' || v === 'rsa' ? v : null);

export function parseApiKeys(body: unknown): ApiKeysResponse {
  if (!isObject(body) || !Array.isArray(body.api_keys)) throw new TypeError('the key list has an unexpected shape');
  const keys: ApiKeyInfo[] = [];
  for (const k of body.api_keys) {
    if (!isObject(k) || typeof k.api_key_id !== 'string' || k.api_key_id === '' || !Array.isArray(k.scopes)) continue;
    keys.push({
      apiKeyId: k.api_key_id,
      name: typeof k.name === 'string' ? k.name : '',
      keyType: keyType(k.key_type),
      scopes: k.scopes.filter((s): s is string => typeof s === 'string'),
      subaccount: typeof k.subaccount === 'number' && Number.isInteger(k.subaccount) ? k.subaccount : null,
    });
  }
  const ts = body.api_key_region_expiration_ts;
  const readable = typeof ts === 'number' && Number.isInteger(ts) && ts > 0;
  return {
    keys,
    attestationExpiresAt: readable ? ts : null,
    // Absent or null means "never attested"; present but not a positive whole number is something to flag, not to ignore.
    attestationMalformed: ts !== undefined && ts !== null && !readable,
  };
}

export interface GeneratedKey {
  keyId: string;
  pem: string;
  keyType: KeyType | null;
}

/** The response of `POST /api_keys/generate`. The private key is in it, once; callers must not log or display it. */
export function parseGenerated(body: unknown): GeneratedKey {
  if (!isObject(body) || typeof body.api_key_id !== 'string' || typeof body.private_key !== 'string' || body.api_key_id === '' || body.private_key === '') {
    throw new TypeError('the new key has an unexpected shape');
  }
  return { keyId: body.api_key_id, pem: body.private_key, keyType: keyType(body.key_type) };
}

/** The shape of a key ID Kalshi issues (a UUID); anything else is refused before it is used in a path or a header. */
export function isPlausibleKeyId(text: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(text);
}

export const fingerprintOf = (keyId: string): string => keyId.slice(-4);
