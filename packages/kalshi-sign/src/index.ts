/**
 * Kalshi request signing.
 *
 * Signs `timestamp + METHOD + path` (path without the query string).
 * Ed25519 signs the text directly; RSA keys use RSA-PSS with SHA-256 (MGF1
 * with SHA-256, salt length equal to the digest length). The PEM header does
 * not say which kind a key is, so the type comes from the parsed key.
 *
 * Shared by main (key bootstrap) and the core (authenticated WebSocket).
 * Also where a signed request may go: `hosts.ts`, the address rule every sender uses.
 * Never logs, returns or stores key material.
 */
import { constants, createPrivateKey, sign, type KeyObject } from 'node:crypto';

export type KeyKind = 'ed25519' | 'rsa';

export interface Signer {
  readonly kind: KeyKind;
  /** Base64 signature of `text`. */
  sign(text: string): string;
}

export function loadSigner(pem: string): Signer {
  const key: KeyObject = createPrivateKey(pem);
  const type = key.asymmetricKeyType;
  if (type === 'ed25519') {
    return {
      kind: 'ed25519',
      sign: (text) => sign(null, Buffer.from(text, 'utf8'), key).toString('base64'),
    };
  }
  if (type === 'rsa') {
    return {
      kind: 'rsa',
      sign: (text) =>
        sign('sha256', Buffer.from(text, 'utf8'), {
          key,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        }).toString('base64'),
    };
  }
  throw new Error(`unsupported key type: ${String(type)}`);
}

export interface AuthHeaders {
  'KALSHI-ACCESS-KEY': string;
  'KALSHI-ACCESS-TIMESTAMP': string;
  'KALSHI-ACCESS-SIGNATURE': string;
}

/** `path` is the full URL path, e.g. `/trade-api/v2/api_keys`. Any query is stripped. */
export function authHeaders(
  signer: Signer,
  keyId: string,
  method: string,
  path: string,
  now = Date.now(),
): AuthHeaders {
  const timestamp = String(now);
  const pathOnly = path.split('?')[0] ?? path;
  return {
    'KALSHI-ACCESS-KEY': keyId,
    'KALSHI-ACCESS-TIMESTAMP': timestamp,
    'KALSHI-ACCESS-SIGNATURE': signer.sign(timestamp + method.toUpperCase() + pathOnly),
  };
}

/** Remove anything that looks like a secret or an identifier from text bound for output. */
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '<pem>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, '<blob>');
}

export {
  addressVerdict,
  environmentOfHost,
  FEED_SCHEMES,
  isLoopbackHost,
  KALSHI_BASE_URLS,
  KALSHI_FEED_URLS,
  REST_SCHEMES,
  type AddressSchemes,
  type AddressVerdict,
  type KalshiEnvironment,
  type KalshiHostEnvironment,
} from './hosts';
