import { generateKeyPairSync } from 'node:crypto';
import { addressVerdict, authHeaders, FEED_SCHEMES, KALSHI_FEED_URLS, loadSigner } from '@improvedbroccoli/kalshi-sign';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './kalshi/synthetic';
import { BAD_ENVIRONMENT, BAD_SYNTHETIC, createKalshiFeedSide, FEED_SIDE_STOPPED, SIMULATED_FEED_FAILED, type KalshiFeedSide } from './kalshi-wiring';
import { SyntheticKalshiWs } from './live/synthetic-ws';
import WebSocket from 'ws';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const KEY_ID = 'key-id-for-the-wiring-test';

const open: KalshiFeedSide[] = [];
const sockets: WebSocket[] = [];
async function make(environment: 'production', synthetic: boolean, log: (line: string) => void = () => undefined) {
  const side = await createKalshiFeedSide({ environment, synthetic, log });
  open.push(side);
  return side;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const w of sockets.splice(0)) w.terminate();
  await Promise.all(open.splice(0).map((s) => s.stop()));
});

describe('a real run', () => {
  it("gives Kalshi's production address, which the feed rule takes", async () => {
    const production = await make('production', false);
    expect(production.feedUrl()).toBe(KALSHI_FEED_URLS.production);
    expect(addressVerdict(production.feedUrl(), 'production', FEED_SCHEMES)).toBe('taken');
  });

  it('has no fake, registers no key and stops at once', async () => {
    const side = await make('production', false);
    expect(side.fake).toBeUndefined();
    expect(() => side.registerKey(KEY_ID, publicKey)).not.toThrow();
    expect(() => side.registerKey(KEY_ID, privateKey, { scopes: ['read'], name: 'x' })).not.toThrow();
    await expect(side.stop()).resolves.toBeUndefined();
  });

  it('starts no fake', async () => {
    const start = vi.spyOn(SyntheticKalshiWs.prototype, 'start');
    const autoplay = vi.spyOn(SyntheticKalshiWs.prototype, 'startAutoplay');
    await make('production', false);
    expect(start).not.toHaveBeenCalled();
    expect(autoplay).not.toHaveBeenCalled();
  });
});

