/** What the key on hand allows, and the state of the location attestation. Pure. */
import type { Capability, KeysMetadata } from './types';

/** `read-only` when a read key with the `read` scope is stored; `public` otherwise; `unavailable` when the caller says the key can't be read. */
export function capabilityOf(meta: KeysMetadata, unavailable = false): Capability {
  if (unavailable) return 'unavailable';
  return meta.read?.scopes.includes('read') ? 'read-only' : 'public';
}

/** The marker shown on screen. */
export function capabilityLabel(c: Capability): string {
  switch (c) {
    case 'public':
      return 'PUBLIC DATA ONLY';
    case 'read-only':
      return 'READ-ONLY';
    case 'unavailable':
      return 'KEYS UNAVAILABLE';
  }
}

export type AttestationLevel = 'unknown' | 'ok' | 'warn' | 'expired';

/** Warning starts this long before the expiry (about 3 days). */
export const ATTESTATION_WARN_SECONDS = 3 * 86_400;
/** A notification repeats at most this often. */
export const NOTIFY_EVERY_SECONDS = 12 * 3600;

export function attestationLevel(expiresAt: number | null, now: number): AttestationLevel {
  if (expiresAt === null) return 'unknown';
  if (expiresAt <= now) return 'expired';
  return expiresAt - now <= ATTESTATION_WARN_SECONDS ? 'warn' : 'ok';
}

/** Whether to pop a notification now: a warning or an expiry, at most every 12 hours, and at once when the level worsens. */
export function shouldNotify(a: { level: AttestationLevel; lastAt: number | null; lastLevel: AttestationLevel | null; now: number }): boolean {
  if (a.level !== 'warn' && a.level !== 'expired') return false;
  if (a.lastAt === null || a.lastLevel === null) return true;
  if (a.level === 'expired' && a.lastLevel !== 'expired') return true;
  return a.now - a.lastAt >= NOTIFY_EVERY_SECONDS;
}
