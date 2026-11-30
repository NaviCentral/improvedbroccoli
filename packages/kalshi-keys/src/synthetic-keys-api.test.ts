import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { KeyApiError, signedCall } from './signed-request';
import { SyntheticKeysApi, type SyntheticKeysOptions } from './synthetic-keys-api';
import { newFullAccessKey, NOW_MS } from './test-helpers';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';

/** The fake, a full-access key registered with it, and a call helper signed with a key. */
function setup(opts: SyntheticKeysOptions = {}) {
  const api = new SyntheticKeysApi({ now: () => NOW_MS, ...opts });
  const full = newFullAccessKey(api);
  const http = { fetch: api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS };
  const as = (key: { keyId: string; pem: string }) => (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
    signedCall(http, { signer: loadSigner(key.pem), keyId: key.keyId, method, path, body });
  return { api, full, call: as(full), as };
}
const status = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as KeyApiError).status;
  }
};

describe('the fake Kalshi of the key endpoints', () => {
  it('generates a key for a subaccount that exists and lists it with that subaccount; other keys list none', async () => {
    const { call, api } = setup();
    const n = api.addSubaccount();
    expect(await status(call('POST', '/api_keys/generate', { name: 'k', key_type: 'ed25519', scopes: ['write::trade'], subaccount: 9 }))).toBe(400);
    expect(await status(call('POST', '/api_keys/generate', { name: 'k', key_type: 'ed25519', scopes: ['write::trade'], subaccount: '1' }))).toBe(400);
    const made = (await call('POST', '/api_keys/generate', { name: 'k', key_type: 'ed25519', scopes: ['write::trade'], subaccount: n })) as { api_key_id: string };
    const plain = (await call('POST', '/api_keys/generate', { name: 'p', key_type: 'ed25519', scopes: ['read'] })) as { api_key_id: string };
    const list = (await call('GET', '/api_keys')) as { api_keys: { api_key_id: string; subaccount: number | null }[] };
    expect(list.api_keys.find((k) => k.api_key_id === made.api_key_id)!.subaccount).toBe(n);
    expect(list.api_keys.find((k) => k.api_key_id === plain.api_key_id)!.subaccount).toBeNull();
    expect(api.subaccountOf(made.api_key_id)).toBe(n);
  });

  it('numbers the subaccounts it makes 1, 2, 3...', () => {
    const { api } = setup();
    expect([api.addSubaccount(), api.addSubaccount(), api.addSubaccount()]).toEqual([1, 2, 3]);
  });

  it('enforces scopes: a read key cannot generate or delete; a trade-only key cannot list', async () => {
    const { call, as } = setup();
    const read = (await call('POST', '/api_keys/generate', { name: 'r', key_type: 'ed25519', scopes: ['read'] })) as { api_key_id: string; private_key: string };
    const trade = (await call('POST', '/api_keys/generate', { name: 't', key_type: 'ed25519', scopes: ['write::trade'] })) as { api_key_id: string; private_key: string };
    const asRead = as({ keyId: read.api_key_id, pem: read.private_key });
    const asTrade = as({ keyId: trade.api_key_id, pem: trade.private_key });
    expect(await status(asRead('POST', '/api_keys/generate', { name: 'x' }))).toBe(403);
    expect(await status(asRead('DELETE', `/api_keys/${trade.api_key_id}`))).toBe(403);
    expect(await status(asTrade('GET', '/api_keys'))).toBe(403);
    expect(await asRead('GET', '/api_keys')).toBeDefined();
  });

  it('a money key (write::trade and write::transfer) can neither list, make nor delete keys: only the broad write does that', async () => {
    const { call, as } = setup();
    const money = (await call('POST', '/api_keys/generate', { name: 'm', key_type: 'ed25519', scopes: ['write::trade', 'write::transfer'] })) as { api_key_id: string; private_key: string };
    const asMoney = as({ keyId: money.api_key_id, pem: money.private_key });
    expect(await status(asMoney('GET', '/api_keys'))).toBe(403);
    expect(await status(asMoney('POST', '/api_keys/generate', { name: 'x', key_type: 'ed25519', scopes: ['read'] }))).toBe(403);
    expect(await status(asMoney('DELETE', `/api_keys/${money.api_key_id}`))).toBe(403);
  });

  it('lists a key made with two scopes with exactly those two', async () => {
    const { call, api } = setup();
    const made = (await call('POST', '/api_keys/generate', { name: 'm', key_type: 'ed25519', scopes: ['write::trade', 'write::transfer'] })) as { api_key_id: string };
    expect(api.scopesOf(made.api_key_id)).toEqual(['write::trade', 'write::transfer']);
  });

  it('refuses a POST sent with no JSON body (400 invalid_content_type, as Kalshi did on 2026-11-18), and does nothing', async () => {
    const { call, api } = setup();
    const err = await call('POST', '/api_keys/generate').then(
      () => null,
      (e: unknown) => e as KeyApiError,
    );
    expect(err?.status).toBe(400);
    expect(err?.code).toBe('invalid_content_type');
    expect(api.keyIds).toHaveLength(1); // only the full-access key
  });

  it('records the body of each call it sees, and a call it does not know is a 404', async () => {
    const { call, api } = setup();
    await call('POST', '/api_keys/generate', { name: 'z', key_type: 'ed25519', scopes: ['read'] });
    expect(api.calls.at(-1)!.body).toEqual({ name: 'z', key_type: 'ed25519', scopes: ['read'] });
    expect(await status(call('GET', '/portfolio/nothing'))).toBe(404);
  });
});
