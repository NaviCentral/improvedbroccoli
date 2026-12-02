import { generateKeyPairSync } from 'node:crypto';
import { KALSHI_BASE_URLS, loadSigner } from '@improvedbroccoli/kalshi-sign';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClockOffset } from './kalshi/clock-offset';
import { Priority, TokenBucket } from './kalshi/rate-limiter';
import type { RestLine } from './kalshi/rest-recorder';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './kalshi/synthetic';
import {
  BAD_REST_ENVIRONMENT,
  BAD_REST_SYNTHETIC,
  createKalshiRest,
  createPerpsRest,
  NO_SIMULATED_REST,
  ORDER_READ_TOKENS_PER_SECOND,
  orderTransport,
  PERPS_READ_TOKENS_PER_SECOND,
  READ_TOKENS_PER_SECOND,
  WRONG_SIMULATED_REST,
} from './rest-wiring';

const noLog = (): void => undefined;
const TICKER = 'KXSYNBUSY-TODAY-T50';
type Environment = 'production';

/** The global `fetch`, replaced by a spy that answers an empty object and so can never reach a network. */
function stubGlobalFetch() {
  const spy = vi.fn(async (_url: unknown, _init?: unknown) => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a real run', () => {
  it('gives the client the production environment', () => {
    const environment: Environment = 'production';
    stubGlobalFetch();
    const { client } = createKalshiRest({ environment, synthetic: false, log: noLog });
    expect(client.environment).toBe(environment);
  });

  it("sends a production request to Kalshi's documented address, with the global fetch", async () => {
    const environment: Environment = 'production';
    const spy = stubGlobalFetch();
    const { client } = createKalshiRest({ environment, synthetic: false, log: noLog });
    await client.get('/exchange/status');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toBe(`${KALSHI_BASE_URLS[environment]}/exchange/status`);
  });

  it('refuses a simulated Kalshi it was given', () => {
    stubGlobalFetch();
    const fake = new SyntheticKalshi({ environment: 'production' });
    expect(() => createKalshiRest({ environment: 'production', synthetic: false, fake, log: noLog })).toThrow(WRONG_SIMULATED_REST);
  });
});

describe('a simulated run', () => {
  it('gives the client the production environment', () => {
    const environment: Environment = 'production';
    const fake = new SyntheticKalshi({ environment });
    const { client } = createKalshiRest({ environment, synthetic: true, fake, log: noLog });
    expect(client.environment).toBe(environment);
  });

  it("uses the fake's fetch and the simulated address, and a call reaches the fake", async () => {
    const global = stubGlobalFetch();
    const fake = new SyntheticKalshi({ environment: 'production' });
    const seen: string[] = [];
    const real = fake.fetch;
    vi.spyOn(fake, 'fetch').mockImplementation(async (url, init) => {
      seen.push(String(url));
      return real(url, init);
    });
    const { client } = createKalshiRest({ environment: 'production', synthetic: true, fake, log: noLog });
    const market = await client.market(TICKER);
    expect(market.ticker).toBe(TICKER);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.startsWith(`${SYNTHETIC_BASE_URL}/`)).toBe(true);
    expect(global).not.toHaveBeenCalled();
  });

  it('throws without the simulated Kalshi', () => {
    stubGlobalFetch(); // so nothing here could reach a network
    expect(() => createKalshiRest({ environment: 'production', synthetic: true, fake: undefined, log: noLog })).toThrow(NO_SIMULATED_REST);
  });

  it.each<unknown>([null, {}, { environment: 'production' }, { environment: 'production', fetch: 'not a function' }, { environment: 'production', fetch: null }])(
    'throws for a fake that is %j (null, or with no fetch of its own), never leaving the client on the global fetch',
    (fake) => {
      stubGlobalFetch();
      expect(() => createKalshiRest({ environment: 'production', synthetic: true, fake: fake as never, log: noLog })).toThrow(NO_SIMULATED_REST);
    },
  );

  it("refuses a simulated Kalshi made for another environment", () => {
    const fake = new SyntheticKalshi({ environment: 'demo' as unknown as Environment });
    expect(() => createKalshiRest({ environment: 'production', synthetic: true, fake, log: noLog })).toThrow(WRONG_SIMULATED_REST);
  });
});

