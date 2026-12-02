import { describe, expect, it } from 'vitest';
import {
  makePerpsSubaccount,
  PerpsSubaccountError,
  SUBACCOUNT_KEY_TOO_NARROW,
  SUBACCOUNT_NOT_SAVED,
  SUBACCOUNT_NUMBER_UNREADABLE,
  SUBACCOUNT_OUTCOME_UNKNOWN,
  SUBACCOUNT_REFUSED_UNCLEAR,
  type PerpsSubaccountStep,
} from './perps-subaccount';
import type { FetchLike } from './signed-request';
import { SyntheticKeysApi } from './synthetic-keys-api';
import { newFullAccessKey, NOW_MS } from './test-helpers';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';
const ROUTE = '/trade-api/v2/portfolio/margin/subaccounts';

type Answer = { status: number; text: string } | 'lost';

/**
 * The synthetic keys API, plus Kalshi's subaccount create: answered with `answer` (by default `201 { subaccount_number: 3 }`). Every
 * POST to it is recorded, with the key that signed it and its body.
 */
function setup(opts: { fullScopes?: string[]; answer?: Answer } = {}) {
  const api = new SyntheticKeysApi({ now: () => NOW_MS });
  const full = newFullAccessKey(api, opts.fullScopes);
  const readKey = newFullAccessKey(api, ['read']); // stands in for the stored read key
  const posts: { keyId: string | undefined; body: string | undefined; contentType: string | undefined }[] = [];
  /** The POST, `onMade` and the DELETE, in the order they happened. */
  const order: string[] = [];
  let answer: Answer = opts.answer ?? { status: 201, text: JSON.stringify({ subaccount_number: 3 }) };
  const fetch: FetchLike = async (url, init) => {
    if (new URL(url).pathname === ROUTE && init.method === 'POST') {
      order.push('POST');
      posts.push({ keyId: init.headers['KALSHI-ACCESS-KEY'], body: init.body, contentType: init.headers['Content-Type'] });
      if (answer === 'lost') throw new Error('timed out');
      const a = answer;
      return { status: a.status, ok: a.status >= 200 && a.status < 300, text: async () => a.text };
    }
    if (init.method === 'DELETE') order.push('DELETE');
    return api.fetch(url, init);
  };
  const steps: PerpsSubaccountStep[] = [];
  const saved: number[] = [];
  const deps = {
    http: { fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS },
    onMade: async (n: number) => {
      order.push('onMade');
      saved.push(n);
    },
    progress: (s: PerpsSubaccountStep) => void steps.push(s),
  };
  const input = { keyId: full.keyId, pem: full.pem, readKey };
  return { api, full, readKey, posts, order, saved, deps, steps, input, setAnswer: (a: Answer) => void (answer = a) };
}

const errorOf = async (p: Promise<unknown>): Promise<PerpsSubaccountError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PerpsSubaccountError);
    return e as PerpsSubaccountError;
  }
  throw new Error('expected a failure');
};

