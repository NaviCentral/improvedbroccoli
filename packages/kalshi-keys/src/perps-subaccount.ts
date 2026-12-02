/**
 * Making the app's perps subaccount (decision 50, 117a): a one-off action, as the key setup is. The owner types a one-off full-access key;
 * this makes ONE numbered perps subaccount with it (`POST /portfolio/margin/subaccounts`, which needs the broad `write` scope the money key
 * never holds, Kenning's decision 42), hands its number to the caller to save (`onMade`, awaited; the caller records it with
 * `KeyStore.setPerpsSubaccount`, after checking that none is recorded yet) and, when the caller asks for it, deletes the one-off key as the
 * setup's last call (decision 29). The order:
 *   1. `checking`: the one-off key must be listed by Kalshi with `read` and `write`;
 *   2. `making-subaccount`: the POST, sent once and never retried. Kalshi gives numbers out in order (1 to 63) and never reuses them, and
 *      has no call that lists perps subaccounts, so a blind retry could make a second one: an answer that was lost (no answer, a 408, a
 *      5xx, a redirect), a 400 without a plain-word code (Kalshi's demo once refused a create with a 400 and made one anyway,
 *      docs/kalshi-facts.md) or a success whose number can't be read is an error that says one may have been made (`mayHaveBeenMade`).
 *      Such a subaccount holds no cash (cash goes in only through the app, to the recorded number), so trying again is safe, though it
 *      uses another of the 63 numbers;
 *   3. the number handed to `onMade` and saved there; if that fails, the action stops with `madeButNotSaved`, and the one-off key is kept;
 *   4. `removing-setup-key`: as the key setup does it (`removeSetupKey`), the stored read key's listing deciding when the delete isn't
 *      answered as done;
 *   5. `done`.
 *
 * Every failure leaves the one-off key on Kalshi (`setupKeyLeft`): the action deletes it only as its last step, after the number is saved.
 * Nothing is sent before the inputs are checked (the key ID's shape, both private keys usable). No secret is ever put in an error, a
 * progress step or a return value, nor the number in an error, and Kalshi's own text never is: only its status and, when it is a plain word
 * of letters and underscores (`subaccount_creation_requires_advanced_api_usage_level`, say), its code.
 */
import { loadSigner, type Signer } from '@improvedbroccoli/kalshi-sign';
import { removeSetupKey } from './bootstrap';
import { isPlausibleKeyId, parseApiKeys } from './parse';
import { KeyApiError, signedCall, type KalshiHttp } from './signed-request';
import { isSubaccount, type StoredKey } from './types';

export type PerpsSubaccountStep = 'checking' | 'making-subaccount' | 'removing-setup-key' | 'done';

/** The one-off key lacks the access the call needs: a fixed phrase, safe to show. */
export const SUBACCOUNT_KEY_TOO_NARROW = 'that key cannot make a subaccount: it needs the full read and write access';

/** What a subaccount made by an unclear attempt means, and what the owner can do. */
const SAFE_TO_RETRY =
  'It would hold no cash, since cash goes in only through the app to the number it records, so trying again is safe, though it uses another of the 63 subaccount numbers';

/** The POST's outcome is not known: a fixed phrase, safe to show. */
export const SUBACCOUNT_OUTCOME_UNKNOWN = `Kalshi's answer to making the perps subaccount was lost, so Kalshi may have made one. ${SAFE_TO_RETRY}`;

/** The POST succeeded, but its number could not be read: a fixed phrase, safe to show. */
export const SUBACCOUNT_NUMBER_UNREADABLE = `Kalshi answered without a usable subaccount number, so Kalshi may have made one. ${SAFE_TO_RETRY}`;

/** The POST was refused with a 400 that does not say why in a plain word: a fixed phrase, safe to show. */
export const SUBACCOUNT_REFUSED_UNCLEAR = `Kalshi refused to make the perps subaccount (400) without saying why, and may have made one anyway. ${SAFE_TO_RETRY}`;

