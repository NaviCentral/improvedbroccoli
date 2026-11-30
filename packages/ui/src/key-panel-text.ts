import type { Environment, KeyStatus, KeysOutcome } from '@improvedbroccoli/protocol';

/** "Read key …ab12 · Trading key …cd34", or "No keys on this computer". Only the 4-character fingerprints are ever shown. */
export function keysHeldText(status: Pick<KeyStatus, 'readFingerprint' | 'tradingFingerprint'>): string {
  const parts: string[] = [];
  if (status.readFingerprint) parts.push(`Read key …${status.readFingerprint}`);
  if (status.tradingFingerprint) parts.push(`Trading key …${status.tradingFingerprint}`);
  return parts.length > 0 ? parts.join(' · ') : 'No keys on this computer';
}

/** A Unix-seconds time as a UTC calendar date ("2027-01-15 UTC"), or '' when it is not a usable time. */
function dateOf(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return Number.isNaN(d.getTime()) ? '' : `${d.toISOString().slice(0, 10)} UTC`;
}

/**
 * The location verification (attestation) in plain words: its level and date when known, else "not checked yet". `nowSeconds` is the
 * current time (Unix seconds): an expiry already reached shows as expired even if the last broadcast said otherwise. Dates are UTC.
 */
export function attestationText(a: KeyStatus['attestation'] | null | undefined, nowSeconds: number): string {
  if (!a) return 'not checked yet';
  const expiresAt = typeof a.expiresAt === 'number' ? a.expiresAt : null;
  const expires = expiresAt === null ? '' : dateOf(expiresAt);
  const checked = typeof a.checkedAt === 'number' ? dateOf(a.checkedAt) : '';
  const past = expiresAt !== null && Number.isFinite(expiresAt) && Number.isFinite(nowSeconds) && expiresAt <= nowSeconds;
  const level = past ? 'expired' : a.level;
  switch (level) {
    case 'ok':
      return expires ? `verified until ${expires}` : 'verified';
    case 'warn':
      return expires ? `expires soon (${expires})` : 'expires soon';
    case 'expired':
      return expires ? `expired on ${expires}` : 'expired';
    default:
      return checked ? `result unknown (last checked ${checked})` : 'not checked yet';
  }
}

/** The key ID as typed: trimmed. Empty means nothing to send. */
export function cleanKeyId(typed: string): string {
  return typed.trim();
}

/** A key change's result line: its words, and whether it failed (shown in red). */
export interface KeyResult {
  text: string;
  failed: boolean;
}

/** A success line: fixed words, or words chosen from the status the outcome brings (see `setupSuccessText`). */
export type SuccessText = string | ((status: KeyStatus) => string);

/**
 * The set-up's success line from the status after it (KaDesk's decision 20): "Read key set up." when only the read key is held (main's rule said
 * no trading key), else "Keys set up.".
 */
export function setupSuccessText(status: Pick<KeyStatus, 'readFingerprint' | 'tradingFingerprint'>): string {
  return status.readFingerprint && !status.tradingFingerprint ? 'Read key set up.' : 'Keys set up.';
}

/** What a key change's outcome says, in plain words. `oldKeysLeft` only matters after a success. */
export function outcomeText(outcome: KeysOutcome | null | undefined, successTextOrFn: SuccessText = 'Keys set up.'): string {
  if (!outcome) return 'Main did not accept the request.';
  if (!outcome.ok) return outcome.message;
  const successText = typeof successTextOrFn === 'function' ? successTextOrFn(outcome.status) : successTextOrFn;
  const left = outcome.oldKeysLeft ?? 0;
  const parts = [successText];
  if (left > 0) {
    const n = left === 1 ? '1 old improvedbroccoli key is' : `${left} old improvedbroccoli keys are`;
    parts.push(`${n} still on Kalshi: delete ${left === 1 ? 'it' : 'them'} on Kalshi's API keys page.`);
  }
  // Decision 29: the setup deletes the full-access key itself; when it couldn't confirm that, the owner checks and deletes it.
  if (outcome.setupKeyLeft === true) parts.push("The full-access key you used may still be on Kalshi: improvedbroccoli couldn't confirm it was deleted, so delete it on Kalshi's API keys page if it's there.");
  return parts.join(' ');
}

/** `outcomeText` with whether it failed: no answer, or `ok: false`. */
export function outcomeResult(outcome: KeysOutcome | null | undefined, successText: SuccessText = 'Keys set up.'): KeyResult {
  return { text: outcomeText(outcome, successText), failed: !outcome || !outcome.ok };
}

/**
 * The set-up's intro. In synthetic mode there is no file to pick: the throwaway key is used. What it says improvedbroccoli makes comes from main's own
 * rule (`status.makesTradingKey`, KaDesk's decision 20), never from the environment: read and trading keys when true, only the read key when false,
 * and neither named while the status is unknown (null). `environment` (`window.improvedbroccoli.core.environment`; anything but production is worded neutrally)
 * only words the account the full-access key is for.
 */
export function setupIntroText(
  status: Pick<KeyStatus, 'synthetic' | 'syntheticKeyId' | 'makesTradingKey'> | null | undefined,
  environment: Environment,
): string {
  if (status?.synthetic) {
    const id = status.syntheticKeyId ? ` Type the throwaway key ID ${status.syntheticKeyId}.` : '';
    const what = status.makesTradingKey ? 'improvedbroccoli uses its throwaway key' : 'improvedbroccoli uses its throwaway key to make only a read key';
    return `This is the simulated Kalshi, so there is no private-key file to pick: ${what}.${id}`;
  }
  const account = environment === 'production' ? 'your production account' : 'this environment';
  const start = `Make a full-access key on Kalshi's API keys page for ${account}, then type its ID here; you'll pick its private-key file next. `;
  // Decision 29: the setup deletes the full-access key on Kalshi as its last step, so the key given must be one made for this.
  const end = 'then deletes the full-access key on Kalshi, so use one made for this.';
  if (!status) return `${start}improvedbroccoli makes its own keys from it, ${end}`;
  if (status.makesTradingKey) return `${start}improvedbroccoli makes its own read and trading keys from it, ${end}`;
  return (
    `${start}improvedbroccoli makes only its read key from it (for reading your account), because main's rule says no trading key, ` +
    `and ${end}`
  );
}
