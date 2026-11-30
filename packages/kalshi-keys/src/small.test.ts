import { generateKeyPairSync } from 'node:crypto';
import { authHeaders, loadSigner, type KalshiEnvironment, type Signer } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { attestationLevel, canMove, canTrade, capabilityLabel, capabilityOf, shouldNotify } from './capability';
import { fingerprintOf, isPlausibleKeyId, parseApiKeys, parseGenerated } from './parse';
import { KeyApiError, signedCall, type FetchLike } from './signed-request';
import { SyntheticKeysApi } from './synthetic-keys-api';
import { newFullAccessKey, NOW, NOW_MS } from './test-helpers';
import type { KeysMetadata } from './types';

const meta = (read?: string[], trading?: string[]): KeysMetadata => ({
  version: 1,
  ...(read ? { read: { scopes: read, keyType: 'ed25519' as const, createdAt: 1, fingerprint: 'abcd' } } : {}),
  ...(trading ? { trading: { scopes: trading, keyType: 'ed25519' as const, createdAt: 1, fingerprint: 'efgh' } } : {}),
});

describe('capability', () => {
  it('follows the table', () => {
    expect(capabilityOf(meta())).toBe('public');
    expect(capabilityOf(meta(['read']))).toBe('read-only');
    expect(capabilityOf(meta(['read'], ['write::trade']))).toBe('trading');
  });

  it('does not allow a trading key without a read key, or a trading key that cannot trade', () => {
    expect(capabilityOf(meta(undefined, ['write::trade']))).toBe('public');
    expect(capabilityOf(meta(['read'], ['write::transfer']))).toBe('read-only');
    expect(capabilityOf(meta(['read'], ['read']))).toBe('read-only');
    expect(capabilityOf(meta(['read'], []))).toBe('read-only');
    expect(capabilityOf(meta(['write::trade'], ['write::trade']))).toBe('public'); // a "read" key without the read scope
  });

  it('uses the money key (write::trade and write::transfer) as a trading key, and the old trade-only key still', () => {
    expect(capabilityOf(meta(['read'], ['write::trade', 'write::transfer']))).toBe('trading');
    expect(capabilityOf(meta(['read'], ['write::transfer', 'write::trade']))).toBe('trading'); // the order of the list doesn't matter
    expect(capabilityOf(meta(['read'], ['write::trade']))).toBe('trading'); // made before the rotation: orders work, funding is off
    expect(capabilityOf(meta(['read'], ['write::trade', 'write::transfer', 'read']))).toBe('trading');
  });

  it('does not use a trading key that can do more than trade and transfer, so a bug can never do more (fails closed)', () => {
    expect(capabilityOf(meta(['read'], ['write::trade', 'write::some_new_scope']))).toBe('read-only');
    expect(capabilityOf(meta(['read'], ['write::trade', 'write::transfer', 'write::fcm_risk']))).toBe('read-only');
    expect(capabilityOf(meta(['read'], ['write::trade', 'write']))).toBe('read-only'); // the broad write stays read-only
    expect(capabilityOf(meta(['read'], ['write::trade', 'write::transfer', 'write']))).toBe('read-only');
    expect(capabilityOf(meta(['read'], ['write']))).toBe('read-only');
    expect(capabilityOf(meta(['read'], ['write::trade', 'read']))).toBe('trading');
  });

  it('can move cash only with write::trade and write::transfer together, and nothing outside the money-key scopes; anything unknown is false', () => {
    expect(canMove(['write::trade', 'write::transfer'])).toBe(true);
    expect(canMove(['write::transfer', 'write::trade', 'read'])).toBe(true);
    expect(canMove(['write::trade'])).toBe(false); // the old trade-only key
    expect(canMove(['write::transfer'])).toBe(false); // can't trade, so not a usable trading key at all
    expect(canMove(['write::trade', 'write::transfer', 'write'])).toBe(false);
    expect(canMove(['write::trade', 'write::transfer', 'write::some_new_scope'])).toBe(false);
    expect(canMove(['write'])).toBe(false);
    expect(canMove([])).toBe(false);
    expect(canMove(undefined)).toBe(false);
    expect(canMove(null)).toBe(false);
    expect(canMove('write::trade,write::transfer' as unknown as string[])).toBe(false); // not a list
    expect(canTrade(['write::trade'])).toBe(true);
    expect(canTrade(['write::transfer'])).toBe(false);
    expect(canTrade(undefined as unknown as string[])).toBe(false);
  });

  it('is "unavailable" whenever keys cannot be read, whatever the metadata says', () => {
    expect(capabilityOf(meta(['read'], ['write::trade']), true)).toBe('unavailable');
  });

  it('has a label for each state', () => {
    expect(['public', 'read-only', 'trading', 'unavailable'].map((c) => capabilityLabel(c as never))).toEqual([
      'PUBLIC DATA ONLY',
      'READ-ONLY',
      'TRADING',
      'KEYS UNAVAILABLE',
    ]);
  });
});