describe('making the perps subaccount', () => {
  it('checks the one-off key, makes one subaccount with one POST signed by it, and keeps the key unless asked', async () => {
    const s = setup();
    const result = await makePerpsSubaccount(s.deps, s.input);
    expect(result).toEqual({ subaccount: 3 });
    expect(s.steps).toEqual(['checking', 'making-subaccount', 'done']);
    expect(s.posts).toEqual([{ keyId: s.full.keyId, body: '{}', contentType: 'application/json' }]);
    expect(s.api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /trade-api/v2/api_keys']);
    expect(s.api.keyIds).toContain(s.full.keyId);
  });

  it.each([1, 63])('takes the edge number %i', async (n) => {
    const s = setup({ answer: { status: 201, text: JSON.stringify({ subaccount_number: n }) } });
    expect((await makePerpsSubaccount(s.deps, s.input)).subaccount).toBe(n);
  });

  it('deletes the one-off key with its own signature as the last step, when asked', async () => {
    const s = setup();
    const result = await makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: true });
    expect(result).toEqual({ subaccount: 3, setupKeyDeleted: true });
    expect(s.steps).toEqual(['checking', 'making-subaccount', 'removing-setup-key', 'done']);
    expect(s.api.keyIds).not.toContain(s.full.keyId);
    const del = s.api.calls.at(-1)!;
    expect(del).toMatchObject({ method: 'DELETE', path: `/trade-api/v2/api_keys/${s.full.keyId}`, keyId: s.full.keyId, status: 204 });
  });

  it.each([undefined, false, 'true', 1])('keeps the one-off key unless deleteSetupKey is exactly true (%s)', async (ask) => {
    const s = setup();
    const result = await makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: ask as boolean | undefined });
    expect(result).toEqual({ subaccount: 3 });
    expect(s.steps).not.toContain('removing-setup-key');
    expect(s.api.keyIds).toContain(s.full.keyId);
  });

  it('lets the read key\'s listing decide when the delete is refused: still listed, so not deleted', async () => {
    const s = setup();
    const deps = { ...s.deps, progress: (step: PerpsSubaccountStep) => void (step === 'removing-setup-key' && s.api.failNext(403, 'insufficient_scope')) };
    const result = await makePerpsSubaccount(deps, { ...s.input, deleteSetupKey: true });
    expect(result).toEqual({ subaccount: 3, setupKeyDeleted: false });
    const listing = s.api.calls.at(-1)!;
    expect(listing).toMatchObject({ method: 'GET', path: '/trade-api/v2/api_keys', keyId: s.readKey.keyId });
  });

  it('lets the read key\'s listing decide when the delete\'s answer is lost: gone, so deleted', async () => {
    const s = setup();
    const fetch: FetchLike = async (url, init) => {
      const res = await s.deps.http.fetch(url, init);
      if (init.method === 'DELETE') throw new Error('timed out'); // done on Kalshi, the answer lost
      return res;
    };
    const result = await makePerpsSubaccount({ ...s.deps, http: { ...s.deps.http, fetch } }, { ...s.input, deleteSetupKey: true });
    expect(result).toEqual({ subaccount: 3, setupKeyDeleted: true });
    expect(s.api.keyIds).not.toContain(s.full.keyId);
  });

  it('says not deleted when neither the delete nor the listing is answered', async () => {
    const s = setup();
    const deps = { ...s.deps, progress: (step: PerpsSubaccountStep) => void (step === 'removing-setup-key' && s.api.failNext(500, undefined, 2)) };
    const result = await makePerpsSubaccount(deps, { ...s.input, deleteSetupKey: true });
    expect(result).toEqual({ subaccount: 3, setupKeyDeleted: false });
  });

  it('saves the number with onMade after the POST answers and before the DELETE', async () => {
    const s = setup();
    await makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: true });
    expect(s.order).toEqual(['POST', 'onMade', 'DELETE']);
    expect(s.saved).toEqual([3]);
  });

  it.each([
    ['rejects', async () => Promise.reject(new Error('disk full 3'))],
    ['throws at once', () => {
      throw new Error('disk full 3');
    }],
  ])('keeps the one-off key and sends no DELETE when onMade %s, saying made but not saved, without the number', async (_how, onMade) => {
    const s = setup({ answer: { status: 201, text: JSON.stringify({ subaccount_number: 17 }) } });
    const err = await errorOf(makePerpsSubaccount({ ...s.deps, onMade }, { ...s.input, deleteSetupKey: true }));
    expect(err).toMatchObject({ phrase: SUBACCOUNT_NOT_SAVED, step: 'making-subaccount', mayHaveBeenMade: true, madeButNotSaved: true, setupKeyLeft: true });
    expect(s.order).toEqual(['POST']);
    expect(s.steps).not.toContain('removing-setup-key');
    expect(s.api.keyIds).toContain(s.full.keyId);
    expect(`${err.message} ${err.phrase}`).not.toMatch(/17|disk full/); // the stack's line numbers aside
  });

  it('keeps the number when the progress display throws', async () => {
    const s = setup();
    const deps = {
      ...s.deps,
      progress: () => {
        throw new Error('display gone');
      },
    };
    expect(await makePerpsSubaccount(deps, { ...s.input, deleteSetupKey: true })).toEqual({ subaccount: 3, setupKeyDeleted: true });
  });
});