describe('what it is given', () => {
  it('refuses an environment that is not exactly production, with a fixed message', async () => {
    for (const bad of ['demo', 'Demo', 'prod', '', undefined, null, 1, { toString: () => 'demo' }]) {
      const failure = await createKalshiFeedSide({ environment: bad as never, synthetic: true, log: () => undefined }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect((failure as Error | undefined)?.message).toBe(BAD_ENVIRONMENT);
    }
  });

  it('refuses a synthetic that is not a boolean, with a fixed message', async () => {
    for (const bad of ['true', 1, 0, undefined, null]) {
      const failure = await createKalshiFeedSide({ environment: 'production', synthetic: bad as never, log: () => undefined }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect((failure as Error | undefined)?.message).toBe(BAD_SYNTHETIC);
    }
  });

  it('starts nothing when it refuses', async () => {
    const start = vi.spyOn(SyntheticKalshiWs.prototype, 'start');
    await createKalshiFeedSide({ environment: 'staging' as never, synthetic: true, log: () => undefined }).catch(() => undefined);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('a simulated run', () => {
  it('gives an address on this PC that the feed rule takes', async () => {
    const side = await make('production', true);
    const url = side.feedUrl();
    expect(url).toMatch(/^ws:\/\/(127\.0\.0\.1|localhost):\d+\//);
    expect(addressVerdict(url, 'production', FEED_SCHEMES)).toBe('taken');
    expect(side.feedUrl()).toBe(url);
  });

  it('exposes the REST fake, playing production', async () => {
    const side = await make('production', true);
    expect(side.fake).toBeInstanceOf(SyntheticKalshi);
    expect(side.fake?.environment).toBe('production');
  });

  it('starts the WebSocket fake with the REST fake joined, and its autoplay at 400 ms', async () => {
    const autoplay = vi.spyOn(SyntheticKalshiWs.prototype, 'startAutoplay');
    const side = await make('production', true);
    expect(autoplay).toHaveBeenCalledTimes(1);
    expect(autoplay.mock.calls[0]?.[0]).toBe(400);
    expect((autoplay.mock.contexts[0] as unknown as { rest: unknown }).rest).toBe(side.fake);
  });

  it('registers a key with both fakes, as one public key object', async () => {
    const wsAdd = vi.spyOn(SyntheticKalshiWs.prototype, 'addKey');
    const restAdd = vi.spyOn(SyntheticKalshi.prototype, 'addKey');
    const side = await make('production', true);
    side.registerKey(KEY_ID, publicKey);
    expect(wsAdd).toHaveBeenCalledTimes(1);
    expect(restAdd).toHaveBeenCalledTimes(1);
    expect(wsAdd.mock.calls[0]?.[0]).toBe(KEY_ID);
    expect(restAdd.mock.calls[0]?.[0]).toBe(KEY_ID);
    const given = wsAdd.mock.calls[0]?.[1];
    expect(typeof given).toBe('object');
    expect((given as { type: string }).type).toBe('public');
    expect(restAdd.mock.calls[0]?.[1]).toBe(given);
  });

  it('keeps only the public half when it is given a private key', async () => {
    const wsAdd = vi.spyOn(SyntheticKalshiWs.prototype, 'addKey');
    const restAdd = vi.spyOn(SyntheticKalshi.prototype, 'addKey');
    const side = await make('production', true);
    side.registerKey(KEY_ID, privateKey);
    expect((wsAdd.mock.calls[0]?.[1] as { type: string }).type).toBe('public');
    expect((restAdd.mock.calls[0]?.[1] as { type: string }).type).toBe('public');
    expect(restAdd.mock.calls[0]?.[1]).toBe(wsAdd.mock.calls[0]?.[1]);
  });

  it('stops the WebSocket fake, and a second stop is harmless', async () => {
    const stop = vi.spyOn(SyntheticKalshiWs.prototype, 'stop');
    const side = await make('production', true);
    await side.stop();
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(side.stop()).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('gives no address after stop, with a fixed message', async () => {
    const side = await make('production', true);
    expect(() => side.feedUrl()).not.toThrow();
    await side.stop();
    expect(() => side.feedUrl()).toThrow(FEED_SIDE_STOPPED);
    expect(FEED_SIDE_STOPPED).not.toMatch(/\d|wss?:/);
  });

  it('never rejects on stop, even if the fake fails to stop', async () => {
    const real = SyntheticKalshiWs.prototype.stop;
    // Really stops (so nothing is left running), then fails.
    vi.spyOn(SyntheticKalshiWs.prototype, 'stop').mockImplementation(async function (this: SyntheticKalshiWs) {
      await real.call(this);
      throw new Error('127.0.0.1:1234');
    });
    const side = await make('production', true);
    await expect(side.stop()).resolves.toBeUndefined();
  });

  it('gives up waiting for a fake that never stops, after 1.5 seconds, and does not reject', async () => {
    const real = SyntheticKalshiWs.prototype.stop;
    // Really stops in the background (so nothing is left running), but never says so.
    vi.spyOn(SyntheticKalshiWs.prototype, 'stop').mockImplementation(function (this: SyntheticKalshiWs) {
      void real.call(this);
      return new Promise<void>(() => undefined);
    });
    const side = await make('production', true);
    vi.useFakeTimers();
    let done = false;
    const stopped = side.stop().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1400);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(done).toBe(true);
  });

  it('rejects with a fixed message when the fake cannot start, and leaves nothing running', async () => {
    vi.spyOn(SyntheticKalshiWs.prototype, 'start').mockRejectedValue(new Error('listen EADDRINUSE 127.0.0.1:4242'));
    const stop = vi.spyOn(SyntheticKalshiWs.prototype, 'stop');
    const autoplay = vi.spyOn(SyntheticKalshiWs.prototype, 'startAutoplay');
    const lines: string[] = [];
    const failure = await createKalshiFeedSide({ environment: 'production', synthetic: true, log: (l) => lines.push(l) }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(SIMULATED_FEED_FAILED);
    expect(autoplay).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).not.toMatch(/4242|EADDRINUSE|127\.0\.0\.1/);
  });

  it('rejects when the autoplay cannot start either, and stops the fake', async () => {
    vi.spyOn(SyntheticKalshiWs.prototype, 'startAutoplay').mockImplementation(() => {
      throw new Error('127.0.0.1:4242');
    });
    const stop = vi.spyOn(SyntheticKalshiWs.prototype, 'stop');
    const failure = await createKalshiFeedSide({ environment: 'production', synthetic: true, log: () => undefined }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((failure as Error).message).toBe(SIMULATED_FEED_FAILED);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe('the logs', () => {
  it('carry no address port and no key ID', async () => {
    const lines: string[] = [];
    const side = await make('production', true, (l) => lines.push(l));
    side.registerKey(KEY_ID, publicKey);
    const port = new URL(side.feedUrl()).port;
    await side.stop();
    const real = await make('production', false, (l) => lines.push(l));
    real.registerKey(KEY_ID, publicKey);
    expect(lines.length).toBeGreaterThan(0);
    const text = lines.join('\n');
    expect(text).not.toContain(port);
    expect(text).not.toContain(KEY_ID);
    expect(text).not.toMatch(/wss?:\/\//);
  });
});

describe('a simulated run, end to end', () => {
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const signer = loadSigner(pem);

  /** Connects a `ws` client with the given handshake headers: 'open', or the HTTP status that refused it. */
  function connect(url: string, headers: Record<string, string>): Promise<'open' | number> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      sockets.push(ws);
      ws.on('open', () => resolve('open'));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', (e) => (/Unexpected server response/.test(String(e)) ? undefined : reject(e)));
    });
  }

  it('lets a registered key in by its signature and refuses one that is not registered', async () => {
    const side = await make('production', true);
    side.registerKey(KEY_ID, publicKey);
    const signed = (keyId: string) => ({ ...authHeaders(signer, keyId, 'GET', '/trade-api/ws/v2', Date.now()) });
    expect(await connect(side.feedUrl(), signed(KEY_ID))).toBe('open');
    expect(await connect(side.feedUrl(), signed('a-key-nobody-registered'))).toBe(401);
  });

  it('answers a signed read of the key list, with the name and scopes it was registered with', async () => {
    const side = await make('production', true);
    side.registerKey(KEY_ID, privateKey, { scopes: ['read', 'trade'], name: 'Wiring test key' });
    const headers = { ...authHeaders(signer, KEY_ID, 'GET', '/trade-api/v2/api_keys') };
    const res = await side.fake!.fetch(`${SYNTHETIC_BASE_URL}/api_keys`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { api_keys: { api_key_id: string; name: string; scopes: string[] }[] };
    expect(body.api_keys).toHaveLength(1);
    expect(body.api_keys[0]).toMatchObject({ api_key_id: KEY_ID, name: 'Wiring test key', scopes: ['read', 'trade'] });
  });

  it('keeps the REST fake\'s own name and scopes when none are given', async () => {
    const side = await make('production', true);
    side.registerKey(KEY_ID, publicKey);
    const headers = { ...authHeaders(signer, KEY_ID, 'GET', '/trade-api/v2/api_keys') };
    const res = await side.fake!.fetch(`${SYNTHETIC_BASE_URL}/api_keys`, { headers });
    const body = (await res.json()) as { api_keys: { name: string; scopes: string[] }[] };
    expect(body.api_keys[0]).toMatchObject({ name: 'improvedbroccoli read', scopes: ['read'] });
  });
});