describe('attestation', () => {
  const day = 86_400;
  it('is unknown without an expiry, ok beyond 3 days, a warning within 3 days, expired at and after the time', () => {
    expect(attestationLevel(null, NOW)).toBe('unknown');
    expect(attestationLevel(NOW + 3 * day + 1, NOW)).toBe('ok');
    expect(attestationLevel(NOW + 3 * day, NOW)).toBe('warn');
    expect(attestationLevel(NOW + 1, NOW)).toBe('warn');
    expect(attestationLevel(NOW, NOW)).toBe('expired');
    expect(attestationLevel(NOW - 5, NOW)).toBe('expired');
  });

  it('notifies at the first warning, then at most every 12 hours, and at once when it becomes expired', () => {
    const base = { lastAt: null, lastLevel: null, now: NOW } as const;
    expect(shouldNotify({ ...base, level: 'ok' })).toBe(false);
    expect(shouldNotify({ ...base, level: 'unknown' })).toBe(false);
    expect(shouldNotify({ ...base, level: 'warn' })).toBe(true);
    expect(shouldNotify({ level: 'warn', lastAt: NOW - 3600, lastLevel: 'warn', now: NOW })).toBe(false);
    expect(shouldNotify({ level: 'warn', lastAt: NOW - 12 * 3600, lastLevel: 'warn', now: NOW })).toBe(true);
    expect(shouldNotify({ level: 'expired', lastAt: NOW - 60, lastLevel: 'warn', now: NOW })).toBe(true);
    expect(shouldNotify({ level: 'expired', lastAt: NOW - 60, lastLevel: 'expired', now: NOW })).toBe(false);
  });
});

describe('parsing what Kalshi sends', () => {
  it('reads the key list and the attestation date', () => {
    const r = parseApiKeys({
      api_keys: [
        { api_key_id: 'abc-1234-xyz', name: 'k', key_type: 'ed25519', scopes: ['read'], subaccount: null },
        { api_key_id: 'abc-5678-xyz', name: 'j', scopes: ['read', 'write'], subaccount: 3, extra: 'ignored' },
        { api_key_id: '', scopes: [] },
        { scopes: ['read'] },
        'junk',
      ],
      api_key_region_expiration_ts: 1_800_000_000,
    });
    expect(r.keys).toEqual([
      { apiKeyId: 'abc-1234-xyz', name: 'k', keyType: 'ed25519', scopes: ['read'], subaccount: null },
      { apiKeyId: 'abc-5678-xyz', name: 'j', keyType: null, scopes: ['read', 'write'], subaccount: 3 },
    ]);
    expect(r.attestationExpiresAt).toBe(1_800_000_000);
  });

  it('treats an absent, null or odd attestation date as "no date", and flags only the odd ones', () => {
    for (const ts of [undefined, null, 'soon', 0, -5, 1.5]) expect(parseApiKeys({ api_keys: [], api_key_region_expiration_ts: ts }).attestationExpiresAt).toBeNull();
    for (const ts of [undefined, null]) expect(parseApiKeys({ api_keys: [], api_key_region_expiration_ts: ts }).attestationMalformed).toBe(false);
    for (const ts of ['soon', 0, -5, 1.5, '2026-12-01T00:00:00Z']) expect(parseApiKeys({ api_keys: [], api_key_region_expiration_ts: ts }).attestationMalformed).toBe(true);
    expect(parseApiKeys({ api_keys: [], api_key_region_expiration_ts: 1_800_000_000 }).attestationMalformed).toBe(false);
  });

  it('refuses a body that is not a key list', () => {
    for (const b of [null, 5, 'x', {}, { api_keys: 'no' }, []]) expect(() => parseApiKeys(b)).toThrow(TypeError);
  });

  it('reads a generated key, and refuses a response without the key or its ID', () => {
    expect(parseGenerated({ api_key_id: 'id-12345678', private_key: 'PEM', key_type: 'ed25519', warning: null })).toEqual({ keyId: 'id-12345678', pem: 'PEM', keyType: 'ed25519' });
    for (const b of [{}, { api_key_id: 'x' }, { private_key: 'p' }, { api_key_id: '', private_key: 'p' }, null]) expect(() => parseGenerated(b)).toThrow(TypeError);
  });

  it('recognises the shape of a key ID, and takes the last 4 characters as its fingerprint', () => {
    expect(isPlausibleKeyId('123e4567-e89b-12d3-a456-426614174000')).toBe(true);
    for (const bad of ['', 'abc', 'has space in it', 'a/b', '-leading-dash-12345', 'x'.repeat(65), 'ünïcode-key-12345']) expect(isPlausibleKeyId(bad)).toBe(false);
    expect(fingerprintOf('123e4567-e89b-12d3-a456-426614174000')).toBe('4000');
  });
});