describe('what is refused before the subaccount is made', () => {
  it('refuses a one-off key without the broad write, and sends no POST', async () => {
    const s = setup({ fullScopes: ['read', 'write::trade', 'write::transfer'] });
    const err = await errorOf(makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: true }));
    expect(err).toMatchObject({ phrase: SUBACCOUNT_KEY_TOO_NARROW, step: 'checking', mayHaveBeenMade: false, madeButNotSaved: false, setupKeyLeft: true });
    expect(s.posts).toHaveLength(0);
    expect(s.api.keyIds).toContain(s.full.keyId);
  });

  it('refuses a one-off key the listing shows without read', async () => {
    const s = setup();
    const fetch: FetchLike = async (url, init) => {
      const res = await s.deps.http.fetch(url, init);
      if (init.method !== 'GET') return res;
      const body = JSON.parse(await res.text()) as { api_keys: { api_key_id: string; scopes: string[] }[] };
      for (const k of body.api_keys) if (k.api_key_id === s.full.keyId) k.scopes = ['write'];
      return { status: res.status, ok: res.ok, text: async () => JSON.stringify(body) };
    };
    expect((await errorOf(makePerpsSubaccount({ ...s.deps, http: { ...s.deps.http, fetch } }, s.input))).phrase).toBe(SUBACCOUNT_KEY_TOO_NARROW);
    expect(s.posts).toHaveLength(0);
  });

  it('refuses a one-off key Kalshi will not let list keys', async () => {
    const s = setup({ fullScopes: ['write'] });
    const err = await errorOf(makePerpsSubaccount(s.deps, s.input));
    expect(err).toMatchObject({ step: 'checking', mayHaveBeenMade: false });
    expect(s.posts).toHaveLength(0);
  });

  it('refuses a one-off key the listing does not show (fail closed)', async () => {
    const s = setup();
    const fetch: FetchLike = async (url, init) => {
      const res = await s.deps.http.fetch(url, init);
      if (init.method !== 'GET') return res;
      const body = JSON.parse(await res.text()) as { api_keys: { api_key_id: string }[] };
      body.api_keys = body.api_keys.filter((k) => k.api_key_id !== s.full.keyId);
      return { status: res.status, ok: res.ok, text: async () => JSON.stringify(body) };
    };
    const err = await errorOf(makePerpsSubaccount({ ...s.deps, http: { ...s.deps.http, fetch } }, s.input));
    expect(err.phrase).toBe(SUBACCOUNT_KEY_TOO_NARROW);
    expect(s.posts).toHaveLength(0);
  });

  it('says Kalshi\'s refusal of the check in a fixed phrase', async () => {
    const s = setup();
    s.api.failNext(401, 'invalid_signature');
    const err = await errorOf(makePerpsSubaccount(s.deps, s.input));
    expect(err).toMatchObject({ phrase: 'Kalshi did not accept the key (invalid_signature)', step: 'checking', mayHaveBeenMade: false });
    expect(s.posts).toHaveLength(0);
  });

  it.each([
    ['a key ID that is not one', { keyId: 'not a key id' }, 'that does not look like a Kalshi key ID'],
    ['a PEM that is not a key', { pem: 'not a key' }, 'that file is not a usable private key'],
    ['a read key that is not usable', { readKey: { keyId: '11111111-2222-3333-4444-555555555551', pem: 'not a key' } }, 'the stored read key could not be used, so nothing was sent'],
    ['a read key with a bad ID', { readKey: { keyId: '', pem: '' } }, 'the stored read key could not be used, so nothing was sent'],
  ])('sends nothing for %s', async (_what, change, phrase) => {
    const s = setup();
    const err = await errorOf(makePerpsSubaccount(s.deps, { ...s.input, ...change }));
    expect(err.phrase).toBe(phrase);
    expect(err.setupKeyLeft).toBe(true);
    expect(s.api.calls).toHaveLength(0);
    expect(s.posts).toHaveLength(0);
    expect(s.steps).toEqual([]);
  });
});

describe('Kalshi refusing the subaccount', () => {
  it('names a tier refusal\'s code, sends the POST once, and keeps the one-off key', async () => {
    const s = setup({ answer: { status: 403, text: JSON.stringify({ error: { code: 'subaccount_creation_requires_advanced_api_usage_level', message: 'x' } }) } });
    const err = await errorOf(makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: true }));
    expect(err).toMatchObject({
      phrase: 'Kalshi refused to make the perps subaccount (403, subaccount_creation_requires_advanced_api_usage_level)',
      step: 'making-subaccount',
      mayHaveBeenMade: false,
      setupKeyLeft: true,
    });
    expect(s.posts).toHaveLength(1);
    expect(s.steps).toEqual(['checking', 'making-subaccount']);
    expect(s.api.keyIds).toContain(s.full.keyId);
    expect(s.saved).toEqual([]);
  });

  it.each([
    ['a code with a digit', { status: 409, text: JSON.stringify({ error: { code: 'limit_63_reached' } }) }, 'Kalshi refused to make the perps subaccount (409)'],
    ['a plain code on a 429', { status: 429, text: JSON.stringify({ error: { code: 'too_many_requests' } }) }, 'Kalshi refused to make the perps subaccount (429, too_many_requests)'],
    ['a plain code on a 400', { status: 400, text: JSON.stringify({ error: { code: 'invalid_content_type' } }) }, 'Kalshi refused to make the perps subaccount (400, invalid_content_type)'],
  ])('names a plain-word code and leaves out any other: %s', async (_what, answer, phrase) => {
    const s = setup({ answer });
    const err = await errorOf(makePerpsSubaccount(s.deps, s.input));
    expect(err).toMatchObject({ phrase, step: 'making-subaccount', mayHaveBeenMade: false, setupKeyLeft: true });
    expect(s.posts).toHaveLength(1);
  });

  it.each([
    ['no code', { status: 400, text: 'oops' }],
    ['a code in capitals and spaces', { status: 400, text: JSON.stringify({ error: { code: 'Not Allowed' } }) }],
    ['a code with a digit', { status: 400, text: JSON.stringify({ error: { code: 'bad_request_2' } }) }],
  ])('says a 400 with %s may have made one anyway (demo did), and keeps the one-off key', async (_what, answer) => {
    const s = setup({ answer });
    const err = await errorOf(makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: true }));
    expect(err).toMatchObject({ phrase: SUBACCOUNT_REFUSED_UNCLEAR, step: 'making-subaccount', mayHaveBeenMade: true, madeButNotSaved: false, setupKeyLeft: true });
    expect(s.posts).toHaveLength(1);
    expect(s.saved).toEqual([]);
    expect(s.api.keyIds).toContain(s.full.keyId);
  });
});

