/**
 * A SYNTHETIC fake of Kalshi's key endpoints, in memory, shaped like the real ones (checked against docs.kalshi.com on 2026-11-07):
 * `GET /api_keys`, `POST /api_keys/generate` and `DELETE /api_keys/{id}`. It holds what the key setup needs: the owner's one-off
 * full-access key, registered with `addKey`, and the read keys the setup generates, lists and deletes.
 *
 * It is strict where the real service is: every request's signature is checked against the public key of the key named in the header
 * (Ed25519 or RSA-PSS, over `timestamp + METHOD + path`), the timestamp must be fresh, and scopes are enforced (listing needs `read`;
 * generating and deleting need `write`; `write` needs `read`). It generates real Ed25519 key pairs. Nothing here is Kalshi data.
 */
import { constants, createPublicKey, generateKeyPairSync, randomUUID, verify, type KeyObject } from 'node:crypto';
import type { FetchLike } from './signed-request';

export interface SyntheticKey {
  keyId: string;
  name: string;
  scopes: string[];
  keyType: 'ed25519' | 'rsa';
  publicKey: KeyObject;
}

export interface SyntheticKeysOptions {
  /** Milliseconds. Injectable for tests. */
  now?: () => number;
  /** Unix seconds, or null for an account that never attested. Default: a week from now. */
  attestationExpiresAt?: number | null;
  /** The path prefix signed requests carry. Default `/trade-api/v2`. */
  pathPrefix?: string;
}

export class SyntheticKeysApi {
  private readonly keys = new Map<string, SyntheticKey>();
  private readonly now: () => number;
  private readonly prefix: string;
  attestationExpiresAt: number | null;
  /** Every request seen: method, path and the status it got. */
  readonly calls: { method: string; path: string; status: number; keyId: string | null; body?: unknown }[] = [];
  /** Make the next call(s) fail with this status (and optional machine code), whatever they are. */
  private failures: { status: number; code?: string }[] = [];

  constructor(opts: SyntheticKeysOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.prefix = opts.pathPrefix ?? '/trade-api/v2';
    this.attestationExpiresAt = opts.attestationExpiresAt === undefined ? Math.floor(this.now() / 1000) + 7 * 86_400 : opts.attestationExpiresAt;
  }

  /** Registers a key the way Kalshi's website would: the owner's full-access key. */
  addKey(k: { keyId: string; publicKeyPem: string; scopes: string[]; name?: string }): void {
    const publicKey = createPublicKey(k.publicKeyPem);
    this.keys.set(k.keyId, {
      keyId: k.keyId,
      name: k.name ?? 'website key',
      scopes: [...k.scopes],
      keyType: publicKey.asymmetricKeyType === 'rsa' ? 'rsa' : 'ed25519',
      publicKey,
    });
  }

  get keyIds(): string[] {
    return [...this.keys.keys()];
  }

  scopesOf(keyId: string): string[] | undefined {
    return this.keys.get(keyId)?.scopes;
  }

  nameOf(keyId: string): string | undefined {
    return this.keys.get(keyId)?.name;
  }

  failNext(status: number, code?: string, times = 1): void {
    for (let i = 0; i < times; i++) this.failures.push({ status, code });
  }

  readonly fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname;
    const method = init.method;
    const keyId = init.headers['KALSHI-ACCESS-KEY'] ?? null;
    let requestBody: unknown;
    try {
      requestBody = init.body === undefined ? undefined : JSON.parse(init.body);
    } catch {
      requestBody = undefined;
    }
    const answer = (status: number, body?: unknown) => {
      this.calls.push({ method, path, status, keyId, ...(requestBody === undefined ? {} : { body: requestBody }) });
      const text = body === undefined ? '' : JSON.stringify(body);
      return { status, ok: status >= 200 && status < 300, text: async () => text };
    };
    const error = (status: number, code: string, message: string) => answer(status, { error: { code, message } });

    const injected = this.failures.shift();
    if (injected) return error(injected.status, injected.code ?? 'internal_error', 'injected failure');

