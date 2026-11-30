/** What the keys on hand allow, and the state of the location attestation. Pure. */
import type { Capability, KeysMetadata } from './types';

/**
 * The scopes improvedbroccoli's trading key (the money key, Kenning's decision 42 point 1) may hold: `write::trade` to place orders, `write::transfer` to move cash
 * between the owner's own exchange shards, and `read`. Any other scope (the broad `write`, or one Kalshi adds later) fails this check closed: the
 * marker shows READ-ONLY, and the desktop's key service hands such a key to the core for cancels only (`cancelsOnly`: the gateway refuses every new order, and there is no funding).
 * (The kill switch's order-group trigger and re-arm still load the stored key themselves: main's trigger cancels what rests in the groups main holds.)
 */
export const TRADING_KEY_SCOPES: readonly string[] = ['write::trade', 'write::transfer', 'read'];

/**
 * Whether a trading key's scopes let improvedbroccoli trade with it: it has `write::trade`, and nothing outside TRADING_KEY_SCOPES. A trade-only key
 * (made before the money-key rotation) passes: orders keep working, with funding off (`canMove` is false for it).
 */
export function canTrade(scopes: readonly string[]): boolean {
  return Array.isArray(scopes) && scopes.includes('write::trade') && scopes.every((s) => TRADING_KEY_SCOPES.includes(s));
}

/**
 * Whether the trading key can also move cash between shards: it can trade (`canTrade`) and holds `write::transfer`. Fails closed: anything
 * that isn't a list of scopes (absent, unknown) is false. This is the one place the answer is computed; main sends it to the core.
 */
export function canMove(scopes: readonly string[] | null | undefined): boolean {
  return Array.isArray(scopes) && canTrade(scopes) && scopes.includes('write::transfer');
}

export function capabilityOf(meta: KeysMetadata, unavailable = false): Capability {
  if (unavailable) return 'unavailable';
  // A trading key without a read key is not allowed: reads (including the order gateway's lookups) need the read key.
  if (!meta.read || !meta.read.scopes.includes('read')) return 'public';
  const t = meta.trading;
  // improvedbroccoli's trading key holds `write::trade` (and may hold `write::transfer`): one that can do more shows READ-ONLY, and the key service hands it to the core for cancels only.
  if (!t || !canTrade(t.scopes)) return 'read-only';
  return 'trading';
}

/** The marker shown on screen. */
export function capabilityLabel(c: Capability): string {
  switch (c) {
    case 'public':
      return 'PUBLIC DATA ONLY';
    case 'read-only':
      return 'READ-ONLY';
    case 'trading':
      return 'TRADING';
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