describe('the recovery phrases', () => {
  it.each([SUBACCOUNT_OUTCOME_UNKNOWN, SUBACCOUNT_NUMBER_UNREADABLE, SUBACCOUNT_REFUSED_UNCLEAR, SUBACCOUNT_NOT_SAVED])('say it holds no cash and trying again is safe: %s', (phrase) => {
    expect(phrase).toContain('no cash');
    expect(phrase).toContain('trying again is safe');
    expect(phrase).toContain('another of the 63');
    expect(phrase).not.toMatch(/check|list/i); // nothing the owner cannot do: perps subaccounts are not on Kalshi's site, nor listed
  });
});

describe('an outcome that is not known', () => {
  it.each([
    ['no answer', 'lost' as const],
    ['a 408', { status: 408, text: '' }],
    ['a 500', { status: 500, text: JSON.stringify({ error: { code: 'internal_error' } }) }],
    ['a 503', { status: 503, text: '' }],
    ['a redirect', { status: 307, text: '' }],
  ])('says the subaccount may have been made after %s, and never retries', async (_what, answer) => {
    const s = setup({ answer });
    const err = await errorOf(makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: true }));
    expect(err).toMatchObject({ phrase: SUBACCOUNT_OUTCOME_UNKNOWN, step: 'making-subaccount', mayHaveBeenMade: true, madeButNotSaved: false, setupKeyLeft: true });
    expect(s.posts).toHaveLength(1);
    expect(s.saved).toEqual([]);
    expect(s.steps).not.toContain('removing-setup-key');
    expect(s.api.keyIds).toContain(s.full.keyId);
  });

  it.each([
    ['0 (the primary account)', JSON.stringify({ subaccount_number: 0 })],
    ['64', JSON.stringify({ subaccount_number: 64 })],
    ['a fraction', JSON.stringify({ subaccount_number: 2.5 })],
    ['a string', JSON.stringify({ subaccount_number: '3' })],
    ['no number', JSON.stringify({ subaccount: 3 })],
    ['an empty answer', ''],
    ['an array', JSON.stringify([3])],
    ['an unreadable answer', '{not json'],
  ])('says a success with %s may have made one, and does not delete the one-off key', async (_what, text) => {
    const s = setup({ answer: { status: 201, text } });
    const err = await errorOf(makePerpsSubaccount(s.deps, { ...s.input, deleteSetupKey: true }));
    expect(err).toMatchObject({ phrase: SUBACCOUNT_NUMBER_UNREADABLE, step: 'making-subaccount', mayHaveBeenMade: true, madeButNotSaved: false, setupKeyLeft: true });
    expect(s.posts).toHaveLength(1);
    expect(s.saved).toEqual([]);
    expect(s.api.keyIds).toContain(s.full.keyId);
  });

  it('puts no secret and none of Kalshi\'s own text in an error', async () => {
    const s = setup({ answer: { status: 403, text: JSON.stringify({ error: { code: 'forbidden', message: 'SECRET-DETAIL' } }) } });
    const err = await errorOf(makePerpsSubaccount(s.deps, s.input));
    const shown = `${err.message} ${err.phrase} ${String(err.stack)}`;
    for (const secret of ['SECRET-DETAIL', s.full.keyId, 'PRIVATE KEY']) expect(shown).not.toContain(secret);
  });
});