describe('bad values', () => {
  it.each<unknown>(['demo', 'Demo', 'prod', '', undefined, null, 1, {}])('refuses the environment %j, with a fixed phrase', (environment) => {
    stubGlobalFetch();
    const fake = new SyntheticKalshi({ environment: 'production' });
    for (const synthetic of [false, true]) {
      expect(() => createKalshiRest({ environment: environment as never, synthetic, fake: synthetic ? fake : undefined, log: noLog })).toThrow(BAD_REST_ENVIRONMENT);
    }
  });

  it.each<unknown>(['true', 'false', 0, 1, undefined, null, {}])('refuses a synthetic that is %j, with a fixed phrase', (synthetic) => {
    stubGlobalFetch();
    const fake = new SyntheticKalshi({ environment: 'production' });
    expect(() => createKalshiRest({ environment: 'production', synthetic: synthetic as never, fake, log: noLog })).toThrow(BAD_REST_SYNTHETIC);
  });

  it('says only fixed phrases that carry no address: the constants, the errors thrown and the lines logged', () => {
    stubGlobalFetch();
    const lines: string[] = [];
    const log = (l: string): void => void lines.push(l);
    const thrown: string[] = [];
    const attempt = (run: () => unknown): void => {
      try {
        run();
      } catch (e) {
        thrown.push((e as Error).message);
      }
    };
    const otherFake = new SyntheticKalshi({ environment: 'demo' as unknown as Environment });
    const prodFake = new SyntheticKalshi({ environment: 'production' });
    attempt(() => createKalshiRest({ environment: 'prod' as never, synthetic: false, log }));
    attempt(() => createKalshiRest({ environment: 'production', synthetic: 'yes' as never, log }));
    attempt(() => createKalshiRest({ environment: 'production', synthetic: true, log }));
    attempt(() => createKalshiRest({ environment: 'production', synthetic: true, fake: otherFake, log }));
    attempt(() => createKalshiRest({ environment: 'production', synthetic: false, fake: prodFake, log }));
    createKalshiRest({ environment: 'production', synthetic: false, log });
    createKalshiRest({ environment: 'production', synthetic: true, fake: prodFake, log });
    expect(thrown).toEqual([BAD_REST_ENVIRONMENT, BAD_REST_SYNTHETIC, NO_SIMULATED_REST, WRONG_SIMULATED_REST, WRONG_SIMULATED_REST]);
    expect(lines).toHaveLength(2);
    const hosts = [...Object.values(KALSHI_BASE_URLS), SYNTHETIC_BASE_URL].map((u) => new URL(u).host);
    for (const text of [BAD_REST_ENVIRONMENT, BAD_REST_SYNTHETIC, NO_SIMULATED_REST, WRONG_SIMULATED_REST, ...thrown, ...lines]) {
      expect(text).not.toMatch(/https?:|\/\/|\d{2,}/);
      for (const host of hosts) expect(text).not.toContain(host);
      expect(text).not.toContain(TICKER);
    }
  });
});

describe('the limiter', () => {
  it('runs at the owner\'s rate, 100 tokens a second, and is one limiter per run', () => {
    expect(READ_TOKENS_PER_SECOND).toBe(100);
    const a = createKalshiRest({ environment: 'production', synthetic: true, fake: new SyntheticKalshi({ environment: 'production' }), log: noLog });
    const b = createKalshiRest({ environment: 'production', synthetic: true, fake: new SyntheticKalshi({ environment: 'production' }), log: noLog });
    expect(a.limiter).toBeInstanceOf(TokenBucket);
    expect(a.limiter.currentRate).toBe(100);
    expect(a.limiter).not.toBe(b.limiter);
  });

  it('lets 10 reads of 10 tokens through at once, then one every tenth of a second', async () => {
    vi.useFakeTimers();
    const { limiter } = createKalshiRest({ environment: 'production', synthetic: true, fake: new SyntheticKalshi({ environment: 'production' }), log: noLog });
    for (let i = 0; i < 10; i++) await limiter.acquire(10);
    let eleventh = false;
    void limiter.acquire(10).then(() => (eleventh = true));
    await vi.advanceTimersByTimeAsync(80);
    expect(eleventh).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    expect(eleventh).toBe(true);
  });

  it("is the one the client's requests take from, and it hears the successes", async () => {
    const fake = new SyntheticKalshi({ environment: 'production' });
    const { client, limiter } = createKalshiRest({ environment: 'production', synthetic: true, fake, log: noLog });
    const acquire = vi.spyOn(limiter, 'acquire');
    const succeeded = vi.spyOn(limiter, 'succeeded');
    await client.market(TICKER);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire.mock.calls[0]![0]).toBe(10);
    expect(acquire.mock.calls[0]![1]).toBe(Priority.Interactive);
    expect(succeeded).toHaveBeenCalledTimes(1);
  });
});

describe('a real run: the limiter and the warnings', () => {
  it("takes the client's requests from its one limiter", async () => {
    const spy = stubGlobalFetch();
    const { client, limiter } = createKalshiRest({ environment: 'production', synthetic: false, log: noLog });
    expect(limiter.currentRate).toBe(100);
    const acquire = vi.spyOn(limiter, 'acquire');
    await client.get('/exchange/status');
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire.mock.calls[0]![0]).toBe(10);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('halves the limiter\'s rate when Kalshi answers 429, then retries and succeeds', async () => {
    // The client's retry pause is not an option of createKalshiRest, so the real pause is taken (about 0.7 s: 500 ms of backoff, then
    // 200 ms for the limiter to refill at the halved rate). The stub answers every request, so nothing reaches the network.
    const ratesAtRequest: number[] = [];
    let limiterSeen: { currentRate: number } | undefined;
    const answers = [429, 200];
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => {
      ratesAtRequest.push(limiterSeen!.currentRate);
      return new Response('{}', { status: answers.shift() ?? 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', spy);
    const { client, limiter } = createKalshiRest({ environment: 'production', synthetic: false, log: noLog });
    limiterSeen = limiter;
    await client.get('/exchange/status');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(ratesAtRequest).toEqual([100, 50]); // halved by the 429, before the retry went out
    expect(limiter.currentRate).toBeGreaterThanOrEqual(50); // the success then lets it creep back up, by 0.5 only
    expect(limiter.currentRate).toBeLessThan(51);
  });

  it("passes the warning callback to the client", async () => {
    const warnings: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ series: [{}] }), { status: 200 })));
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, onWarning: (w) => warnings.push(w), log: noLog });
    expect(await client.seriesList()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^series\[0\] skipped/);
  });
});

