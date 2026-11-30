import { generateKeyPairSync, verify } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it, vi } from 'vitest';
import { BALANCE_SPACING_MS, KalshiHttpError, KalshiPublicClient, KalshiRedirectError, KALSHI_BASE_URLS } from './client';
import { syntheticBalance, syntheticEventPosition, syntheticMarketPosition } from './fixtures';
import { Priority, type RateLimiter } from './rate-limiter';

const pair = generateKeyPairSync('ed25519');
const signer = loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
const KEY_ID = '11111111-2222-3333-4444-555555555551';
const limiter: RateLimiter = { acquire: async () => undefined };

type Seen = { url: string; headers: Record<string, string>; redirect?: string };
function setup(responses: { status: number; body: unknown }[]) {
  const seen: Seen[] = [];
  const client = new KalshiPublicClient({
    environment: 'production',
    limiter,
    sleep: async () => undefined,
    fetch: async (url, init) => {
      seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, redirect: init?.redirect });
      const r = responses.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(r.body), { status: r.status });
    },
  });
  return { client, seen };
}

describe('signed requests', () => {
  it('signs timestamp + GET + the FULL path (base path and route, no query) so Kalshi can verify it', async () => {
    const { client, seen } = setup([{ status: 200, body: { api_keys: [], api_key_region_expiration_ts: 1_800_000_000 } }]);
    const result = await client.apiKeys({ signer, keyId: KEY_ID });
    expect(result).toEqual({ keys: [], attestationExpiresAt: 1_800_000_000, attestationMalformed: false });
    const h = seen[0]!.headers;
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/api_keys');
    expect(h['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    const signed = Buffer.from(`${h['KALSHI-ACCESS-TIMESTAMP']}GET${new URL(KALSHI_BASE_URLS.production).pathname}/api_keys`);
    expect(verify(null, signed, pair.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true);
  });

  it('makes fresh headers for every retry, since the timestamp is part of what is signed', async () => {
    const { client, seen } = setup([{ status: 503, body: {} }, { status: 503, body: {} }, { status: 200, body: { api_keys: [] } }]);
    const realNow = Date.now;
    let t = 1_800_000_000_000;
    Date.now = () => (t += 1000);
    try {
      await client.apiKeys({ signer, keyId: KEY_ID });
    } finally {
      Date.now = realNow;
    }
    const stamps = seen.map((s) => s.headers['KALSHI-ACCESS-TIMESTAMP']);
    expect(new Set(stamps).size).toBe(3);
    expect(seen.every((s) => s.headers['KALSHI-ACCESS-SIGNATURE'] !== undefined)).toBe(true);
  });

  /** A client with its own `signNow` (or none), seen requests' headers, answering from `responses`. */
  function setupSigning(signNow: (() => number) | undefined, responses: { status: number; body: unknown }[]) {
    const seen: Seen[] = [];
    const client = new KalshiPublicClient({
      environment: 'production',
      limiter,
      sleep: async () => undefined,
      ...(signNow === undefined ? {} : { signNow }),
      fetch: async (url, init) => {
        seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, redirect: init?.redirect });
        const r = responses.shift() ?? { status: 500, body: {} };
        return new Response(JSON.stringify(r.body), { status: r.status });
      },
    });
    return { client, seen };
  }

  it("signs with signNow's time: the timestamp header is it, and the signature verifies over it", async () => {
    const KALSHI_TIME = 1_900_000_000_123; // not the PC's time
    const { client, seen } = setupSigning(() => KALSHI_TIME, [{ status: 200, body: { api_keys: [] } }]);
    await client.apiKeys({ signer, keyId: KEY_ID });
    const h = seen[0]!.headers;
    expect(h['KALSHI-ACCESS-TIMESTAMP']).toBe(String(KALSHI_TIME));
    const signed = Buffer.from(`${KALSHI_TIME}GET${new URL(KALSHI_BASE_URLS.production).pathname}/api_keys`);
    expect(verify(null, signed, pair.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true);
  });

  it("signs the portfolio reads with signNow's time too", async () => {
    const { client, seen } = setupSigning(() => 1_900_000_000_456, [{ status: 200, body: syntheticBalance() }]);
    await client.balance({ signer, keyId: KEY_ID });
    expect(seen[0]!.headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1900000000456');
    expect(signedFor(seen[0]!, '/trade-api/v2/portfolio/balance')).toBe(true);
  });

  it('asks signNow afresh for every retry, and signs each over its own timestamp', async () => {
    let t = 1_900_000_000_000;
    let calls = 0;
    const { client, seen } = setupSigning(
      () => {
        calls += 1;
        return (t += 5);
      },
      [{ status: 503, body: {} }, { status: 503, body: {} }, { status: 200, body: { api_keys: [] } }],
    );
    await client.apiKeys({ signer, keyId: KEY_ID });
    expect(calls).toBe(3);
    expect(seen.map((s) => s.headers['KALSHI-ACCESS-TIMESTAMP'])).toEqual(['1900000000005', '1900000000010', '1900000000015']);
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/api_keys'))).toBe(true);
  });

  it('does not ask signNow for a public request', async () => {
    const signNow = vi.fn(() => 1_900_000_000_000);
    const { client } = setupSigning(signNow, [{ status: 200, body: { market: {} } }]);
    await client.get('/markets/KXTEST').catch(() => undefined);
    expect(signNow).not.toHaveBeenCalled();
  });

  it('without signNow, signs with Date.now as it is at each signature, even when patched after construction', async () => {
    const { client, seen } = setupSigning(undefined, [{ status: 200, body: { api_keys: [] } }, { status: 200, body: { api_keys: [] } }]);
    const realNow = Date.now;
    try {
      Date.now = () => 1_777_000_000_000;
      await client.apiKeys({ signer, keyId: KEY_ID });
      Date.now = () => 1_777_000_009_000;
      await client.apiKeys({ signer, keyId: KEY_ID });
    } finally {
      Date.now = realNow;
    }
    expect(seen.map((s) => s.headers['KALSHI-ACCESS-TIMESTAMP'])).toEqual(['1777000000000', '1777000009000']);
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/api_keys'))).toBe(true);
  });

  it('sends no credentials on an ordinary public request', async () => {
    const { client, seen } = setup([{ status: 200, body: { market: {} } }]);
    await client.get('/markets/KXTEST').catch(() => undefined);
    expect(Object.keys(seen[0]!.headers).some((k) => k.startsWith('KALSHI-ACCESS'))).toBe(false);
  });

  it('never follows a redirect on a signed request (the signed headers would go along), and treats a 3xx as a failure', async () => {
    const { client, seen } = setup([{ status: 307, body: {} }]);
    await expect(client.apiKeys({ signer, keyId: KEY_ID })).rejects.toMatchObject({ status: 307 });
    expect(seen[0]!.redirect).toBe('error');
    expect(seen).toHaveLength(1); // a client error is not retried
  });

  it('fails a refused redirect at once with its own error, but retries an ordinary network failure', async () => {
    const attempts: string[] = [];
    const sleeps: number[] = [];
    // How Node's fetch reports `redirect: 'error'`: a TypeError("fetch failed") whose cause says so.
    const refused = () => new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    const down = () => new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    const make = (failures: (() => Error)[]) =>
      new KalshiPublicClient({
        environment: 'production',
        limiter,
        sleep: async (ms) => void sleeps.push(ms),
        fetch: async (url) => {
          attempts.push(url);
          const fail = failures.shift();
          if (fail) throw fail();
          return new Response(JSON.stringify({ api_keys: [] }), { status: 200 });
        },
      });
    const err = await make([refused, refused]).apiKeys({ signer, keyId: KEY_ID }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KalshiRedirectError);
    expect(err).not.toBeInstanceOf(KalshiHttpError);
    expect((err as Error).message).toContain('/api_keys');
    expect((err as Error).message).not.toContain(KEY_ID);
    expect(attempts).toHaveLength(1); // not retried
    expect(sleeps).toEqual([]);
    attempts.length = 0;
    await expect(make([down, down]).apiKeys({ signer, keyId: KEY_ID })).resolves.toBeDefined(); // a network failure is retried
    expect(attempts).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it('never follows a redirect on a public request either: it would leave the addresses the client was built for', async () => {
    const { client, seen } = setup([{ status: 200, body: { market: {} } }]);
    await client.get('/markets/KXTEST').catch(() => undefined);
    expect(seen[0]!.redirect).toBe('error');
    expect(Object.keys(seen[0]!.headers).some((k) => k.startsWith('KALSHI-ACCESS'))).toBe(false);
  });

  it('refuses a route that does not start with /, before asking anything (it could change the host or port)', async () => {
    const { client, seen } = setup([{ status: 200, body: { market: {} } }]);
    for (const route of ['@evil.example/x', ':8080/x', 'markets/KXTEST', '']) {
      await expect(client.get(route), route).rejects.toThrow(new Error('a Kalshi route starts with /'));
    }
    expect(seen).toEqual([]);
  });

  it('fails a refused redirect on a public request at once with its own error, without a retry', async () => {
    const attempts: string[] = [];
    const sleeps: number[] = [];
    const client = new KalshiPublicClient({
      environment: 'production',
      limiter,
      sleep: async (ms) => void sleeps.push(ms),
      fetch: async (url) => {
        attempts.push(url);
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      },
    });
    const err = await client.series('KXTEST').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KalshiRedirectError);
    expect((err as Error).message).toBe('Kalshi redirected the request on /series/KXTEST; not followed');
    expect(attempts).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('puts the key ID into no URL', async () => {
    const { client, seen } = setup([{ status: 403, body: { error: { message: `key ${KEY_ID} lacks scope` } } }]);
    await client.apiKeys({ signer, keyId: KEY_ID }).catch(() => undefined);
    expect(seen[0]!.url).not.toContain(KEY_ID);
  });
});

/** Whether `seen`'s headers carry a valid signature over timestamp + GET + `path` (the full path, no query). */
function signedFor(seen: Seen, path: string): boolean {
  const h = seen.headers;
  if (h['KALSHI-ACCESS-KEY'] !== KEY_ID || h['KALSHI-ACCESS-SIGNATURE'] === undefined) return false;
  const signed = Buffer.from(`${h['KALSHI-ACCESS-TIMESTAMP']}GET${path}`);
  return verify(null, signed, pair.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE'], 'base64'));
}

describe('the portfolio reads are signed with the read key', () => {
  it('reads the balance, signed, never following a redirect', async () => {
    const { client, seen } = setup([{ status: 200, body: syntheticBalance() }]);
    const b = await client.balance({ signer, keyId: KEY_ID });
    expect(b).toEqual({ balance: 123_450_000, portfolioValue: 200_000_000, updatedTs: 1_767_225_600, breakdown: [{ exchangeIndex: 0, balance: 123_450_000 }] });
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/balance');
    expect(signedFor(seen[0]!, '/trade-api/v2/portfolio/balance')).toBe(true);
    expect(seen[0]!.redirect).toBe('error');
  });

  it('reads one event\'s positions, signing every page over the path without its query, and joins the pages', async () => {
    const { client, seen } = setup([
      {
        status: 200,
        body: { market_positions: [syntheticMarketPosition({ ticker: 'KXTEST-A' })], event_positions: [syntheticEventPosition()], cursor: 'p2' },
      },
      { status: 200, body: { market_positions: [syntheticMarketPosition({ ticker: 'KXTEST-B', position_fp: '-3.00' })], event_positions: [], cursor: '' } },
    ]);
    const p = await client.positions({ signer, keyId: KEY_ID }, { eventTicker: 'KXTEST-26JAN01' });
    expect(p.markets.map((m) => [m.ticker, m.position])).toEqual([['KXTEST-A', 1000], ['KXTEST-B', -300]]);
    expect(p.events.map((e) => e.eventTicker)).toEqual(['KXTEST-26JAN01']);
    const first = new URL(seen[0]!.url);
    expect(first.pathname).toBe('/trade-api/v2/portfolio/positions');
    expect(first.searchParams.get('event_ticker')).toBe('KXTEST-26JAN01');
    expect(first.searchParams.has('settlement_status')).toBe(false); // Kalshi's default: unsettled only
    expect(first.searchParams.has('subaccount')).toBe(false); // Kalshi's default: the primary account
    expect(new URL(seen[1]!.url).searchParams.get('cursor')).toBe('p2');
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/portfolio/positions'))).toBe(true);
    expect(seen.every((s) => s.redirect === 'error')).toBe(true);
  });

  it('sends the subaccount when given, 0 included, on every page, and still signs the path without its query', async () => {
    for (const subaccount of [0, 1, 63]) {
      const { client, seen } = setup([
        { status: 200, body: { market_positions: [syntheticMarketPosition({ ticker: 'KXTEST-A' })], event_positions: [], cursor: 'p2' } },
        { status: 200, body: { market_positions: [], event_positions: [], cursor: '' } },
      ]);
      await client.positions({ signer, keyId: KEY_ID }, { eventTicker: 'KXTEST-26JAN01', subaccount });
      expect(seen).toHaveLength(2);
      for (const s of seen) {
        const u = new URL(s.url);
        expect(u.searchParams.get('subaccount')).toBe(String(subaccount));
        expect(u.searchParams.get('event_ticker')).toBe('KXTEST-26JAN01');
        expect(signedFor(s, '/trade-api/v2/portfolio/positions')).toBe(true);
      }
    }
  });

  it('refuses a positions subaccount that is not a whole number from 0 to 63 before sending anything', async () => {
    const { client, seen } = setup([]);
    for (const subaccount of [-1, 64, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1' as never]) {
      await expect(client.positions({ signer, keyId: KEY_ID }, { eventTicker: 'KXTEST-26JAN01', subaccount }), String(subaccount)).rejects.toThrow(/subaccount/);
    }
    expect(seen).toHaveLength(0);
  });

  it('reads at interactive priority', async () => {
    const priorities: unknown[] = [];
    const client = new KalshiPublicClient({
      environment: 'production',
      limiter: { acquire: async (_cost, priority) => void priorities.push(priority) },
      fetch: async (url) =>
        new Response(JSON.stringify(url.includes('balance') ? syntheticBalance() : { market_positions: [], event_positions: [], cursor: '' }), { status: 200 }),
    });
    await client.balance({ signer, keyId: KEY_ID });
    await client.positions({ signer, keyId: KEY_ID }, { eventTicker: 'KXTEST-26JAN01' });
    expect(priorities).toEqual([Priority.Interactive, Priority.Interactive]);
  });

  it('refuses positions without an event ticker before sending anything, since that would list every event', async () => {
    const { client, seen } = setup([]);
    await expect(client.positions({ signer, keyId: KEY_ID }, { eventTicker: '' })).rejects.toThrow(/event ticker/);
    expect(seen).toHaveLength(0);
  });

  it('stops a positions read whose cursor repeats, with no partial result', async () => {
    const { client } = setup([
      { status: 200, body: { market_positions: [syntheticMarketPosition({ ticker: 'KXTEST-A' })], event_positions: [], cursor: 'same' } },
      { status: 200, body: { market_positions: [syntheticMarketPosition({ ticker: 'KXTEST-B' })], event_positions: [], cursor: 'same' } },
    ]);
    const result = await client.positions({ signer, keyId: KEY_ID }, { eventTicker: 'KXTEST-26JAN01' }).then(
      (p) => p,
      (e: unknown) => e,
    );
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toMatch(/cursor repeated/);
  });

  it('fails the positions read on a cursor that is not text, rather than end short', async () => {
    const { client } = setup([
      { status: 200, body: { market_positions: [syntheticMarketPosition()], event_positions: [], cursor: 42 } },
    ]);
    await expect(client.positions({ signer, keyId: KEY_ID }, { eventTicker: 'KXTEST-26JAN01' })).rejects.toThrow(TypeError);
  });

  it('fails the positions read on a position it can\'t read, rather than report holding nothing', async () => {
    const { client } = setup([
      { status: 200, body: { market_positions: [syntheticMarketPosition({ position_fp: 'lots' })], event_positions: [], cursor: '' } },
    ]);
    await expect(client.positions({ signer, keyId: KEY_ID }, { eventTicker: 'KXTEST-26JAN01' })).rejects.toThrow(TypeError);
  });

  it('fails the balance read on an unusable portfolio value', async () => {
    const { client } = setup([{ status: 200, body: syntheticBalance({ portfolio_value: '200.00' }) }]);
    await expect(client.balance({ signer, keyId: KEY_ID })).rejects.toThrow(TypeError);
  });
});

describe('the balance has a bucket of its own', () => {
  /** A client with a fake clock that `sleep` advances, a fetch that can be held, and a limiter that records `throttled`. */
  function balanceClient(steps: ('ok' | 429)[] = []) {
    const clock = { ms: 1_000_000 };
    const sleeps: number[] = [];
    const events: string[] = [];
    const held: (() => void)[] = [];
    let calls = 0;
    let hold = false;
    const client = new KalshiPublicClient({
      environment: 'production',
      now: () => clock.ms,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.ms += ms;
      },
      limiter: { acquire: async () => undefined, throttled: () => events.push('throttled'), succeeded: () => events.push('succeeded') },
      fetch: async () => {
        calls += 1;
        if (hold) await new Promise<void>((resolve) => held.push(resolve));
        const step = steps.shift() ?? 'ok';
        return step === 429 ? new Response('{}', { status: 429 }) : new Response(JSON.stringify(syntheticBalance()), { status: 200 });
      },
    });
    return {
      client,
      clock,
      sleeps,
      events,
      calls: () => calls,
      holdFetches: () => void (hold = true),
      release: () => held.splice(0).forEach((r) => r()),
    };
  }
  const auth = { signer, keyId: KEY_ID };

  it('shares the call in flight with a concurrent caller, and makes a new call once it is done', async () => {
    const t = balanceClient();
    t.holdFetches();
    const a = t.client.balance(auth);
    const b = t.client.balance(auth);
    expect(b).toBe(a);
    await new Promise((r) => setTimeout(r, 0)); // let the first call reach the fetch (it goes through the queue)
    expect(t.calls()).toBe(1);
    t.release();
    const [x, y] = await Promise.all([a, b]);
    expect(x).toEqual(y);
    expect(t.calls()).toBe(1);
    t.holdFetches();
    const c = t.client.balance(auth);
    expect(c).not.toBe(a);
    await new Promise((r) => setTimeout(r, 0));
    t.release();
    await c;
    expect(t.calls()).toBe(2);
  });

  it('does not let a read with another key join a call made with the old one', async () => {
    const t = balanceClient();
    t.holdFetches();
    const a = t.client.balance(auth);
    const b = t.client.balance({ signer, keyId: 'another-key-id' });
    expect(b).not.toBe(a);
    expect(t.client.balance(auth)).toBe(a); // the same key still shares
    await new Promise((r) => setTimeout(r, 0));
    t.release();
    await new Promise((r) => setTimeout(r, 0)); // the other key's read waits its turn in the one queue
    t.release();
    await Promise.all([a, b]);
    expect(t.calls()).toBe(2);
  });

  it('lets a failed call go too, so the next caller isn\'t stuck behind it', async () => {
    const t = balanceClient([429, 429, 429, 429, 429]);
    await expect(t.client.balance(auth)).rejects.toMatchObject({ status: 429 });
    await expect(t.client.balance(auth)).resolves.toBeDefined();
  });

  it('spaces calls at least 1,100 ms apart, counting the time already passed', async () => {
    const t = balanceClient();
    await t.client.balance(auth);
    expect(t.sleeps).toEqual([]); // the first call waits for nothing
    t.clock.ms += 300;
    await t.client.balance(auth);
    expect(t.sleeps).toEqual([BALANCE_SPACING_MS - 300]);
    t.clock.ms += BALANCE_SPACING_MS; // the gap has passed on its own
    await t.client.balance(auth);
    expect(t.sleeps).toEqual([BALANCE_SPACING_MS - 300]);
    expect(BALANCE_SPACING_MS).toBeGreaterThanOrEqual(1100);
  });

  it('retries a 429 from this route without slowing the shared limiter, which an ordinary route still does', async () => {
    const t = balanceClient([429, 429, 'ok']);
    await expect(t.client.balance(auth)).resolves.toBeDefined();
    expect(t.calls()).toBe(3); // retried, as any 429 is
    expect(t.events).toEqual(['succeeded']); // never 'throttled'
    const events: string[] = [];
    const ordinary = new KalshiPublicClient({
      environment: 'production',
      sleep: async () => undefined,
      limiter: { acquire: async () => undefined, throttled: () => events.push('throttled') },
      fetch: async () => new Response(JSON.stringify({ api_keys: [] }), { status: events.length === 0 ? 429 : 200 }),
    });
    await ordinary.apiKeys(auth);
    expect(events).toEqual(['throttled']);
  });

  it('reads the cash of one shard for the primary account (subaccount=0 and exchange_index), signed without the query, spaced with the other balance reads', async () => {
    const urls: string[] = [];
    const sleeps: number[] = [];
    const clock = { ms: 1_000_000 };
    const client = new KalshiPublicClient({
      environment: 'production',
      now: () => clock.ms,
      sleep: async (ms) => void sleeps.push(ms),
      limiter: { acquire: async () => undefined },
      fetch: async (url, init) => {
        urls.push(url);
        expect(signedFor({ url, headers: (init?.headers ?? {}) as Record<string, string> }, '/trade-api/v2/portfolio/balance')).toBe(true);
        return new Response(JSON.stringify(syntheticBalance({ balance_dollars: '9.0000' })), { status: 200 });
      },
    });
    const [a, b] = await Promise.all([client.shardBalance(auth, 2), client.shardBalance(auth, 3)]);
    expect([a.balance, b.balance]).toEqual([9_000_000, 9_000_000]);
    expect(urls.map((u) => new URL(u).search)).toEqual(['?subaccount=0&exchange_index=2', '?subaccount=0&exchange_index=3']);
    expect(sleeps).toEqual([BALANCE_SPACING_MS]); // the second waited for the first (one at a time)
    for (const bad of [-1, 1.5, 1001, Number.NaN]) await expect(client.shardBalance(auth, bad)).rejects.toThrow(RangeError);
    expect(urls).toHaveLength(2);
  });

  it('shares a shard read in flight, but a fresh read never joins one: it gets a read of its own, after it', async () => {
    let calls = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const client = new KalshiPublicClient({
      environment: 'production',
      sleep: async () => undefined,
      limiter: { acquire: async () => undefined },
      fetch: async () => {
        calls += 1;
        if (calls === 1) await gate;
        return new Response(JSON.stringify(syntheticBalance({ balance_dollars: '9.0000' })), { status: 200 });
      },
    });
    const first = client.shardBalance(auth, 2);
    await new Promise((r) => setTimeout(r, 5)); // the first is in flight
    const joined = client.shardBalance(auth, 2);
    const fresh = client.shardBalance(auth, 2, Priority.Interactive, { fresh: true });
    const other = client.shardBalance(auth, 3);
    expect(joined).toBe(first);
    expect(fresh).not.toBe(first);
    open();
    await Promise.all([first, fresh, other]);
    expect(calls).toBe(3); // the first (shared with `joined`), the fresh one and shard 3's
    // Afterwards a plain read starts a new call, as before.
    await client.shardBalance(auth, 2);
    expect(calls).toBe(4);
  });

  it('runs balance() and the shard reads through one queue: one at a time, spaced, whichever asks', async () => {
    let active = 0;
    let most = 0;
    const sleeps: number[] = [];
    const clock = { ms: 1_000_000 };
    const client = new KalshiPublicClient({
      environment: 'production',
      now: () => clock.ms,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.ms += ms;
      },
      limiter: { acquire: async () => undefined },
      fetch: async () => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return new Response(JSON.stringify(syntheticBalance()), { status: 200 });
      },
    });
    await Promise.all([client.balance(auth), client.shardBalance(auth, 2), client.balance(auth), client.shardBalance(auth, 0)]);
    expect(most).toBe(1);
    expect(sleeps).toEqual([BALANCE_SPACING_MS, BALANCE_SPACING_MS]); // balance() was shared, so three reads, two waits
  });
});