describe('signedCall', () => {
  const BASE = 'https://external-api.kalshi.com/trade-api/v2';
  const key = generateKeyPairSync('ed25519');
  const pem = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const signer = loadSigner(pem);
  const reply = (status: number, text: string): FetchLike => async () => ({ status, ok: status >= 200 && status < 300, text: async () => text });

  it('signs the full path (base path plus route, no query) with a fresh timestamp', async () => {
    let seen: { url: string; headers: Record<string, string>; body?: string } | undefined;
    const fetch: FetchLike = async (url, init) => {
      seen = { url, headers: init.headers, body: init.body };
      return { status: 200, ok: true, text: async () => '{"ok":true}' };
    };
    await signedCall({ fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, { signer, keyId: 'key-id-0001', method: 'POST', path: '/api_keys/generate', body: { name: 'n' } });
    expect(seen!.url).toBe(`${BASE}/api_keys/generate`);
    expect(seen!.headers['KALSHI-ACCESS-TIMESTAMP']).toBe(String(NOW_MS));
    // Ed25519 signatures are deterministic, so the same text gives the same signature.
    expect(seen!.headers['KALSHI-ACCESS-SIGNATURE']).toBe(authHeaders(signer, 'key-id-0001', 'POST', '/trade-api/v2/api_keys/generate', NOW_MS)['KALSHI-ACCESS-SIGNATURE']);
    expect(seen!.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(seen!.body!)).toEqual({ name: 'n' });
  });

  it('never follows a redirect, and treats any 3xx answer as a failure with a fixed phrase', async () => {
    let seenRedirect: string | undefined;
    const fetch: FetchLike = async (_url, init) => {
      seenRedirect = init.redirect;
      return { status: 307, ok: false, text: async () => '<a href="https://evil.example/steal">moved</a>' };
    };
    const err = await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch }, { signer, keyId: 'k', method: 'POST', path: '/api_keys/generate', body: {} }).catch((e: unknown) => e as KeyApiError);
    expect(seenRedirect).toBe('error');
    expect((err as KeyApiError).phrase).toBe('Kalshi answered with a redirect, which improvedbroccoli does not follow');
    expect((err as KeyApiError).message).not.toContain('evil.example');
    // A "successful" 3xx that somehow arrives as ok is refused too.
    const odd: FetchLike = async () => ({ status: 302, ok: true, text: async () => '{}' });
    expect(((await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch: odd }, { signer, keyId: 'k', method: 'GET', path: '/x' }).catch((e: unknown) => e)) as KeyApiError).status).toBe(302);
  });

  it('returns the parsed body, and undefined for an empty one (204)', async () => {
    const h = { environment: 'production' as const, baseUrl: BASE };
    expect(await signedCall({ ...h, fetch: reply(200, '{"a":1}') }, { signer, keyId: 'k', method: 'GET', path: '/x' })).toEqual({ a: 1 });
    expect(await signedCall({ ...h, fetch: reply(204, '') }, { signer, keyId: 'k', method: 'DELETE', path: '/x' })).toBeUndefined();
  });

  it("fails with a fixed phrase and never with Kalshi's own text", async () => {
    const attempt = async (status: number, body: string) => {
      try {
        await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch: reply(status, body) }, { signer, keyId: 'k', method: 'GET', path: '/x' });
      } catch (e) {
        expect(e).toBeInstanceOf(KeyApiError);
        return e as KeyApiError;
      }
      throw new Error('expected a failure');
    };
    const e1 = await attempt(403, '{"error":{"code":"insufficient_scope","message":"write required: your key is abc-SECRET-123"}}');
    expect(e1.phrase).toBe('Kalshi refused: insufficient_scope');
    expect(e1.message).not.toContain('SECRET');
    expect((await attempt(401, 'plain text SECRET')).phrase).toBe('Kalshi did not accept the key');
    expect((await attempt(403, '{"error":{"code":"A SENTENCE WITH SECRET"}}')).phrase).toBe('Kalshi refused: forbidden');
    expect((await attempt(404, '')).phrase).toBe('Kalshi does not know that key');
    expect((await attempt(429, '')).phrase).toBe('Kalshi is rate limiting requests; try again shortly');
    expect((await attempt(503, '<html>SECRET</html>')).phrase).toBe('Kalshi had a server error');
    expect((await attempt(418, '')).phrase).toBe('Kalshi refused the request (418)');
    expect((await attempt(400, '{"code":"invalid_content_type","message":"SECRET"}')).phrase).toBe('Kalshi refused the request (400, invalid_content_type)');
    expect((await attempt(400, '{"error":{"code":"Not A Token SECRET"}}')).phrase).toBe('Kalshi refused the request (400)');
    expect((await attempt(200, 'not json SECRET')).phrase).toBe('Kalshi sent an unreadable answer');
  });

  it('refuses, before signing or sending, an address the keys\' environment may not use, and a route that does not start with /', async () => {
    let signed = 0;
    let sent = 0;
    const counting: Signer = { kind: signer.kind, sign: (t: string) => ((signed += 1), signer.sign(t)) };
    const fetch: FetchLike = async () => ((sent += 1), { status: 200, ok: true, text: async () => '{}' });
    const call = { signer: counting, keyId: 'k', method: 'GET' as const, path: '/api_keys' };
    const refused: [KalshiEnvironment, string][] = [
      ['demo' as unknown as KalshiEnvironment, BASE], // demo keys: refused whatever the address
      ['demo' as unknown as KalshiEnvironment, 'https://external-api.demo.kalshi.co/trade-api/v2'],
      ['production', 'https://external-api.demo.kalshi.co/trade-api/v2'],
      ['production', 'https://kalshi.com.cn/trade-api/v2'],
      ['production', 'https://external-api.kalshi.com.evil.example/trade-api/v2'],
      ['production', 'https://external-api.kalshi.com@evil.example/trade-api/v2'],
      ['production', 'http://external-api.kalshi.com/trade-api/v2'],
      ['production', 'https://u:pw@external-api.kalshi.com/trade-api/v2'],
      ['production', `${BASE}?`],
      ['production', 'https://127.0.0.1/trade-api/v2'],
      ['production', 'not an address'],
      // No environment, or one that is neither: refused, never guessed, whatever the address (this PC's included).
      [undefined as unknown as KalshiEnvironment, BASE],
      [undefined as unknown as KalshiEnvironment, 'http://127.0.0.1:9/trade-api/v2'],
      ['staging' as unknown as KalshiEnvironment, 'http://127.0.0.1:9/trade-api/v2'],
    ];
    for (const [environment, baseUrl] of refused) {
      const err = await signedCall({ environment, baseUrl, fetch }, call).catch((e: unknown) => e);
      expect(err, `${environment} ${baseUrl}`).toBeInstanceOf(KeyApiError);
      expect((err as KeyApiError).phrase, `${environment} ${baseUrl}`).toBe('the Kalshi address is not one this environment may use');
      expect((err as KeyApiError).status).toBe(0);
    }
    for (const path of ['api_keys', '@evil.example/x', '']) {
      const err = await signedCall({ environment: 'production', baseUrl: BASE, fetch }, { ...call, path }).catch((e: unknown) => e);
      expect((err as KeyApiError).phrase, path).toBe('a Kalshi route starts with /');
    }
    expect(signed).toBe(0);
    expect(sent).toBe(0);
    // Production's address, and this PC's for a test's fake, are taken.
    await signedCall({ environment: 'production', baseUrl: BASE, fetch }, call);
    await signedCall({ environment: 'production', baseUrl: 'http://127.0.0.1:9/trade-api/v2', fetch }, call);
    expect(sent).toBe(2);
  });

  it('reports a network failure, and an unreadable body, without the underlying message', async () => {
    const down: FetchLike = async () => {
      throw new TypeError('fetch failed: connect ECONNREFUSED 203.0.113.9:443');
    };
    const err = await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch: down }, { signer, keyId: 'k', method: 'GET', path: '/x' }).catch((e: unknown) => e as KeyApiError);
    expect((err as KeyApiError).phrase).toBe('could not reach Kalshi');
    expect((err as KeyApiError).message).not.toContain('203.0.113.9');
    const broken: FetchLike = async () => ({ status: 200, ok: true, text: async () => Promise.reject(new Error('reset')) });
    const err2 = await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch: broken }, { signer, keyId: 'k', method: 'GET', path: '/x' }).catch((e: unknown) => e as KeyApiError);
    expect((err2 as KeyApiError).phrase).toBe('Kalshi sent an unreadable answer');
  });

  it('signs a PUT with method PUT over the full signed path, and sends no body and no Content-Type when it has none', async () => {
    let seen: { url: string; method: string; headers: Record<string, string>; body?: string } | undefined;
    const fetch: FetchLike = async (url, init) => {
      seen = { url, method: init.method, headers: init.headers, body: init.body };
      return { status: 200, ok: true, text: async () => '' };
    };
    const out = await signedCall({ fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, { signer, keyId: 'key-id-0001', method: 'PUT', path: '/portfolio/order_groups/g%201/trigger' });
    expect(out).toBeUndefined();
    expect(seen!.method).toBe('PUT');
    expect(seen!.url).toBe(`${BASE}/portfolio/order_groups/g%201/trigger`);
    expect(seen!.body).toBeUndefined();
    expect(Object.keys(seen!.headers).map((h) => h.toLowerCase())).not.toContain('content-type');
    expect(seen!.headers['KALSHI-ACCESS-SIGNATURE']).toBe(authHeaders(signer, 'key-id-0001', 'PUT', '/trade-api/v2/portfolio/order_groups/g%201/trigger', NOW_MS)['KALSHI-ACCESS-SIGNATURE']);
    expect(seen!.headers['KALSHI-ACCESS-SIGNATURE']).not.toBe(authHeaders(signer, 'key-id-0001', 'POST', '/trade-api/v2/portfolio/order_groups/g%201/trigger', NOW_MS)['KALSHI-ACCESS-SIGNATURE']);
  });

  it('sends a query in the URL in the order given, and never signs it', async () => {
    const texts: string[] = [];
    const spy: Signer = { kind: signer.kind, sign: (t: string) => (texts.push(t), signer.sign(t)) };
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const fetch: FetchLike = async (url, init) => {
      seen = { url, headers: init.headers };
      return { status: 200, ok: true, text: async () => '{}' };
    };
    const http = { fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS };
    await signedCall(http, { signer: spy, keyId: 'key-id-0001', method: 'PUT', path: '/portfolio/order_groups/g1/trigger', query: { exchange_index: '2', b: 'x y&z' }, body: {} });
    expect(seen!.url).toBe(`${BASE}/portfolio/order_groups/g1/trigger?exchange_index=2&b=x+y%26z`);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toBe(`${NOW_MS}PUT/trade-api/v2/portfolio/order_groups/g1/trigger`); // the path alone: no query in what is signed
    expect(seen!.headers['KALSHI-ACCESS-SIGNATURE']).toBe(authHeaders(signer, 'key-id-0001', 'PUT', '/trade-api/v2/portfolio/order_groups/g1/trigger', NOW_MS)['KALSHI-ACCESS-SIGNATURE']);
    // An empty query adds no `?`.
    await signedCall(http, { signer, keyId: 'k', method: 'GET', path: '/x', query: {} });
    expect(seen!.url).toBe(`${BASE}/x`);
  });

  it('refuses a path holding ? or #, before signing or sending anything', async () => {
    let signed = 0;
    let sent = 0;
    const counting: Signer = { kind: signer.kind, sign: (t: string) => ((signed += 1), signer.sign(t)) };
    const fetch: FetchLike = async () => ((sent += 1), { status: 200, ok: true, text: async () => '{}' });
    for (const path of ['/x?exchange_index=1', '/x?', '/x#frag', '/a?b#c']) {
      const err = await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch }, { signer: counting, keyId: 'k', method: 'GET', path, query: { a: '1' } }).catch((e: unknown) => e);
      expect(err, path).toBeInstanceOf(KeyApiError);
      expect((err as KeyApiError).phrase, path).toBe('a Kalshi route carries no query or fragment');
    }
    expect(signed).toBe(0);
    expect(sent).toBe(0);
  });

  it('sends nothing, and signs nothing, for a signal that is already aborted', async () => {
    let signed = 0;
    let sent = 0;
    const counting: Signer = { kind: signer.kind, sign: (t: string) => ((signed += 1), signer.sign(t)) };
    const fetch: FetchLike = async () => ((sent += 1), { status: 200, ok: true, text: async () => '{}' });
    const controller = new AbortController();
    controller.abort();
    const err = await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch }, { signer: counting, keyId: 'k', method: 'PUT', path: '/x', signal: controller.signal }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyApiError);
    expect((err as KeyApiError).status).toBe(0);
    expect((err as KeyApiError).phrase).toBe('the call was abandoned before it was sent');
    expect(signed).toBe(0);
    expect(sent).toBe(0);
  });

  it('abandons a call whose signal aborts during the fetch, as a network failure', async () => {
    const controller = new AbortController();
    const seen: { signal?: AbortSignal; abortedAtStart?: boolean } = {};
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        seen.signal = init.signal;
        seen.abortedAtStart = init.signal?.aborted;
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted at 203.0.113.9', 'AbortError')));
      });
    const pending = signedCall({ environment: 'production' as const, baseUrl: BASE, fetch }, { signer, keyId: 'k', method: 'PUT', path: '/x', signal: controller.signal }).catch((e: unknown) => e);
    await Promise.resolve();
    expect(seen.abortedAtStart).toBe(false);
    controller.abort();
    const err = await pending;
    expect(seen.signal!.aborted).toBe(true);
    expect(err).toBeInstanceOf(KeyApiError);
    expect((err as KeyApiError).status).toBe(0);
    expect((err as KeyApiError).phrase).toBe('could not reach Kalshi');
    expect((err as KeyApiError).message).not.toContain('203.0.113.9');
  });

  it('still times out when a signal is given', async () => {
    const controller = new AbortController();
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('timed out')));
      });
    const err = await signedCall({ environment: 'production' as const, baseUrl: BASE, fetch, timeoutMs: 20 }, { signer, keyId: 'k', method: 'PUT', path: '/x', signal: controller.signal }).catch((e: unknown) => e);
    expect(controller.signal.aborted).toBe(false); // the caller's own signal did not abort: the timeout did
    expect(err).toBeInstanceOf(KeyApiError);
    expect((err as KeyApiError).phrase).toBe('could not reach Kalshi');
  });
});