describe('a simulated run: the warnings', () => {
  it('passes the warning callback to the client', async () => {
    const fake = new SyntheticKalshi({ environment: 'production' });
    vi.spyOn(fake, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ series: [{}] }), { status: 200 }));
    const warnings: string[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: true, fake, onWarning: (w) => warnings.push(w), log: noLog });
    expect(await client.seriesList()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});

// Step 9c-i: a real run's answers tell the clock offset their `Date` header; a simulated run's never do.
describe('the clock option', () => {
  const DATE = 'Thu, 19 Nov 2026 12:00:00 GMT';
  const dated = () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json', Date: DATE } });

  it("a real run's answers feed the clock with their Date header, and the answer is unchanged", async () => {
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => dated());
    vi.stubGlobal('fetch', spy);
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, log: noLog });
    expect(clock.offsetMs()).toBeUndefined(); // nothing is measured by building the client
    const before = Date.now();
    expect(await client.get('/exchange/status')).toEqual({});
    const after = Date.now();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
    const [date, sent, received] = observe.mock.calls[0]!;
    expect(date).toBe(DATE);
    expect(sent).toBeGreaterThanOrEqual(before);
    expect(received).toBeGreaterThanOrEqual(sent);
    expect(received).toBeLessThanOrEqual(after);
    const offset = clock.offsetMs();
    expect(offset).toBeDefined();
    expect(Math.abs(offset! - (Date.parse(DATE) + 500 - (before + after) / 2))).toBeLessThan(10_000);
  });

  it('keeps the global fetch, the exact address and the very same request', async () => {
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => dated());
    vi.stubGlobal('fetch', spy);
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock: new ClockOffset(), log: noLog });
    await client.get('/exchange/status');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toBe(`${KALSHI_BASE_URLS.production}/exchange/status`);
    expect((spy.mock.calls[0]![1] as { redirect?: string }).redirect).toBe('error');
  });

  it('feeds the clock from every client call, a refused status included', async () => {
    const answers = [404, 200];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: answers.shift() ?? 200, headers: { Date: DATE } })));
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, log: noLog });
    await expect(client.get('/exchange/status')).rejects.toThrow();
    expect(observe).toHaveBeenCalledTimes(1);
    await client.get('/exchange/status');
    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('measures nothing without a clock, and the client still works', async () => {
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => dated());
    vi.stubGlobal('fetch', spy);
    const unused = new ClockOffset();
    const observe = vi.spyOn(unused, 'observe');
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, log: noLog });
    expect(await client.get('/exchange/status')).toEqual({});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(observe).not.toHaveBeenCalled();
    expect(unused.offsetMs()).toBeUndefined();
  });

  it("a simulated run never wraps the fake's fetch: it measures nothing and never reaches the global fetch", async () => {
    const global = stubGlobalFetch();
    const fake = new SyntheticKalshi({ environment: 'production' });
    const fakeFetch = vi.spyOn(fake, 'fetch').mockImplementation(async () => dated());
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const { client } = createKalshiRest({ environment: 'production', synthetic: true, fake, clock, log: noLog });
    expect(await client.get('/exchange/status')).toEqual({});
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(observe).not.toHaveBeenCalled();
    expect(clock.offsetMs()).toBeUndefined();
    expect(global).not.toHaveBeenCalled();
  });

  describe('signing', () => {
    const KEY_ID = '11111111-2222-3333-4444-555555555551';
    const signer = loadSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const PC_NOW = Date.parse('2026-01-01T00:00:00Z'); // far from DATE, so Kalshi's time and the PC's are told apart
    const KALSHI_AT_SAMPLE = Date.parse(DATE) + 500; // the offset puts the PC's frozen time at the middle of the header's second
    const timestampOf = (call: unknown[] | undefined): string => ((call![1] as { headers: Record<string, string> }).headers)['KALSHI-ACCESS-TIMESTAMP']!;

    /** Only `Date` is frozen: the PC's time stands still, so a zero-length sample gives an exact offset. */
    const freezePc = (): void => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(PC_NOW);
    };

    it("signs a real run's reads with Kalshi's time once the clock has a sample, not the PC's", async () => {
      freezePc();
      const spy = vi.fn(async (_url: unknown, _init?: unknown) => new Response(JSON.stringify({ api_keys: [] }), { status: 200, headers: { Date: DATE } }));
      vi.stubGlobal('fetch', spy);
      const clock = new ClockOffset();
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, log: noLog });
      await client.get('/exchange/status'); // an unsigned read gives the first sample
      expect(clock.offsetMs()).toBe(KALSHI_AT_SAMPLE - PC_NOW);
      await client.apiKeys({ signer, keyId: KEY_ID });
      const stamp = timestampOf(spy.mock.calls[1]);
      expect(stamp).toBe(String(KALSHI_AT_SAMPLE));
      expect(stamp).toBe(String(clock.kalshiNow()));
      expect(stamp).not.toBe(String(PC_NOW));
    });

    it("signs with the PC's time before the clock has a sample", async () => {
      freezePc();
      const spy = vi.fn(async (_url: unknown, _init?: unknown) => new Response(JSON.stringify({ api_keys: [] }), { status: 200 })); // no Date header
      vi.stubGlobal('fetch', spy);
      const clock = new ClockOffset();
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, log: noLog });
      await client.apiKeys({ signer, keyId: KEY_ID });
      expect(clock.offsetMs()).toBeUndefined();
      expect(timestampOf(spy.mock.calls[0])).toBe(String(PC_NOW));
    });

    it("asks the clock afresh at each signature: a later sample changes the next read's time", async () => {
      freezePc();
      const spy = vi.fn(async (_url: unknown, _init?: unknown) => new Response(JSON.stringify({ api_keys: [] }), { status: 200, headers: { Date: DATE } }));
      vi.stubGlobal('fetch', spy);
      const clock = new ClockOffset();
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, log: noLog });
      await client.apiKeys({ signer, keyId: KEY_ID }); // signed before its own answer is measured: the PC's time
      expect(timestampOf(spy.mock.calls[0])).toBe(String(PC_NOW));
      await client.apiKeys({ signer, keyId: KEY_ID }); // the first answer's sample is in
      expect(timestampOf(spy.mock.calls[1])).toBe(String(KALSHI_AT_SAMPLE));
    });

    it("without a clock, a real run signs with the PC's time", async () => {
      freezePc();
      const spy = vi.fn(async (_url: unknown, _init?: unknown) => new Response(JSON.stringify({ api_keys: [] }), { status: 200, headers: { Date: DATE } }));
      vi.stubGlobal('fetch', spy);
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, log: noLog });
      await client.apiKeys({ signer, keyId: KEY_ID });
      await client.apiKeys({ signer, keyId: KEY_ID });
      expect(timestampOf(spy.mock.calls[0])).toBe(String(PC_NOW));
      expect(timestampOf(spy.mock.calls[1])).toBe(String(PC_NOW));
    });
  });

  it('is still refused with a simulated Kalshi in a real run, and logs nothing more', () => {
    stubGlobalFetch();
    const lines: string[] = [];
    const fake = new SyntheticKalshi({ environment: 'production' });
    expect(() => createKalshiRest({ environment: 'production', synthetic: false, fake, clock: new ClockOffset(), log: (l) => lines.push(l) })).toThrow(WRONG_SIMULATED_REST);
    createKalshiRest({ environment: 'production', synthetic: false, clock: new ClockOffset(), log: (l) => lines.push(l) });
    expect(lines).toEqual(['Kalshi REST: Kalshi address']);
  });
});