/** The subaccount was made, but `onMade` could not save its number: a fixed phrase, safe to show (never the number). */
export const SUBACCOUNT_NOT_SAVED =
  "Kalshi made the perps subaccount, but its number could not be saved, so the app will not use it. It holds no cash, so trying again is safe, though it uses another of the 63 subaccount numbers";

export class PerpsSubaccountError extends Error {
  /** True when a subaccount may have been made on Kalshi (the answer was lost, unreadable or an unclear 400), or was made and not saved. */
  readonly mayHaveBeenMade: boolean;
  /** True when Kalshi made the subaccount but `onMade` failed to save its number (`SUBACCOUNT_NOT_SAVED`); `mayHaveBeenMade` is true too. */
  readonly madeButNotSaved: boolean;
  /**
   * True when the one-off full-access key is still on Kalshi: every failure of `makePerpsSubaccount`, since it deletes the key only as its
   * last step. The owner deletes it on Kalshi's API keys page, or keeps it to try again.
   */
  readonly setupKeyLeft: boolean;

  constructor(
    /** A fixed phrase, safe to show to the owner. */
    readonly phrase: string,
    readonly step: PerpsSubaccountStep,
    flags: { mayHaveBeenMade?: boolean; madeButNotSaved?: boolean; setupKeyLeft?: boolean } = {},
  ) {
    super(phrase);
    this.name = 'PerpsSubaccountError';
    this.mayHaveBeenMade = flags.mayHaveBeenMade === true;
    this.madeButNotSaved = flags.madeButNotSaved === true;
    this.setupKeyLeft = flags.setupKeyLeft === true;
  }
}

export interface PerpsSubaccountDeps {
  http: KalshiHttp;
  /**
   * Saves the new subaccount's number (the caller's `KeyStore.setPerpsSubaccount`), awaited after the POST answered with a number and
   * before the one-off key is deleted. A throw or a rejection stops the action with `madeButNotSaved`, and the key is not deleted.
   */
  onMade: (subaccount: number) => void | Promise<void>;
  /** Called at each step. A throw is dropped, so it can never lose a number already made. */
  progress?: (step: PerpsSubaccountStep) => void;
}

export interface PerpsSubaccountInput {
  /** The one-off full-access key's ID, typed by the owner. */
  keyId: string;
  /** Its private key (PEM), read from the file the owner picked. Not kept. */
  pem: string;
  /** The stored read key, for the listing that decides whether the one-off key is gone when its delete isn't answered as done. */
  readKey: StoredKey;
  /** Whether the one-off key is deleted on Kalshi as the last step (decision 29). Only exactly `true` deletes it. */
  deleteSetupKey?: boolean;
}

export interface PerpsSubaccountResult {
  /** The new subaccount's number, 1 to 63, already handed to `onMade` and saved. */
  subaccount: number;
  /**
   * Only when `deleteSetupKey` asked for it: whether the one-off key is known to be gone from Kalshi. False: it may still be there, and the
   * owner deletes it on Kalshi's site.
   */
  setupKeyDeleted?: boolean;
}

/** Kalshi's code goes into a phrase only when it is a plain word of letters and underscores. */
const plainCode = (code: string | undefined): string | undefined => (code !== undefined && /^[A-Za-z_]{1,64}$/.test(code) ? code : undefined);

/** An answer that says nothing was made: a 4xx other than 408 (a request timeout). Anything else, or no answer at all, is not known. */
const isRefusal = (status: number): boolean => status >= 400 && status < 500 && status !== 408;

