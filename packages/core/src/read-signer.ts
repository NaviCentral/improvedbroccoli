/**
 * How the core turns the read key that main sends into what the live feed signs with (`docs/desktop.md`, "Keys").
 *
 * Main sends `{ type: 'keys', read: { keyId, pem } | null }` when the core is ready and again whenever the key changes or is removed.
 * `loadReadKey` takes the `read` field and gives back a signer, the key ID and the key's public half (the simulated Kalshi checks
 * signatures with it), or says in one word why it cannot. The signer keeps the private key inside a closure and offers only `kind`
 * and `sign`; the PEM text is never returned, stored or logged here. The function does not keep the message or the PEM after it
 * returns (that holds for this function only: the caller must not keep the message either, or the PEM lives on in its copy).
 *
 * What the core does with a result (the wiring in the core's `keys` handler, not this file):
 *  - a usable key goes to the feed with `setKey`, and the public half to the simulated Kalshi when one is running;
 *  - `key: null` (main says there is no read key) goes to the feed as `setKey(null)`: the feed stops and waits;
 *  - a problem is logged with the fixed phrase in `READ_KEY_PROBLEM_TEXT` and the core gives the feed `null` as well, so a key that
 *    cannot be loaded never leaves an older key in use (`docs/stopping.md`: no read key means PUBLIC DATA ONLY, never a stale key).
 *
 * The data boundary (CLAUDE.md): the private key is never logged or kept, and a key ID is never logged together with a signature.
 * This function is pure: it logs nothing and keeps nothing, it never throws whatever it is given (a Proxy with a throwing trap
 * included), and a thrown error is never rethrown or stored, since its text can quote what was parsed.
 *
 * The shape of the message is checked strictly, because it comes over a process boundary:
 *  - the value is `null`, or a plain object (no prototype, or one whose own prototype is none: `Object.prototype` of any realm, so it
 *    does not matter which realm Electron builds the message in) with exactly the own data properties `keyId` and `pem`, both
 *    strings. A third field is refused, not ignored (a non-enumerable one too), so a change to the protocol is noticed here rather
 *    than passed over; a getter is refused, so reading the message cannot run code.
 *  - the key ID is trimmed (surrounding spaces and line breaks are dropped and the trimmed text is what the feed uses and the
 *    result carries) and must then have the form of a Kalshi key ID, the same test main applies to the typed full-access key ID
 *    (`isPlausibleKeyId`: letters, digits and hyphens, 8 to 64 characters, not starting with a hyphen). Nothing else gets into the
 *    `KALSHI-ACCESS-KEY` request header, so no control character, space, line break or non-ASCII character can reach it.
 *  - the PEM is not trimmed or inspected: what `loadSigner` and `createPublicKey` cannot read is `unusable`. A key that loads but
 *    does not work is `unusable` too: a fixed probe text is signed with the signer and verified with the derived public key, so a
 *    PEM holding the public half of one key and the private half of another is refused here rather than failing at Kalshi.
 */
import { constants, createPublicKey, createVerify, verify, type KeyObject } from 'node:crypto';
import { isPlausibleKeyId } from '@improvedbroccoli/kalshi-keys';
import { loadSigner, type Signer } from '@improvedbroccoli/kalshi-sign';

export interface ReadKey {
  readonly signer: Signer;
  readonly keyId: string;
}

export type ReadKeyResult =
  /** A usable read key. */
  | { ok: true; key: ReadKey; publicKey: KeyObject }
  /** Main says there is no read key (removed, or none set up). */
  | { ok: true; key: null; publicKey: null }
  /** `malformed`: the message's shape is wrong. `unusable`: the shape is right and the key cannot be loaded or does not work. */
  | { ok: false; problem: 'malformed' | 'unusable' };

/** Fixed phrases for the core's log, one per problem. They never contain the key, its ID or the error's text. */
export const READ_KEY_PROBLEM_TEXT: Readonly<Record<'malformed' | 'unusable', string>> = {
  malformed: 'the read key from main has the wrong shape; the live feed has no key',
  unusable: 'the read key from main cannot be loaded; the live feed has no key',
};

/** What the probe signs. Any fixed text will do; it is not a request and holds nothing secret. */
const PROBE_TEXT = 'improvedbroccoli read key probe';

/** The two strings of a `{ keyId, pem }` object, or null if it is not exactly that. Reads data properties only (may throw on an exotic object; the caller catches). */
function readFields(value: unknown): { keyId: string; pem: string } | null {
  if (typeof value !== 'object' || value === null) return null;
  const proto: unknown = Object.getPrototypeOf(value);
  // A plain object: no prototype, or a prototype that has none itself (`Object.prototype`, of this realm or another). An array, a Map or a class instance has a longer chain.
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return null;
  if (Object.getOwnPropertySymbols(value).length > 0) return null;
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== 2 || !names.includes('keyId') || !names.includes('pem')) return null;
  const keyId = Object.getOwnPropertyDescriptor(value, 'keyId');
  const pem = Object.getOwnPropertyDescriptor(value, 'pem');
  if (!keyId || !pem || !('value' in keyId) || !('value' in pem)) return null; // a getter or a setter
  if (typeof keyId.value !== 'string' || typeof pem.value !== 'string') return null;
  return { keyId: keyId.value, pem: pem.value };
}

/** Loads the PEM and proves it works: the signer's signature of the probe text must verify with the derived public key. Any throw or mismatch is `unusable`. */
function loadKey(pem: string, keyId: string): ReadKeyResult {
  try {
    const signer = loadSigner(pem); // the private key stays inside the signer's closure
    const publicKey = createPublicKey(pem); // derived from the private key
    const signature = Buffer.from(signer.sign(PROBE_TEXT), 'base64');
    const proven =
      signer.kind === 'rsa'
        ? createVerify('sha256')
            .update(PROBE_TEXT)
            .verify({ key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, signature)
        : verify(null, Buffer.from(PROBE_TEXT, 'utf8'), publicKey, signature);
    if (!proven) return { ok: false, problem: 'unusable' };
    return { ok: true, key: { signer, keyId }, publicKey };
  } catch {
    return { ok: false, problem: 'unusable' }; // the error is dropped: its text can quote the PEM
  }
}

/** Reads the `read` field of a `keys` message. Pure: logs nothing, keeps nothing, never throws. */
export function loadReadKey(read: unknown): ReadKeyResult {
  try {
    if (read === null) return { ok: true, key: null, publicKey: null };
    const fields = readFields(read);
    if (!fields) return { ok: false, problem: 'malformed' };
    const keyId = fields.keyId.trim();
    if (!isPlausibleKeyId(keyId)) return { ok: false, problem: 'malformed' };
    return loadKey(fields.pem, keyId);
  } catch {
    return { ok: false, problem: 'malformed' }; // an exotic input (a Proxy with a throwing trap): the error is dropped
  }
}
