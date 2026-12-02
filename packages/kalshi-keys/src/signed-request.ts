/**
 * One signed request to Kalshi, used by the key bootstrap in main (the one place main talks to Kalshi directly,
 * outside the core's adapters and rate limiter).
 *
 * It never returns or logs Kalshi's own error text: a failure is a `KeyApiError` carrying a fixed phrase, the status and,
 * for a 403, Kalshi's short machine code (`insufficient_scope`) if it looks like one.
 */
import { addressVerdict, authHeaders, REST_SCHEMES, type KalshiEnvironment, type Signer } from '@improvedbroccoli/kalshi-sign';

/** The part of `fetch` this uses. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'error' | 'follow' | 'manual' },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

export interface KalshiHttp {
  fetch: FetchLike;
  /** The environment the keys are for, with no default: the address must be on its Kalshi domain (or this PC, for a test's fake). */
  environment: KalshiEnvironment;
  /** `https://external-api.kalshi.com/trade-api/v2` (or this PC's address, for a test's fake). */
  baseUrl: string;
  /** Milliseconds. Injectable for tests. */
  now?: () => number;
  timeoutMs?: number;
}

export class KeyApiError extends Error {
  constructor(
    readonly status: number,
    /** A fixed phrase, safe to show. */
    readonly phrase: string,
    /** Kalshi's short error code (`insufficient_scope`...), only when it is a plain lowercase token. */
    readonly code?: string,
  ) {
    super(phrase);
    this.name = 'KeyApiError';
  }
}

function describe(status: number, code?: string): string {
  const suffix = code ? ` (${code})` : '';
  if (status === 401) return `Kalshi did not accept the key${suffix}`;
  if (status === 403) return `Kalshi refused: ${code ?? 'forbidden'}`;
  if (status === 404) return 'Kalshi does not know that key';
  if (status === 429) return 'Kalshi is rate limiting requests; try again shortly';
  if (status >= 500) return 'Kalshi had a server error';
  return `Kalshi refused the request (${status}${code ? `, ${code}` : ''})`;
}

/**
 * Pulls a plain machine code like `insufficient_scope` out of an error body, and nothing else from it. Up to 64 characters, so a long code
 * such as `subaccount_creation_requires_advanced_api_usage_level` (decision 50) comes through.
 */
function errorCode(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown } | string; code?: unknown };
    const candidate = typeof body.error === 'object' && body.error ? body.error.code : (body.code ?? undefined);
    return typeof candidate === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export interface SignedCall {
  signer: Signer;
  keyId: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path under the base URL, starting with `/`, e.g. `/api_keys`. */
  path: string;
  /**
   * Query parameters, sent in the URL (in the order given) and never signed: Kalshi signs the request path without its query
   * (docs/kalshi-facts.md, "Signing uses the request path without query parameters"). A `path` carries no `?` or `#`, so a query
   * can only come through here.
   */
  query?: Readonly<Record<string, string>>;
  body?: unknown;
  /**
   * Abandons the call when it aborts, as well as at the timeout. One already aborted when the call is made fails before anything is
   * signed or sent; one that aborts during the request ends as a network failure does.
   */
  signal?: AbortSignal;
}

/**
 * Makes the call. Resolves to the parsed JSON body (undefined for an empty one); throws `KeyApiError` on any failure.
 *
 * Before anything is signed, the address must be one the keys' environment may use: `https:` on its own Kalshi domain, or `http:` on
 * this PC for a test's fake, with no user name, password, query or fragment (`addressVerdict` in `@improvedbroccoli/kalshi-sign`, the rule
 * the core's client and live feed use too); the environment must be `production` (checked here, not only by the type); and
 * the route must start with `/` and hold no `?` or `#`. Otherwise it fails with a fixed phrase that names no address, and nothing is signed or sent.
 */
export async function signedCall(http: KalshiHttp, call: SignedCall): Promise<unknown> {
  const baseUrl = http.baseUrl; // read once, so the address checked is the address sent
  if (http.environment !== 'production') {
    throw new KeyApiError(0, 'the Kalshi address is not one this environment may use');
  }
  if (addressVerdict(baseUrl, http.environment, REST_SCHEMES) !== 'taken') {
    throw new KeyApiError(0, 'the Kalshi address is not one this environment may use');
  }
  if (!call.path.startsWith('/')) throw new KeyApiError(0, 'a Kalshi route starts with /');
  if (call.path.includes('?') || call.path.includes('#')) throw new KeyApiError(0, 'a Kalshi route carries no query or fragment');
  if (call.signal?.aborted) throw new KeyApiError(0, 'the call was abandoned before it was sent');
  const base = new URL(baseUrl);
  const signedPath = `${base.pathname.replace(/\/$/, '')}${call.path}`; // the path alone: never the query
  const search = call.query === undefined ? '' : new URLSearchParams(Object.entries(call.query)).toString();
  const url = `${baseUrl}${call.path}${search === '' ? '' : `?${search}`}`;
  const headers: Record<string, string> = {
    ...authHeaders(call.signer, call.keyId, call.method, signedPath, (http.now ?? Date.now)()),
    Accept: 'application/json',
  };
  let body: string | undefined;
  if (call.body !== undefined) {
    body = JSON.stringify(call.body);
    headers['Content-Type'] = 'application/json';
  }
  const timeout = AbortSignal.timeout(http.timeoutMs ?? 15_000);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await http.fetch(url, {
      method: call.method,
      headers,
      body,
      signal: call.signal ? AbortSignal.any([timeout, call.signal]) : timeout,
      // A redirect would carry the signed headers (and a 307/308 the body) to another address: never follow one.
      redirect: 'error',
    });
  } catch {
    throw new KeyApiError(0, 'could not reach Kalshi');
  }
  if (res.status >= 300 && res.status < 400) throw new KeyApiError(res.status, 'Kalshi answered with a redirect, which improvedbroccoli does not follow');
  let text = '';
  try {
    text = await res.text();
  } catch {
    if (!res.ok) throw new KeyApiError(res.status, describe(res.status));
    throw new KeyApiError(res.status, 'Kalshi sent an unreadable answer');
  }
  if (!res.ok) {
    const code = errorCode(text);
    throw new KeyApiError(res.status, describe(res.status, code), code);
  }
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new KeyApiError(res.status, 'Kalshi sent an unreadable answer');
  }
}