export async function makePerpsSubaccount(deps: PerpsSubaccountDeps, input: PerpsSubaccountInput): Promise<PerpsSubaccountResult> {
  const { http } = deps;
  const onMade = deps.onMade; // read once
  let step: PerpsSubaccountStep = 'checking';
  const go = (s: PerpsSubaccountStep) => {
    step = s;
    try {
      deps.progress?.(s);
    } catch {
      /* a progress display that fails must not stop the action, least of all after the subaccount is made */
    }
  };
  // Every failure comes before the one-off key's delete, so each leaves it on Kalshi.
  const fail = (phrase: string, flags: { mayHaveBeenMade?: boolean; madeButNotSaved?: boolean } = {}): never => {
    throw new PerpsSubaccountError(phrase, step, { ...flags, setupKeyLeft: true });
  };

  // Read once: a caller changing its object later changes nothing.
  const deleteSetupKey = input.deleteSetupKey === true;
  const keyId = input.keyId;
  if (typeof keyId !== 'string' || !isPlausibleKeyId(keyId)) fail('that does not look like a Kalshi key ID');
  let full: Signer;
  try {
    full = loadSigner(input.pem);
  } catch {
    return fail('that file is not a usable private key');
  }
  const readKeyId = input.readKey?.keyId;
  let reader: Signer;
  try {
    if (typeof readKeyId !== 'string' || !isPlausibleKeyId(readKeyId)) throw new Error('id');
    reader = loadSigner(input.readKey.pem);
  } catch {
    return fail('the stored read key could not be used, so nothing was sent');
  }
  if (typeof onMade !== 'function') return fail('there is nowhere to save the subaccount number, so nothing was sent');

  // 1. The one-off key must be listed with `read` and `write` (fail closed: a key the listing doesn't show is not used).
  go('checking');
  try {
    const listed = parseApiKeys(await signedCall(http, { signer: full, keyId, method: 'GET', path: '/api_keys' }));
    const self = listed.keys.find((k) => k.apiKeyId === keyId);
    if (!self || !self.scopes.includes('read') || !self.scopes.includes('write')) fail(SUBACCOUNT_KEY_TOO_NARROW);
  } catch (err) {
    if (err instanceof PerpsSubaccountError) throw err;
    if (err instanceof KeyApiError) fail(err.phrase);
    fail('the one-off key could not be checked');
  }

  // 2. The POST, once. Kalshi's other writes with no fields are sent `{}` (docs/kalshi-facts.md: a POST with no body was refused 400 in demo).
  go('making-subaccount');
  let answer: unknown;
  try {
    answer = await signedCall(http, { signer: full, keyId, method: 'POST', path: '/portfolio/margin/subaccounts', body: {} });
  } catch (err) {
    if (err instanceof KeyApiError && isRefusal(err.status)) {
      const code = plainCode(err.code);
      // A 400 that names no plain-word code may have made one anyway (Kalshi's demo did, docs/kalshi-facts.md).
      if (err.status === 400 && code === undefined) fail(SUBACCOUNT_REFUSED_UNCLEAR, { mayHaveBeenMade: true });
      fail(`Kalshi refused to make the perps subaccount (${err.status}${code ? `, ${code}` : ''})`);
    }
    if (err instanceof KeyApiError && err.status >= 200 && err.status < 300) fail(SUBACCOUNT_NUMBER_UNREADABLE, { mayHaveBeenMade: true }); // an unreadable success
    fail(SUBACCOUNT_OUTCOME_UNKNOWN, { mayHaveBeenMade: true });
  }
  const n: unknown = typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? (answer as Record<string, unknown>).subaccount_number : undefined;
  if (!isSubaccount(n)) return fail(SUBACCOUNT_NUMBER_UNREADABLE, { mayHaveBeenMade: true });

  // 3. The number saved before anything else: a failure keeps the one-off key, and its error never carries the number or the caller's text.
  try {
    await onMade(n);
  } catch {
    fail(SUBACCOUNT_NOT_SAVED, { mayHaveBeenMade: true, madeButNotSaved: true });
  }

  // 4. The one-off key, deleted with its own signature, after the one call that needs it and once the number is saved.
  let setupKeyDeleted: boolean | undefined;
  if (deleteSetupKey) {
    go('removing-setup-key');
    setupKeyDeleted = await removeSetupKey(http, { signer: full, keyId }, { signer: reader, keyId: readKeyId });
  }
  go('done');
  return { subaccount: n, ...(setupKeyDeleted === undefined ? {} : { setupKeyDeleted }) };
}