// Step 10b: the order path's reads are told to `recordRest`, outside the clock's wrapper; market reads are not, unless the order path's tier marked them (KaDesk's decision 65 point 2).
describe('the recordRest option', () => {
  const DATE = 'Thu, 19 Nov 2026 12:00:00 GMT';
  const BODY = '{"ts":"2026-11-19T12:00:00Z"}';
  const answer = () => new Response(BODY, { status: 200, headers: { 'Content-Type': 'application/json', Date: DATE } });

  it('records an order-path read of a real run: the path and query without the host, the status and the text, and the answer is unchanged', async () => {
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => answer());
    vi.stubGlobal('fetch', spy);
    const lines: RestLine[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, recordRest: (l) => lines.push(l), log: noLog });
    expect(await client.get('/exchange/user_data_timestamp', { limit: 5 })).toEqual({ ts: '2026-11-19T12:00:00Z' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.method).toBe('GET');
    expect(line.path).toBe(`${new URL(KALSHI_BASE_URLS.production).pathname}/exchange/user_data_timestamp?limit=5`);
    expect(line.path).not.toContain('//');
    expect(line.status).toBe(200);
    expect(line.m).toBe(BODY);
    expect(line.err).toBeUndefined();
    expect(line.ms).toBeGreaterThanOrEqual(0);
    // Never a header: no field of a line carries the request's headers.
    expect(JSON.stringify(line)).not.toMatch(/KALSHI-ACCESS|signature/i);
  });

  it('does not record a market read', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => answer()));
    const lines: RestLine[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, recordRest: (l) => lines.push(l), log: noLog });
    await client.get('/exchange/schedule');
    await client.get('/markets', { limit: 1 });
    expect(lines).toEqual([]);
  });

  it('records the exchange status, which the gateway reads before every order (KaDesk\'s decision 49 point 1)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => answer()));
    const lines: RestLine[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, recordRest: (l) => lines.push(l), log: noLog });
    await client.get('/exchange/status');
    expect(lines).toHaveLength(1);
    expect(lines[0]!.path).toBe('/trade-api/v2/exchange/status');
  });

  // KaDesk's decision 65 point 2: the order path's tier marks its market and fee reads; the same routes read by anyone else stay unrecorded.
  describe('the order path\'s reads of the shared routes (KaDesk\'s decision 65 point 2)', () => {
    const MARKET = '{"market":{"ticker":"T","event_ticker":"E"}}';
    const marketAnswer = () => new Response(MARKET, { status: 200, headers: { 'Content-Type': 'application/json', Date: DATE } });

    it('records the market, event, series and fee reads made at the Orders priority, with method, path, status, text and time', async () => {
      const spy = vi.fn(async (_url: unknown, _init?: unknown) => marketAnswer());
      vi.stubGlobal('fetch', spy);
      const lines: RestLine[] = [];
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock: new ClockOffset(), recordRest: (l) => lines.push(l), log: noLog });
      await client.marketRaw('T', Priority.Orders);
      await client.get('/series/S', {}, Priority.Orders);
      await client.get('/series/fee_changes', { series_ticker: 'S' }, Priority.Orders);
      await client.get('/events/E', { with_nested_markets: 'true' }, Priority.Orders);
      await client.get('/events/fee_changes', { event_ticker: 'E' }, Priority.Orders);
      const base = new URL(KALSHI_BASE_URLS.production).pathname;
      expect(lines.map((l) => l.path)).toEqual([
        `${base}/markets/T`,
        `${base}/series/S`,
        `${base}/series/fee_changes?series_ticker=S`,
        `${base}/events/E?with_nested_markets=true`,
        `${base}/events/fee_changes?event_ticker=E`,
      ]);
      for (const l of lines) {
        expect(Object.keys(l).sort()).toEqual(['atMs', 'method', 'ms', 'm', 'path', 'status'].sort());
        expect(l.method).toBe('GET');
        expect(l.status).toBe(200);
        expect(l.m).toBe(MARKET);
        expect(l.ms).toBeGreaterThanOrEqual(0);
      }
    });

    it('records none of them at the Interactive or the Background priority (the catalog, the views, the ticket, the ladder)', async () => {
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => marketAnswer()));
      const lines: RestLine[] = [];
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, recordRest: (l) => lines.push(l), log: noLog });
      await client.marketRaw('T', Priority.Interactive);
      await client.marketRaw('T', Priority.Background);
      await client.market('T');
      await client.get('/series/S');
      await client.get('/events/E', {}, Priority.Interactive);
      await client.get('/markets', { limit: 1 }, Priority.Background);
      expect(lines).toEqual([]);
    });

    it('leaves the other routes at the Orders priority to their routes: candle, order book, list and other reads are not recorded, the exchange status is', async () => {
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => marketAnswer()));
      const lines: RestLine[] = [];
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, recordRest: (l) => lines.push(l), log: noLog });
      await client.get('/series/S/markets/T/candlesticks', { period_interval: 1 }, Priority.Orders);
      await client.get('/series/S/events/E/candlesticks', { period_interval: 1 }, Priority.Orders);
      await client.get('/markets/T/candlesticks', {}, Priority.Orders);
      await client.get('/markets/T/orderbook', {}, Priority.Orders);
      await client.get('/markets', { limit: 1 }, Priority.Orders);
      await client.get('/events', { limit: 1 }, Priority.Orders);
      await client.get('/series', {}, Priority.Orders);
      await client.get('/historical/markets/T', {}, Priority.Orders);
      await client.get('/exchange/schedule', {}, Priority.Orders);
      await client.get('/exchange/status', {}, Priority.Interactive);
      expect(lines.map((l) => l.path)).toEqual(['/trade-api/v2/exchange/status']);
    });

    it('sends the request without the mark and with the signed headers, and no header reaches the line', async () => {
      const spy = vi.fn(async (_url: unknown, _init?: unknown) => marketAnswer());
      vi.stubGlobal('fetch', spy);
      const lines: RestLine[] = [];
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, recordRest: (l) => lines.push(l), log: noLog });
      const signer = loadSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
      await client.get('/markets/T', {}, Priority.Orders, { signer, keyId: '11111111-2222-3333-4444-555555555551' });
      expect(lines).toHaveLength(1);
      const init = spy.mock.calls[0]![1] as { headers: Record<string, string>; redirect?: string };
      expect('recordMark' in init).toBe(false);
      expect(init.redirect).toBe('error');
      expect(Object.keys(init.headers).sort()).toEqual(['Accept', 'KALSHI-ACCESS-KEY', 'KALSHI-ACCESS-SIGNATURE', 'KALSHI-ACCESS-TIMESTAMP', 'User-Agent'].sort());
      expect(JSON.stringify(lines)).not.toMatch(/KALSHI-ACCESS|11111111-2222|signature/i);
    });

    it('records a failed marked read and the client still throws its own error', async () => {
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => new Response('{"error":"no"}', { status: 404 })));
      const lines: RestLine[] = [];
      const { client } = createKalshiRest({ environment: 'production', synthetic: false, recordRest: (l) => lines.push(l), log: noLog });
      await expect(client.marketRaw('T', Priority.Orders)).rejects.toMatchObject({ name: 'KalshiHttpError', status: 404 });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ status: 404, m: '{"error":"no"}' });
    });

    it('records nothing in a simulated run, marked or not', async () => {
      stubGlobalFetch();
      const fake = new SyntheticKalshi({ environment: 'production' });
      const fakeFetch = vi.spyOn(fake, 'fetch').mockImplementation(async () => marketAnswer());
      const lines: RestLine[] = [];
      const { client } = createKalshiRest({ environment: 'production', synthetic: true, fake, recordRest: (l) => lines.push(l), log: noLog });
      await client.get('/markets/T', {}, Priority.Orders);
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      expect(lines).toEqual([]);
    });
  });

  it('records nothing without the option, and the client works as before', async () => {
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => answer());
    vi.stubGlobal('fetch', spy);
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, log: noLog });
    expect(await client.get('/exchange/user_data_timestamp')).toEqual({ ts: '2026-11-19T12:00:00Z' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('with a clock too: the clock still measures the answer (the Date header, sent and received times) and the line is recorded', async () => {
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => answer());
    vi.stubGlobal('fetch', spy);
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const lines: RestLine[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, recordRest: (l) => lines.push(l), log: noLog });
    const before = Date.now();
    expect(await client.get('/exchange/user_data_timestamp')).toEqual({ ts: '2026-11-19T12:00:00Z' });
    const after = Date.now();
    expect(spy).toHaveBeenCalledTimes(1); // one request, however many wrappers
    expect(observe).toHaveBeenCalledTimes(1);
    const [date, sent, received] = observe.mock.calls[0]!;
    expect(date).toBe(DATE);
    expect(sent).toBeGreaterThanOrEqual(before);
    expect(received).toBeGreaterThanOrEqual(sent);
    expect(received).toBeLessThanOrEqual(after);
    expect(clock.offsetMs()).toBeDefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.m).toBe(BODY);
  });

  it('with a clock: a market read still measures the clock and records nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => answer()));
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const lines: RestLine[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, recordRest: (l) => lines.push(l), log: noLog });
    await client.get('/markets', { limit: 1 });
    expect(observe).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it("the clock's received time is taken when the headers come, before the body is read: the recording wrapper is outside the clock's", async () => {
    const T0 = Date.parse(DATE);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    // The headers answer at once; the body arrives only when the gate is opened.
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => {
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          await gate;
          c.enqueue(new TextEncoder().encode(BODY));
          c.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', Date: DATE } });
    });
    vi.stubGlobal('fetch', spy);
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const lines: RestLine[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, recordRest: (l) => lines.push(l), log: noLog });
    const pending = client.get('/exchange/user_data_timestamp');
    await new Promise<void>((r) => setImmediate(r)); // the headers have come; the body has not
    expect(spy).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1); // measured already, with the body still unread
    expect(lines).toEqual([]);
    vi.setSystemTime(T0 + 5000);
    open();
    expect(await pending).toEqual({ ts: '2026-11-19T12:00:00Z' });
    expect(observe).toHaveBeenCalledTimes(1);
    const [date, sent, received] = observe.mock.calls[0]!;
    expect(date).toBe(DATE);
    expect(sent).toBe(T0);
    expect(received).toBe(T0); // not T0 + 5000: the body's wait is not in it
    expect(lines).toHaveLength(1);
    expect(lines[0]!.m).toBe(BODY);
    expect(lines[0]!.ms).toBe(5000); // the recording's own time does include the body
  });

  it('does not record a signed portfolio read that is not on the order path, through the same client', async () => {
    const spy = vi.fn(async (_url: unknown, _init?: unknown) => new Response('{"settlements":[],"cursor":""}', { status: 200, headers: { Date: DATE } }));
    vi.stubGlobal('fetch', spy);
    const lines: RestLine[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock: new ClockOffset(), recordRest: (l) => lines.push(l), log: noLog });
    const signer = loadSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const auth = { signer, keyId: '11111111-2222-3333-4444-555555555551' };
    expect(await client.settlementsPage(auth, { subaccount: 0 })).toEqual({ items: [], cursor: '' });
    expect(await client.depositsPage(auth, {})).toEqual({ items: [], cursor: '' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(String(spy.mock.calls[0]![0])).toContain('/portfolio/settlements');
    expect(lines).toEqual([]);
  });

  it("keeps the signing time from the clock when a recorder is given", async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => new Response('{"api_keys":[]}', { status: 200, headers: { Date: DATE } })));
    const clock = new ClockOffset();
    const signNow = vi.spyOn(clock, 'signNow');
    const { client } = createKalshiRest({ environment: 'production', synthetic: false, clock, recordRest: () => undefined, log: noLog });
    const signer = loadSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    await client.apiKeys({ signer, keyId: '11111111-2222-3333-4444-555555555551' });
    expect(signNow).toHaveBeenCalledTimes(1);
  });

  it('a recorder that throws changes nothing for the client', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, _init?: unknown) => answer()));
    const { client } = createKalshiRest({
      environment: 'production',
      synthetic: false,
      recordRest: () => {
        throw new Error('recorder');
      },
      log: noLog,
    });
    expect(await client.get('/exchange/user_data_timestamp')).toEqual({ ts: '2026-11-19T12:00:00Z' });
  });

  it("a simulated run never records, whatever it is given, and logs nothing more", async () => {
    const global = stubGlobalFetch();
    const fake = new SyntheticKalshi({ environment: 'production' });
    const fakeFetch = vi.spyOn(fake, 'fetch').mockImplementation(async () => answer());
    const lines: RestLine[] = [];
    const logged: string[] = [];
    const { client } = createKalshiRest({ environment: 'production', synthetic: true, fake, recordRest: (l) => lines.push(l), log: (l) => logged.push(l) });
    await client.get('/exchange/user_data_timestamp');
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
    expect(global).not.toHaveBeenCalled();
    expect(logged).toEqual(['Kalshi REST: simulated Kalshi']);
  });
});