    // Authenticate: the key must exist, the timestamp be fresh, and the signature verify for this method and path.
    const key = keyId ? this.keys.get(keyId) : undefined;
    const timestamp = init.headers['KALSHI-ACCESS-TIMESTAMP'];
    const signature = init.headers['KALSHI-ACCESS-SIGNATURE'];
    if (!key || !timestamp || !signature) return error(401, 'authentication_error', 'unknown key');
    if (Math.abs(this.now() - Number(timestamp)) > 5 * 60_000) return error(401, 'authentication_error', 'stale timestamp');
    const signed = Buffer.from(timestamp + method + path);
    const sig = Buffer.from(signature, 'base64');
    const ok =
      key.keyType === 'ed25519'
        ? verify(null, signed, key.publicKey, sig)
        : verify('sha256', signed, { key: key.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig);
    if (!ok) return error(401, 'authentication_error', 'bad signature');

    const route = path.startsWith(this.prefix) ? path.slice(this.prefix.length) : path;
    // Kalshi refuses a POST or PUT sent without a JSON body's content type, though its docs mark some bodies optional (400
    // `invalid_content_type` in a check of 2026-11-18).
    if ((method === 'POST' || method === 'PUT') && init.headers['Content-Type'] !== 'application/json') {
      return error(400, 'invalid_content_type', 'a JSON body is required');
    }
    return this.dispatch({ method, route, key, body: requestBody, answer, error });
  };

  private dispatch(c: {
    method: string;
    route: string;
    key: SyntheticKey;
    body: unknown;
    answer: (status: number, body?: unknown) => ReturnType<FetchLike> extends Promise<infer R> ? R : never;
    error: (status: number, code: string, message: string) => ReturnType<FetchLike> extends Promise<infer R> ? R : never;
  }) {
    const { method, route, key, answer, error } = c;
    const canRead = key.scopes.includes('read');
    const canWrite = key.scopes.includes('write');
    const bodyObj = (typeof c.body === 'object' && c.body !== null ? c.body : {}) as Record<string, unknown>;

    if (method === 'GET' && route === '/api_keys') {
      if (!canRead) return error(403, 'insufficient_scope', 'read required');
      return answer(200, {
        api_keys: [...this.keys.values()].map((k) => ({ api_key_id: k.keyId, name: k.name, key_type: k.keyType, scopes: k.scopes })),
        ...(this.attestationExpiresAt === null ? {} : { api_key_region_expiration_ts: this.attestationExpiresAt }),
      });
    }
    if (method === 'POST' && route === '/api_keys/generate') {
      if (!canWrite) return error(403, 'insufficient_scope', 'write required');
      const body = bodyObj as { name?: unknown; key_type?: unknown; scopes?: unknown };
      if (c.body === undefined) return error(400, 'bad_request', 'not json');
      if (typeof body.name !== 'string' || body.name === '') return error(400, 'bad_request', 'name is required');
      const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === 'string') : ['read', 'write'];
      if (scopes.includes('write') && !scopes.includes('read')) return error(400, 'bad_request', 'write requires read');
      const wantRsa = body.key_type === 'rsa' || body.key_type === undefined;
      const pair = wantRsa ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ed25519');
      const id = randomUUID();
      this.keys.set(id, { keyId: id, name: body.name, scopes, keyType: wantRsa ? 'rsa' : 'ed25519', publicKey: pair.publicKey });
      const pem = pair.privateKey.export(wantRsa ? { type: 'pkcs1', format: 'pem' } : { type: 'pkcs8', format: 'pem' }).toString();
      return answer(201, { api_key_id: id, key_type: wantRsa ? 'rsa' : 'ed25519', private_key: pem });
    }
    const del = /^\/api_keys\/([^/]+)$/.exec(route);
    if (method === 'DELETE' && del) {
      if (!canWrite) return error(403, 'insufficient_scope', 'write required');
      const target = decodeURIComponent(del[1]!);
      if (!this.keys.delete(target)) return error(404, 'not_found', 'no such key');
      return answer(204);
    }

    return error(404, 'not_found', 'no such route');
  }
}