describe('the synthetic key endpoints behave like the real ones', () => {
  const BASE = 'https://external-api.kalshi.com/trade-api/v2';
  const call = async (api: SyntheticKeysApi, k: { keyId: string; pem: string }, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, nowMs = NOW_MS) => {
    try {
      return { ok: true as const, json: await signedCall({ fetch: api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => nowMs }, { signer: loadSigner(k.pem), keyId: k.keyId, method, path, body }) };
    } catch (e) {
      return { ok: false as const, status: (e as KeyApiError).status, code: (e as KeyApiError).code };
    }
  };

  it('refuses an unknown key, a stale timestamp, and a bad signature (a key that is not the registered one)', async () => {
    const api = new SyntheticKeysApi({ now: () => NOW_MS });
    const k = newFullAccessKey(api);
    expect(await call(api, k, 'GET', '/api_keys')).toMatchObject({ ok: true });
    expect(await call(api, { ...k, keyId: '00000000-0000-0000-0000-00000000dead' }, 'GET', '/api_keys')).toMatchObject({ ok: false, status: 401 });
    expect(await call(api, k, 'GET', '/api_keys', undefined, NOW_MS - 10 * 60_000)).toMatchObject({ ok: false, status: 401 });
    const other = newFullAccessKey(new SyntheticKeysApi({ now: () => NOW_MS }));
    expect(await call(api, { keyId: k.keyId, pem: other.pem }, 'GET', '/api_keys')).toMatchObject({ ok: false, status: 401 });
  });

  it('enforces scopes: a read key cannot generate or delete, write needs read, a name is required', async () => {
    const api = new SyntheticKeysApi({ now: () => NOW_MS });
    const full = newFullAccessKey(api);
    const made = (await call(api, full, 'POST', '/api_keys/generate', { name: 'r', key_type: 'ed25519', scopes: ['read'] })) as { ok: true; json: { api_key_id: string; private_key: string } };
    const readKey = { keyId: made.json.api_key_id, pem: made.json.private_key };
    expect(await call(api, readKey, 'GET', '/api_keys')).toMatchObject({ ok: true });
    expect(await call(api, readKey, 'POST', '/api_keys/generate', { name: 'x', scopes: ['read'] })).toMatchObject({ ok: false, status: 403, code: 'insufficient_scope' });
    expect(await call(api, readKey, 'DELETE', `/api_keys/${full.keyId}`)).toMatchObject({ ok: false, status: 403 });
    expect(await call(api, full, 'POST', '/api_keys/generate', { name: 'x', scopes: ['write'] })).toMatchObject({ ok: false, status: 400 });
    expect(await call(api, full, 'POST', '/api_keys/generate', { scopes: ['read'] })).toMatchObject({ ok: false, status: 400 });
  });

  it('generates an RSA key by default and an Ed25519 key when asked, and deletes with 204 then 404', async () => {
    const api = new SyntheticKeysApi({ now: () => NOW_MS });
    const full = newFullAccessKey(api);
    const rsa = (await call(api, full, 'POST', '/api_keys/generate', { name: 'r' })) as { ok: true; json: { key_type: string; private_key: string } };
    expect(rsa.json.key_type).toBe('rsa');
    expect(rsa.json.private_key).toContain('BEGIN RSA PRIVATE KEY');
    const ed = (await call(api, full, 'POST', '/api_keys/generate', { name: 'e', key_type: 'ed25519', scopes: ['read'] })) as { ok: true; json: { api_key_id: string; key_type: string; private_key: string } };
    expect(ed.json.private_key).toContain('BEGIN PRIVATE KEY');
    expect(await call(api, full, 'DELETE', `/api_keys/${ed.json.api_key_id}`)).toMatchObject({ ok: true });
    expect(await call(api, full, 'DELETE', `/api_keys/${ed.json.api_key_id}`)).toMatchObject({ ok: false, status: 404 });
  });

  it('reports the attestation date, or none for an account that never attested', async () => {
    const api = new SyntheticKeysApi({ now: () => NOW_MS, attestationExpiresAt: NOW + 5 * 86_400 });
    const k = newFullAccessKey(api);
    expect(parseApiKeys(((await call(api, k, 'GET', '/api_keys')) as { json: unknown }).json).attestationExpiresAt).toBe(NOW + 5 * 86_400);
    api.attestationExpiresAt = null;
    expect(parseApiKeys(((await call(api, k, 'GET', '/api_keys')) as { json: unknown }).json).attestationExpiresAt).toBeNull();
  });

  it('can be told to fail the next calls', async () => {
    const api = new SyntheticKeysApi({ now: () => NOW_MS });
    const k = newFullAccessKey(api);
    api.failNext(503, undefined, 2);
    expect(await call(api, k, 'GET', '/api_keys')).toMatchObject({ ok: false, status: 503 });
    expect(await call(api, k, 'GET', '/api_keys')).toMatchObject({ ok: false, status: 503 });
    expect(await call(api, k, 'GET', '/api_keys')).toMatchObject({ ok: true });
  });
});