describe('logs', () => {
  it('are fixed phrases with no address and no ticker', async () => {
    const lines: string[] = [];
    const fake = new SyntheticKalshi({ environment: 'production' });
    stubGlobalFetch();
    createKalshiRest({ environment: 'production', synthetic: false, log: (l) => lines.push(l) });
    createKalshiRest({ environment: 'production', synthetic: true, fake, log: (l) => lines.push(l) });
    expect(lines).toEqual(['Kalshi REST: Kalshi address', 'Kalshi REST: simulated Kalshi']);
  });

  it('that throw never stop the client from being built, in a real run or a simulated one', async () => {
    stubGlobalFetch();
    const log = vi.fn((_line: string): void => {
      throw new Error('log');
    });
    let real: ReturnType<typeof createKalshiRest> | undefined;
    expect(() => (real = createKalshiRest({ environment: 'production', synthetic: false, log }))).not.toThrow();
    expect(real!.client.environment).toBe('production');
    expect(real!.limiter.currentRate).toBe(100);
    expect(log).toHaveBeenCalledTimes(1);
    const fake = new SyntheticKalshi({ environment: 'production' });
    let simulated: ReturnType<typeof createKalshiRest> | undefined;
    expect(() => (simulated = createKalshiRest({ environment: 'production', synthetic: true, fake, log }))).not.toThrow();
    expect((await simulated!.client.market(TICKER)).ticker).toBe(TICKER);
    expect(log).toHaveBeenCalledTimes(2);
  });
});

// The order client's own read bucket and the catalog's together stay within Kalshi's Basic read budget of 200 tokens a second.
describe("the order client's read budget", () => {
  it('is 50 tokens a second, and with the catalog\'s 100 stays within Kalshi\'s Basic 200', () => {
    expect(ORDER_READ_TOKENS_PER_SECOND).toBe(50);
    expect(ORDER_READ_TOKENS_PER_SECOND + READ_TOKENS_PER_SECOND).toBeLessThanOrEqual(200);
  });
});

// Where the order client talks: Kalshi's own address and the global fetch in a real run, the simulated Kalshi's in a simulated one, never a mix.
describe("the order client's transport", () => {
  const init = { method: 'GET' as const, headers: {}, redirect: 'error' as const };

  it("a real production run gets Kalshi's address and the global fetch", async () => {
    const environment: Environment = 'production';
    const global = stubGlobalFetch();
    const t = orderTransport({ environment, synthetic: false });
    expect(t.baseUrl).toBe(KALSHI_BASE_URLS[environment]);
    const url = `${t.baseUrl}/portfolio/orders`;
    await t.fetch(url, init);
    expect(global).toHaveBeenCalledTimes(1);
    expect(global).toHaveBeenCalledWith(url, init);
    expect(global.mock.calls[0]![0]).toBe(url); // the exact address
    expect(global.mock.calls[0]![1]).toBe(init); // the very same init: the signed headers, the method and the body of every order
  });

  it("a simulated run gets the simulated address and the fake's fetch, and never the global one", async () => {
    const global = stubGlobalFetch();
    const fake = new SyntheticKalshi({ environment: 'production' });
    const spy = vi.spyOn(fake, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
    const t = orderTransport({ environment: 'production', synthetic: true, fake });
    expect(t.baseUrl).toBe(SYNTHETIC_BASE_URL);
    const url = `${t.baseUrl}/x`;
    await t.fetch(url, init);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(url, init);
    expect(spy.mock.calls[0]![0]).toBe(url);
    expect(spy.mock.calls[0]![1]).toBe(init);
    expect(global).not.toHaveBeenCalled();
  });

  it('refuses what createKalshiRest refuses, with the same messages', () => {
    const fake = new SyntheticKalshi({ environment: 'production' });
    expect(() => orderTransport({ environment: 'staging' as never, synthetic: false })).toThrow(BAD_REST_ENVIRONMENT);
    expect(() => orderTransport({ environment: 'production', synthetic: 'yes' as never })).toThrow(BAD_REST_SYNTHETIC);
    expect(() => orderTransport({ environment: 'production', synthetic: true })).toThrow(NO_SIMULATED_REST);
    // A null fake and a fake with no fetch of its own, each with the run's own environment so only the fake check can refuse it.
    for (const bad of [null, {}, { environment: 'production' }, { environment: 'production', fetch: 'not a function' }, { environment: 'production', fetch: null }]) {
      expect(() => orderTransport({ environment: 'production', synthetic: true, fake: bad as never })).toThrow(NO_SIMULATED_REST);
    }
    const other = new SyntheticKalshi({ environment: 'demo' as unknown as Environment });
    expect(() => orderTransport({ environment: 'production', synthetic: true, fake: other })).toThrow(WRONG_SIMULATED_REST);
    expect(() => orderTransport({ environment: 'production', synthetic: false, fake })).toThrow(WRONG_SIMULATED_REST);
  });
});

describe('the perps client (createPerpsRest)', () => {
  const sim = () => new SyntheticKalshi({ environment: 'production' });
  it.each<unknown>(['demo', 'Demo', 'prod', '', undefined, null, 1, {}])('refuses the environment %j, real or simulated, with a fixed phrase', (environment) => {
    stubGlobalFetch();
    for (const synthetic of [false, true]) expect(() => createPerpsRest({ environment: environment as never, synthetic, fake: synthetic ? sim() : undefined, log: noLog })).toThrow(BAD_REST_ENVIRONMENT);
  });
  it.each<unknown>(['true', 'false', 0, 1, undefined, null, {}])('refuses a synthetic that is %j, with a fixed phrase', (synthetic) => {
    expect(() => createPerpsRest({ environment: 'production', synthetic: synthetic as never, fake: sim(), log: noLog })).toThrow(BAD_REST_SYNTHETIC);
  });
  it('refuses a simulated Kalshi in a real run, and a simulated run with none, one with no fetch of its own or one for another environment', () => {
    stubGlobalFetch();
    expect(() => createPerpsRest({ environment: 'production', synthetic: false, fake: sim(), log: noLog })).toThrow(WRONG_SIMULATED_REST);
    for (const bad of [undefined, null, {}, { environment: 'production' }, { environment: 'production', fetch: 'not a function' }, { environment: 'production', fetch: null }]) expect(() => createPerpsRest({ environment: 'production', synthetic: true, fake: bad as never, log: noLog })).toThrow(NO_SIMULATED_REST);
    expect(() => createPerpsRest({ environment: 'production', synthetic: true, fake: new SyntheticKalshi({ environment: 'demo' as unknown as Environment }), log: noLog })).toThrow(WRONG_SIMULATED_REST);
  });
  it("a simulated run's client takes the simulated Kalshi's address and fetch, never the global one, from its own limiter at 200 a second", async () => {
    const [global, fake] = [stubGlobalFetch(), sim()];
    const seen = vi.spyOn(fake, 'fetch');
    const perps = createPerpsRest({ environment: 'production', synthetic: true, fake, log: noLog });
    const events = createKalshiRest({ environment: 'production', synthetic: true, fake, log: noLog });
    expect([PERPS_READ_TOKENS_PER_SECOND, perps.limiter.currentRate, events.limiter.currentRate]).toEqual([200, 200, READ_TOKENS_PER_SECOND]);
    expect(perps.limiter instanceof TokenBucket && perps.limiter !== events.limiter, "a bucket of its own, not the event client's").toBe(true);
    const [mine, theirs] = [vi.spyOn(perps.limiter, 'acquire'), vi.spyOn(events.limiter, 'acquire')];
    await perps.client.get('/margin/markets');
    expect(seen).toHaveBeenCalledTimes(1);
    expect(String(seen.mock.calls[0]![0]).startsWith(`${SYNTHETIC_BASE_URL}/margin/markets`)).toBe(true);
    expect([global.mock.calls.length, mine.mock.calls.length, theirs.mock.calls.length]).toEqual([0, 1, 0]);
  });

  describe("a real run's signed reads", () => {
    const KEY_ID = '11111111-2222-3333-4444-555555555552';
    const signer = loadSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const PC_NOW = Date.parse('2026-01-01T00:00:00Z');
    const KALSHI_NOW = PC_NOW + 45_000; // more than Kalshi's 30 s window from the PC's time
    const timestampOf = (call: unknown[] | undefined): string => ((call![1] as { headers: Record<string, string> }).headers)['KALSHI-ACCESS-TIMESTAMP']!;
    const freezePc = (): void => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(PC_NOW);
    };

    it("signs with the time it is given (the core's Kalshi time), asked afresh at each read, not the PC's", async () => {
      freezePc();
      const spy = stubGlobalFetch();
      let kalshi = KALSHI_NOW;
      const perps = createPerpsRest({ environment: 'production', synthetic: false, signNow: () => kalshi, log: noLog });
      await perps.client.get('/margin/balance', undefined, Priority.Interactive, { signer, keyId: KEY_ID });
      kalshi += 1_000;
      await perps.client.get('/margin/balance', undefined, Priority.Interactive, { signer, keyId: KEY_ID });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(String(spy.mock.calls[0]![0]).startsWith(`${KALSHI_BASE_URLS.production}/margin/balance`)).toBe(true);
      expect(timestampOf(spy.mock.calls[0])).toBe(String(KALSHI_NOW));
      expect(timestampOf(spy.mock.calls[1])).toBe(String(KALSHI_NOW + 1_000));
      expect(timestampOf(spy.mock.calls[0])).not.toBe(String(PC_NOW));
    });

    it("signs with the PC's time when given none", async () => {
      freezePc();
      const spy = stubGlobalFetch();
      const perps = createPerpsRest({ environment: 'production', synthetic: false, log: noLog });
      await perps.client.get('/margin/balance', undefined, Priority.Interactive, { signer, keyId: KEY_ID });
      expect(timestampOf(spy.mock.calls[0])).toBe(String(PC_NOW));
    });
  });
});
