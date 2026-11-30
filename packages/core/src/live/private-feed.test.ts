import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { KALSHI_FEED_URLS, loadSigner } from '@improvedbroccoli/kalshi-sign';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import type { RawEvent, RawFrame } from './feed';
import { PRIVATE_CHANNELS, PrivateFeed, type PrivateChannel, type PrivateFeedOptions, type PrivateFeedState, type PrivateMissedWhy } from './private-feed';
import type { PrivateFill, PrivateGroupUpdate, PrivateOrderUpdate } from './private-messages';
import { SyntheticKalshiWs, WS_PATH } from './synthetic-ws';
import type { WsFactory } from './ws-factory';
import { until } from '../test-support/wait';

// The private feed against the simulated Kalshi (synthetic-ws.ts): everything here is synthetic.

const KEY_ID = '11111111-2222-3333-4444-555555555552';
const OTHER_KEY_ID = '11111111-2222-3333-4444-555555555553';
const pair = generateKeyPairSync('ed25519');
const keyOf = (keyId = KEY_ID, p = pair) => ({ signer: loadSigner(p.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: SyntheticKalshiWs;
let url: string;
let feeds: PrivateFeed[] = [];

beforeEach(async () => {
  server = new SyntheticKalshiWs({ pingIntervalMs: 40 });
  server.addKey(KEY_ID, pair.publicKey);
  server.addKey(OTHER_KEY_ID, pair.publicKey);
  url = (await server.start()).url;
});
afterEach(async () => {
  for (const f of feeds) f.stop();
  feeds = [];
  await server.stop();
});

const fillMsg = (extra: Record<string, unknown> = {}) => ({
  trade_id: 'T-SECRET-1', order_id: 'O-SECRET-1', market_ticker: 'MKT-A', is_taker: true, outcome_side: 'yes', book_side: 'bid',
  yes_price_dollars: '0.5600', count_fp: '1.00', fee_cost: '0.020000', ts_ms: 1_700_000_000_000, ...extra,
});
const orderMsg = (extra: Record<string, unknown> = {}) => ({
  order_id: 'O-SECRET-1', ticker: 'MKT-A', status: 'resting', book_side: 'bid', yes_price_dollars: '0.5600',
  fill_count_fp: '0.00', remaining_count_fp: '2.00', initial_count_fp: '2.00', ...extra,
});
const groupMsg = (eventType = 'created', extra: Record<string, unknown> = {}) => ({ event_type: eventType, order_group_id: 'G-SECRET-1', ...extra });

/** A feed with fast timings, recording what it reports. */
function make(extra: Partial<PrivateFeedOptions> = {}) {
  const states: PrivateFeedState[] = [];
  const details: string[] = [];
  const fills: PrivateFill[] = [];
  const raws: string[] = [];
  const orders: PrivateOrderUpdate[] = [];
  const groups: PrivateGroupUpdate[] = [];
  /** One entry per session that opened (true for the first). */
  const sessions: boolean[] = [];
  const starts: PrivateChannel[] = [];
  const missed: { channel: PrivateChannel | undefined; why: PrivateMissedWhy }[] = [];
  const logs: string[] = [];
  const frames: RawFrame[] = [];
  const events: RawEvent[] = [];
  const f = new PrivateFeed({
    environment: 'production', // the fake listens on 127.0.0.1 with ws:, which the address rule accepts
    url,
    backoffBaseMs: 20,
    backoffMaxMs: 80,
    jitter: 0,
    pingTimeoutMs: 400,
    watchdogMs: 30,
    commandTimeoutMs: 400,
    rateLimitWaitMs: 150,
    authRetryMs: 150,
    resubscribeMs: 10,
    logEveryMs: 0,
    onState: (s, d) => {
      states.push(s);
      details.push(d);
    },
    onFill: (x, raw) => {
      fills.push(x);
      raws.push(raw);
    },
    onOrder: (x) => orders.push(x),
    onGroup: (x) => groups.push(x),
    onStreamStart: ({ channel }) => starts.push(channel),
    onMissed: (x) => missed.push(x),
    onRaw: (x) => frames.push(x),
    onRawEvent: (x) => {
      events.push(x);
      if (x.kind === 'open') sessions.push(sessions.length === 0);
    },
    log: (l) => logs.push(l),
    ...extra,
  });
  feeds.push(f);
  return { f, states, details, fills, raws, orders, groups, sessions, starts, missed, logs, frames, events };
}

const live = async (extra: Partial<PrivateFeedOptions> = {}) => {
  const ctx = make(extra);
  ctx.f.setKey(keyOf());
  await until(() => ctx.f.isLive(), 'live');
  return ctx;
};
const subscribes = (channel: string) => server.commands.filter((c) => c.cmd === 'subscribe' && c.channels?.join() === channel);
/** The sid Kalshi gave a channel, from the `subscribed` frames received (the latest). */
const sidOf = (frames: RawFrame[], channel: string): number => {
  let sid = -1;
  for (const fr of frames) {
    if (fr.direction !== 'in') continue;
    const m = JSON.parse(fr.data) as { type?: string; msg?: { channel?: string; sid?: number } };
    if (m.type === 'subscribed' && m.msg?.channel === channel) sid = m.msg.sid!;
  }
  return sid;
};

/** A socket that never touches the network: what a test seam's factory hands back. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  send(text: string): void {
    this.sent.push(text);
  }
  terminate(): void {
    this.readyState = 3;
    this.emit('close', 1006);
  }
}

describe('the socket factory (a test seam for the replay tests, KaDesk\'s decision 48 point 7)', () => {
  it('calls a given factory with the address and the signed options, and uses its socket as it would a real one', async () => {
    const fake = new FakeSocket();
    const calls: { address: string; options: Parameters<WsFactory>[1] }[] = [];
    const { f, fills, frames, starts } = make({
      signNow: () => 1_700_000_000_000,
      socketFactory: (address, options) => {
        calls.push({ address, options });
        return fake as unknown as WebSocket;
      },
    });
    f.setKey(keyOf());
    expect(calls).toHaveLength(1);
    expect(server.accepted).toBe(0); // no real connection was made
    expect(calls[0]!.address).toBe(url);
    const { headers, ...rest } = calls[0]!.options;
    expect(rest).toEqual({ handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: 2 * 1024 * 1024 });
    expect(Object.keys(headers).sort()).toEqual(['KALSHI-ACCESS-KEY', 'KALSHI-ACCESS-SIGNATURE', 'KALSHI-ACCESS-TIMESTAMP']);
    expect(headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1700000000000');
    expect(verify(null, Buffer.from(`1700000000000GET${WS_PATH}`), pair.publicKey, Buffer.from(headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true);

    // The socket's open reaches the feed, and the feed's commands go to its `send`.
    expect(f.isLive()).toBe(false);
    fake.emit('open');
    const subscribes = fake.sent.map((t) => JSON.parse(t) as { id: number; cmd: string; params: { channels: string[] } }).filter((c) => c.cmd === 'subscribe');
    expect(subscribes.map((c) => c.params.channels.join()).sort()).toEqual([...PRIVATE_CHANNELS].sort());

    // Frames the socket emits reach the feed's handlers: the confirmations make it live, then a fill arrives.
    subscribes.forEach((c, i) => {
      fake.emit('message', Buffer.from(JSON.stringify({ type: 'subscribed', id: c.id, msg: { channel: c.params.channels[0], sid: 10 + i } })), false);
    });
    expect(f.isLive()).toBe(true);
    expect([...starts].sort()).toEqual([...PRIVATE_CHANNELS].sort());
    const fillSid = 10 + subscribes.findIndex((c) => c.params.channels[0] === 'fill');
    fake.emit('message', Buffer.from(JSON.stringify({ type: 'fill', sid: fillSid, msg: fillMsg() })), false);
    expect(fills).toHaveLength(1);
    expect(frames.some((x) => x.direction === 'in' && x.data.includes('"type":"fill"'))).toBe(true);
    f.stop();
  });

  it('opens one socket per attempt through the factory (a lost socket is replaced by another call)', async () => {
    const fakes: FakeSocket[] = [];
    const { f, sessions } = make({
      socketFactory: () => {
        const s = new FakeSocket();
        fakes.push(s);
        return s as unknown as WebSocket;
      },
    });
    f.setKey(keyOf());
    expect(fakes).toHaveLength(1);
    fakes[0]!.emit('open');
    fakes[0]!.emit('close', 1006);
    await until(() => fakes.length === 2, 'the second socket after the loss');
    fakes[1]!.emit('open');
    expect(sessions).toEqual([true, false]);
    f.stop();
  });
});

describe('the address', () => {
  it('refuses an address outside production when it is made, a Kalshi demo address included, and accepts its own', () => {
    const base = { environment: 'production' as const, url: 'wss://evil.example/trade-api/ws/v2' };
    expect(() => new PrivateFeed(base)).toThrow();
    expect(() => new PrivateFeed({ environment: 'production', url: 'wss://external-api.demo.kalshi.co/trade-api/ws/v2' })).toThrow();
    expect(() => new PrivateFeed({ environment: 'production', url: KALSHI_FEED_URLS.production })).not.toThrow();
    expect(() => new PrivateFeed({ environment: 'staging' as never, url })).toThrow();
    expect(() => new PrivateFeed({ environment: 'demo' as never, url })).toThrow();
  });

  it('stops without connecting when a function gives an address that is not allowed, and does not say which', async () => {
    const { f, states, details } = make({ url: () => 'wss://evil.example/trade-api/ws/v2' });
    f.setKey(keyOf());
    expect(f.state()).toBe('stopped');
    expect(states).toEqual(['stopped']);
    expect(details.join()).not.toContain('evil');
    await sleep(50);
    expect(server.accepted).toBe(0);
  });

  it('asks the function for the address at every attempt', async () => {
    let asked = 0;
    const { f } = make({ url: () => (asked++, url) });
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live');
    server.disconnectAll();
    await until(() => asked >= 2 && f.isLive(), 'a second attempt');
  });
});

describe('connecting', () => {
  it('signs the handshake with the key, afresh at every attempt', async () => {
    const seen: { key?: string; ts?: string; sig?: string; path?: string }[] = [];
    const http: Server = createServer();
    http.on('upgrade', (req, socket) => {
      seen.push({ key: req.headers['kalshi-access-key'] as string, ts: req.headers['kalshi-access-timestamp'] as string, sig: req.headers['kalshi-access-signature'] as string, path: req.url });
      socket.destroy();
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    try {
      let t = 1_700_000_000_000;
      const { f } = make({ url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}${WS_PATH}`, now: () => (t += 1000) });
      f.setKey(keyOf());
      await until(() => seen.length >= 2, 'two attempts');
      for (const s of seen.slice(0, 2)) {
        expect(s.key).toBe(KEY_ID);
        expect(s.path).toBe(WS_PATH);
        expect(verify(null, Buffer.from(`${s.ts}GET${WS_PATH}`), pair.publicKey, Buffer.from(s.sig!, 'base64'))).toBe(true);
      }
      expect(seen[0]!.ts).not.toBe(seen[1]!.ts);
    } finally {
      feeds.forEach((x) => x.stop());
      http.closeAllConnections();
      await new Promise((r) => http.close(r));
    }
  });

  describe('the time the handshake is signed with (signNow, step 9c-i)', () => {
    /** A server that records each upgrade request's headers and drops it, so that the feed keeps reconnecting. */
    async function recordingServer() {
      const seen: { key?: string; ts?: string; sig?: string; path?: string }[] = [];
      const http: Server = createServer();
      http.on('upgrade', (req, socket) => {
        seen.push({ key: req.headers['kalshi-access-key'] as string, ts: req.headers['kalshi-access-timestamp'] as string, sig: req.headers['kalshi-access-signature'] as string, path: req.url });
        socket.destroy();
      });
      await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
      const address = `ws://127.0.0.1:${(http.address() as AddressInfo).port}${WS_PATH}`;
      const close = async () => {
        feeds.forEach((x) => x.stop());
        http.closeAllConnections();
        await new Promise((r) => http.close(r));
      };
      return { seen, address, close };
    }
    const signedOver = (s: { ts?: string; sig?: string }) => verify(null, Buffer.from(`${s.ts}GET${WS_PATH}`), pair.publicKey, Buffer.from(s.sig!, 'base64'));

    it('signs with signNow\'s time, not now\'s, and the signature verifies over it; every reconnect signs with a fresh signNow()', async () => {
      const rec = await recordingServer();
      try {
        const NOW = 1_700_000_000_000;
        let s = 1_800_000_000_000;
        const issued: string[] = [];
        const signNow = () => {
          s += 1000;
          issued.push(String(s));
          return s;
        };
        const { f } = make({ url: rec.address, now: () => NOW, signNow });
        f.setKey(keyOf());
        await until(() => rec.seen.length >= 3, 'three attempts');
        f.setKey(null);
        for (const x of rec.seen.slice(0, 3)) {
          expect(x.key).toBe(KEY_ID);
          expect(x.path).toBe(WS_PATH);
          expect(signedOver(x)).toBe(true);
          expect(x.ts).not.toBe(String(NOW)); // now's time is not the one signed
        }
        expect(rec.seen.slice(0, 3).map((x) => x.ts)).toEqual(issued.slice(0, 3)); // one fresh signNow() per attempt, in order
        expect(new Set(rec.seen.slice(0, 3).map((x) => x.ts)).size).toBe(3);
      } finally {
        await rec.close();
      }
    });

    it('signs with now\'s time without signNow, as before', async () => {
      const rec = await recordingServer();
      try {
        let t = 1_700_000_000_000;
        const { f } = make({ url: rec.address, now: () => (t += 1000) });
        f.setKey(keyOf());
        await until(() => rec.seen.length >= 2, 'two attempts');
        f.setKey(null);
        for (const x of rec.seen.slice(0, 2)) {
          expect(signedOver(x)).toBe(true);
          expect(Number(x.ts)).toBeGreaterThan(1_700_000_000_000);
          expect(Number(x.ts)).toBeLessThanOrEqual(t);
          expect(Number(x.ts) % 1000).toBe(0); // one of now's steps
        }
        expect(rec.seen[0]!.ts).not.toBe(rec.seen[1]!.ts);
      } finally {
        await rec.close();
      }
    });

    it('still times the silence by now: signNow (the real time) is accepted while now, an hour behind, would have been refused, and a jump of now ends the quiet connection', async () => {
      let skew = 0;
      let signed = 0;
      const { f, sessions, logs } = make({
        pingTimeoutMs: 300,
        now: () => Date.now() - 3_600_000 + skew, // an hour behind: the fake refuses a connection signed with it
        signNow: () => {
          signed += 1;
          return Date.now();
        },
      });
      f.setKey(keyOf());
      await until(() => f.isLive(), 'live, signed with signNow');
      expect(server.refused).toEqual([]);
      expect(signed).toBe(1);
      server.pinging = false;
      skew += 10_000; // now moves on by 10 s: the silence limit (300 ms) is passed by now's clock, not by signNow's
      await until(() => sessions.length >= 2 && f.isLive(), 'a second session after the silence', 4000);
      expect(logs.some((l) => l.includes('no ping'))).toBe(true);
      expect(signed).toBeGreaterThanOrEqual(2); // the reconnect signed with a fresh signNow()
      expect(server.refused).toEqual([]);
    });
  });

  it('stays at "no key" without a key, and connects once it has one', async () => {
    const { f, states } = make();
    expect(f.state()).toBe('no-key');
    expect(f.isLive()).toBe(false);
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live');
    expect(states[0]).toBe('connecting');
    expect(server.accepted).toBe(1);
  });

  it('subscribes each of the three channels once, account-wide, with no market filter and no update_subscription', async () => {
    await live();
    expect(PRIVATE_CHANNELS).toEqual(['fill', 'user_orders', 'order_group_updates']);
    expect(server.commands.filter((c) => c.cmd === 'subscribe').map((c) => c.channels)).toEqual([['fill'], ['user_orders'], ['order_group_updates']]);
    for (const c of server.commands) {
      expect(c.cmd).toBe('subscribe');
      expect(c.tickers).toBeUndefined();
    }
    expect(Object.keys(server.subscriptions()).sort()).toEqual(['fill', 'order_group_updates', 'user_orders']);
  });

  it('is live only once all three channels are confirmed: connecting, with a detail, until then', async () => {
    const { f, states, details } = make({ commandTimeoutMs: 5000 });
    server.dropNextCommand(1); // the first subscribe is never answered
    f.setKey(keyOf());
    await until(() => server.commands.length === 3, 'all three subscribes');
    await sleep(60);
    expect(Object.keys(server.subscriptions()).length).toBe(2); // two are confirmed
    expect(f.state()).toBe('connecting');
    expect(f.isLive()).toBe(false);
    expect(states).not.toContain('live');
    expect(details.at(-1)).toContain('subscribing');
  });

  it('says no stream has started at open, and then one per channel as Kalshi confirms it', async () => {
    const { f, sessions, starts } = make({ commandTimeoutMs: 5000 });
    server.dropNextCommand(1); // the first subscribe (fill) is never answered
    f.setKey(keyOf());
    await until(() => server.commands.length === 3 && starts.length === 2, 'two channels confirmed');
    expect(sessions).toEqual([true]); // the session is open...
    expect(starts).toEqual(['user_orders', 'order_group_updates']); // ...and only the confirmed channels started
    expect(f.isLive()).toBe(false);
  });

  it('says a stream has started for each of the three channels at the first session, and again for each at a new session', async () => {
    const { f, states, sessions, starts } = make();
    expect(starts).toEqual([]);
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live');
    expect(starts).toEqual([...PRIVATE_CHANNELS]);
    server.disconnectAll();
    await until(() => f.state() === 'reconnecting' || sessions.length === 2, 'the loss to be noticed');
    await until(() => sessions.length === 2 && f.isLive(), 'the second session, live');
    expect(sessions).toEqual([true, false]);
    expect(starts).toEqual([...PRIVATE_CHANNELS, ...PRIVATE_CHANNELS]);
    expect(states).toContain('reconnecting');
    expect(states.at(-1)).toBe('live');
    expect(subscribes('fill').length).toBe(2);
  });

  it('says the feed is live before it says the stream of the channel that made it live has started', async () => {
    const order: string[] = [];
    const seen: { channel: PrivateChannel; live: boolean; state: PrivateFeedState }[] = [];
    const ctx: { f?: PrivateFeed } = {};
    const made = make({
      onState: (s) => {
        if (s === 'live') order.push('state:live');
      },
      onStreamStart: ({ channel }) => {
        order.push(`start:${channel}`);
        seen.push({ channel, live: ctx.f!.isLive(), state: ctx.f!.state() });
      },
    });
    ctx.f = made.f;
    made.f.setKey(keyOf());
    await until(() => seen.length === 3, 'three stream starts');
    expect(order).toEqual(['start:fill', 'start:user_orders', 'state:live', 'start:order_group_updates']);
    expect(seen.map((x) => x.live)).toEqual([false, false, true]); // inside the callback of the last channel, the feed is already live
    expect(seen.map((x) => x.state)).toEqual(['connecting', 'connecting', 'live']);
  });

  it('keeps live a session whose only sign of life is Kalshi\'s ping (nothing else arrives)', async () => {
    const { f, events } = await live({ pingTimeoutMs: 150 });
    await sleep(500);
    expect(f.isLive()).toBe(true);
    expect(server.accepted).toBe(1);
    expect(events.some((e) => e.kind === 'ping')).toBe(true);
  });

  it('keeps live a session whose only sign of life is its messages (no pings)', async () => {
    const { f } = await live({ pingTimeoutMs: 200 });
    server.pinging = false;
    for (let i = 0; i < 10; i++) {
      server.pushPrivate('fill', 'fill', fillMsg());
      await sleep(50);
    }
    expect(f.isLive()).toBe(true);
    expect(server.accepted).toBe(1);
  });

  it('treats silence (no ping, no message) as a dead connection and reconnects', async () => {
    const { sessions, logs } = await live({ pingTimeoutMs: 200 });
    server.pinging = false;
    await until(() => sessions.length >= 2, 'a second session after the silence', 4000);
    expect(logs.some((l) => l.includes('no ping'))).toBe(true);
  });

  it('is not live from the moment the feed ends a silent connection, although the state still says live until the close is reported', async () => {
    let after: { live: boolean; state: PrivateFeedState } | undefined;
    const ctx = make({
      pingTimeoutMs: 200,
      log: (l) => {
        // The watchdog logs, then ends the socket; a microtask runs once its callback is done and before the close event arrives.
        if (l.includes('no ping')) queueMicrotask(() => (after ??= { live: ctx.f.isLive(), state: ctx.f.state() }));
      },
    });
    ctx.f.setKey(keyOf());
    await until(() => ctx.f.isLive(), 'live');
    server.pinging = false;
    await until(() => after !== undefined, 'the silence to be noticed', 4000);
    expect(after).toEqual({ live: false, state: 'live' });
  });

  it('says "reconnecting" while it waits to reconnect after a session was lost, and "connecting" while it waits after attempts that never opened', async () => {
    const a = make({ backoffBaseMs: 5000, backoffMaxMs: 5000 });
    a.f.setKey(keyOf());
    await until(() => a.f.isLive(), 'live');
    server.disconnectAll();
    await until(() => a.f.state() === 'reconnecting', 'reconnecting');
    await sleep(100);
    expect(a.f.state()).toBe('reconnecting'); // still waiting out the backoff
    expect(a.details.at(-1)).toBe('connection lost');
    expect(server.accepted).toBe(1);

    const b = make({ backoffBaseMs: 5000, backoffMaxMs: 5000 });
    server.failNextHandshake(500);
    b.f.setKey(keyOf());
    await until(() => server.refused.length === 1 && b.f.stats().reconnects === 1, 'the first refusal, with its backoff set');
    expect(b.f.state()).toBe('connecting');
  });

  it('reconnects when a command gets no answer in time', async () => {
    const { f, sessions, logs } = make({ commandTimeoutMs: 150 });
    server.dropNextCommand(1);
    f.setKey(keyOf());
    await until(() => f.stats().commandTimeouts === 1, 'the deadline');
    await until(() => sessions.length === 2 && f.isLive(), 'a second session, live');
    expect(logs.some((l) => l.includes('did not answer'))).toBe(true);
  });

  it('backs off between failed attempts, then connects', async () => {
    const { f } = make({ backoffBaseMs: 50, backoffMaxMs: 400 });
    server.failNextHandshake(500, 3);
    const t0 = Date.now();
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live after three failures');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50 + 100 + 200 - 20); // 50, then 100, then 200
    expect(f.stats().reconnects).toBe(3);
  });

  it('applies the jitter to the backoff', async () => {
    const { f } = make({ backoffBaseMs: 400, backoffMaxMs: 400, jitter: 1, random: () => 0 }); // 400 * (1 - 1) = 0
    server.failNextHandshake(500);
    const t0 = Date.now();
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live');
    expect(Date.now() - t0).toBeLessThan(300);
  });

  it('waits at least the rate-limit time after a 429 on the handshake', async () => {
    const { f } = make({ rateLimitWaitMs: 250 });
    server.failNextHandshake(429);
    const t0 = Date.now();
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live after the 429');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(240);
  });

  it('starts the backoff afresh after a healthy session', async () => {
    const { f, sessions } = make({ backoffBaseMs: 100, backoffMaxMs: 1000, healthyMs: 80 });
    server.failNextHandshake(500, 2); // the next delay would be 400 ms
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live');
    await sleep(150); // a healthy session
    const t0 = Date.now();
    server.disconnectAll();
    await until(() => sessions.length === 2 && f.isLive(), 'the second session');
    expect(Date.now() - t0).toBeLessThan(300); // 100 ms, not 400
  });

  it('reconnects at once on resume, without waiting out a long backoff', async () => {
    const { f } = make({ backoffBaseMs: 5000, backoffMaxMs: 5000 });
    server.failNextHandshake(500);
    f.setKey(keyOf());
    await until(() => server.refused.length === 1 && f.stats().reconnects === 1, 'the first refusal, with its 5 s backoff set');
    const t0 = Date.now();
    f.resume();
    await until(() => f.isLive(), 'live after resume');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('the key', () => {
  it('stops with no key and closes the connection; a key again connects afresh', async () => {
    const { f, sessions, events } = await live();
    f.setKey(null);
    expect(events.filter((e) => e.kind === 'close').map((e) => e.connection)).toEqual([1]);
    expect(f.state()).toBe('no-key');
    expect(f.isLive()).toBe(false);
    await until(() => server.connectionCount === 0, 'the connection to close');
    f.setKey(keyOf());
    await until(() => f.isLive() && sessions.length === 2, 'live again');
  });

  it('does not reconnect on resume after the key was taken away (a wake during a hold): no new connection, still "no key"', async () => {
    const { f } = await live();
    f.setKey(null);
    await until(() => server.connectionCount === 0, 'the connection to close');
    const accepted = server.accepted;
    f.resume();
    await sleep(150);
    expect(server.accepted).toBe(accepted);
    expect(server.connectionCount).toBe(0);
    expect(f.state()).toBe('no-key');
    expect(f.isLive()).toBe(false);
  });

  it('is not disturbed by the same key ID again, and reconnects for another', async () => {
    const { f, sessions } = await live();
    f.setKey(keyOf());
    f.setKey(keyOf());
    await sleep(100);
    expect(f.isLive()).toBe(true);
    expect(server.accepted).toBe(1);
    expect(sessions).toEqual([true]);
    f.setKey(keyOf(OTHER_KEY_ID));
    await until(() => sessions.length === 2 && f.isLive(), 'a session with the other key');
    expect(server.accepted).toBe(2);
  });

  it('connects when the same key ID is given again after the address was refused ("stopped")', async () => {
    let allowed = false;
    const { f } = make({ url: () => (allowed ? url : 'wss://evil.example/trade-api/ws/v2') });
    f.setKey(keyOf());
    expect(f.state()).toBe('stopped');
    allowed = true;
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live');
    expect(server.accepted).toBe(1);
  });

  it('says "auth-failed" when Kalshi does not accept the key, once, and a new key starts afresh', async () => {
    const { f, states } = make({ authRetryMs: 5000 });
    f.setKey(keyOf(KEY_ID, generateKeyPairSync('ed25519'))); // the wrong private key
    await until(() => f.state() === 'auth-failed', 'auth-failed');
    await sleep(150);
    expect(server.refused).toEqual([401]); // no quick retry
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live with the right key');
    expect(states).toContain('auth-failed');
  });

  it('tries a refused key again after the slow wait (403 too), and goes live when it is accepted', async () => {
    const { f, states } = make({ authRetryMs: 150 });
    server.failNextHandshake(403);
    f.setKey(keyOf());
    await until(() => f.state() === 'auth-failed', 'auth-failed');
    await until(() => f.isLive(), 'live after the retry', 4000);
    expect(server.refused).toEqual([403]);
    expect(states).toContain('auth-failed');
  });
});

describe('refused channels', () => {
  it.each([9, 8])('says "refused" on error %i, tries once more at once, and after a second refusal in a row closes the session and waits', async (code) => {
    const { f, states, details, sessions } = make({ authRetryMs: 250 });
    server.failNextSubscribe('user_orders', code, 2);
    f.setKey(keyOf());
    await until(() => f.state() === 'refused' && server.accepted === 2, 'the second refusal');
    expect(details).toContain('Kalshi refused the account channels for this key');
    expect(details).toContain('Kalshi refused the account channels; trying once more');
    expect(f.isLive()).toBe(false);
    await until(() => server.connectionCount === 0, 'the session to be closed');
    await sleep(100);
    expect(server.accepted).toBe(2); // no hammering
    expect(f.state()).toBe('refused');
    expect(f.stats().errors[String(code)]).toBe(2);
    await until(() => f.isLive(), 'live after the wait', 4000); // the next attempt is accepted
    expect(sessions).toEqual([true, false, false]);
    expect(states.indexOf('live')).toBeGreaterThan(states.lastIndexOf('refused'));
  });

  it('retries the first refusal quickly: well inside authRetryMs', async () => {
    const { f, states, details } = make({ authRetryMs: 5000 });
    server.failNextSubscribe('fill', 9);
    f.setKey(keyOf());
    const t0 = Date.now();
    await until(() => f.isLive(), 'live after one refusal', 2000);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(states).toContain('refused');
    expect(details).toContain('Kalshi refused the account channels; trying once more');
    expect(server.accepted).toBe(2);
  });

  it('closes the session as soon as Kalshi refuses a channel, not when the command deadline runs out', async () => {
    const { f, states } = make({ commandTimeoutMs: 5000, authRetryMs: 5000 });
    server.failNextSubscribe('fill', 9);
    f.setKey(keyOf());
    await until(() => f.isLive() && server.accepted === 2, 'live in a second session, well before the deadline', 1500);
    expect(states).toContain('refused');
    expect(f.stats().commandTimeouts).toBe(0);
  });

  it('waits the whole authRetryMs after a second refusal in a row, and is quick again for a refusal after being live', async () => {
    const { f } = make({ authRetryMs: 5000 });
    server.failNextSubscribe('fill', 9, 2);
    f.setKey(keyOf());
    await until(() => f.state() === 'refused' && server.accepted === 2, 'the second refusal');
    await until(() => server.connectionCount === 0, 'the session to be closed');
    await sleep(300);
    expect(server.accepted).toBe(2); // slow now: no third attempt for 5 s
    expect(f.state()).toBe('refused');
    f.resume(); // a wake starts afresh, and the count of refusals with it
    await until(() => f.isLive(), 'live after the resume');
    expect(server.accepted).toBe(3);
    // Live in between: the next refusal is the first again, and is retried quickly.
    server.failNextSubscribe('fill', 9);
    server.endSubscription('fill');
    await until(() => f.state() === 'refused' || server.accepted === 4, 'the refusal');
    await until(() => f.isLive() && server.accepted === 4, 'live again, quickly', 2000);
  });

  it('is quick again for a refusal after being live, with no resume in between to clear the count', async () => {
    const { f } = make({ authRetryMs: 5000 });
    server.failNextSubscribe('fill', 9);
    f.setKey(keyOf());
    await until(() => f.isLive() && server.accepted === 2, 'live after the first refusal', 2000);
    // Live in between: this refusal is the first again (the count is cleared at live), so the retry is quick, not the 5 s wait.
    server.failNextSubscribe('fill', 9);
    server.endSubscription('fill');
    await until(() => f.isLive() && server.accepted === 3, 'live again, quickly', 2000);
  });

  it('is not restarted by the same key again while it waits (the key service refreshes it), but a new key starts afresh', async () => {
    const { f } = make({ authRetryMs: 5000 });
    server.failNextSubscribe('fill', 9, 2);
    f.setKey(keyOf());
    await until(() => f.state() === 'refused' && server.accepted === 2, 'the second refusal');
    f.setKey(keyOf());
    await sleep(100);
    expect(server.accepted).toBe(2);
    f.setKey(keyOf(OTHER_KEY_ID));
    await until(() => f.isLive(), 'live with another key');
  });

  it.each([
    ['a new key', (f: PrivateFeed) => f.setKey(keyOf(OTHER_KEY_ID))],
    ['a wake (resume)', (f: PrivateFeed) => f.resume()],
  ])('starts the count of refusals afresh on %s, so the next refusal is the first again and is retried quickly', async (_name, restart) => {
    const { f } = make({ backoffBaseMs: 300, backoffMaxMs: 300, authRetryMs: 5000 });
    server.failNextSubscribe('fill', 9, 2);
    f.setKey(keyOf());
    await until(() => f.stats().reconnects === 1, 'the first refusal, with its quick retry waiting');
    restart(f); // the retry has not happened: the count of refusals is 1 and nothing has been live in between
    await until(() => f.isLive() && server.accepted === 3, 'live after the second refusal, retried quickly rather than after authRetryMs', 2500);
  });

  it('does not handle a message that arrives after it refused, even one read together with the refusal', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', r));
    wss.on('connection', (ws) => {
      ws.once('message', (raw) => {
        const id = (JSON.parse(raw.toString()) as { id: number }).id;
        const sock = (ws as unknown as { _socket: Socket })._socket;
        sock.cork(); // the three frames go out in one write
        ws.send(JSON.stringify({ type: 'error', id, msg: { code: 9, msg: 'synthetic' } }));
        ws.send('not json');
        ws.send('not json');
        sock.uncork();
      });
    });
    try {
      const { f, frames, missed } = make({ url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}${WS_PATH}`, authRetryMs: 5000 });
      f.setKey(keyOf());
      await until(() => frames.filter((x) => x.direction === 'in' && x.data === 'not json').length >= 2, 'the frames after the refusal');
      await sleep(50);
      expect(f.stats().bad).toBe(0);
      expect(f.stats().received.bad).toBeUndefined(); // only the refusal itself was handled
      expect(missed).toEqual([]);
    } finally {
      feeds.forEach((x) => x.stop());
      for (const c of wss.clients) c.terminate();
      await new Promise((r) => wss.close(r));
    }
  });
});

describe('subscriptions that end', () => {
  it.each([10, 25])('subscribes again after Kalshi ends one with error %i and unsubscribed', async (code) => {
    const { f, states } = await live();
    expect(server.endSubscription('user_orders', code)).toBe(1);
    await until(() => !f.isLive(), 'the feed to stop being live');
    await until(() => f.isLive(), 'live again');
    expect(subscribes('user_orders').length).toBe(2);
    expect(subscribes('fill').length).toBe(1); // only the one that ended
    expect(f.stats().resubscribes).toBe(1);
    expect(states.slice(-3)).toEqual(['live', 'connecting', 'live']);
  });

  it('subscribes again after an unsubscribed on its own, and takes the answer for a repeated subscribe (ok) as the confirmation', async () => {
    const { f, frames, starts } = await live();
    const sid = sidOf(frames, 'fill');
    server.pushRaw(JSON.stringify({ type: 'unsubscribed', sid }), 'fill'); // the fake keeps the subscription: a repeat is answered with ok
    await until(() => subscribes('fill').length === 2, 'the second subscribe');
    await until(() => f.isLive(), 'live again');
    await until(() => starts.length === 4, 'the stream start of the repeated subscribe');
    expect(frames.some((x) => x.direction === 'in' && (JSON.parse(x.data) as { type?: string }).type === 'ok')).toBe(true);
    expect(starts.slice(3)).toEqual(['fill']);
    expect(f.stats().commandTimeouts).toBe(0); // the ok answered the command: no deadline, no reconnect
    expect(server.accepted).toBe(1);
  });

  it.each([10, 25])('takes error %i with a sid for the end of that subscription even with no unsubscribed after it', async (code) => {
    const { f, frames, starts } = await live();
    const sid = sidOf(frames, 'fill');
    server.pushRaw(JSON.stringify({ type: 'error', sid, msg: { code, msg: 'synthetic' } }), 'fill');
    await until(() => subscribes('fill').length === 2, 'the second subscribe');
    await until(() => f.isLive() && starts.length === 4, 'live again');
    expect(starts.slice(3)).toEqual(['fill']);
    expect(f.stats().resubscribes).toBe(1);
    expect(server.accepted).toBe(1);
  });

  it.each([10, 25])('says a new stream has started for the channel only, once re-confirmed after error %i and unsubscribed', async (code) => {
    const { f, starts } = await live();
    expect(starts).toEqual([...PRIVATE_CHANNELS]);
    server.endSubscription('user_orders', code);
    await until(() => !f.isLive(), 'the feed to stop being live');
    await until(() => f.isLive(), 'live again');
    expect(starts).toEqual([...PRIVATE_CHANNELS, 'user_orders']);
  });

  it('says a new stream has started after an unsubscribed alone is answered by the repeated subscribe', async () => {
    const { f, frames, starts } = await live();
    server.pushRaw(JSON.stringify({ type: 'unsubscribed', sid: sidOf(frames, 'order_group_updates') }), 'order_group_updates');
    await until(() => starts.length === 4 && f.isLive(), 'the new stream');
    expect(starts.slice(3)).toEqual(['order_group_updates']);
  });

  it('subscribes again after another error on a subscribe, and reconnects when they keep coming', async () => {
    const { f, sessions } = make();
    server.failNextSubscribe('fill', 99);
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live after one error');
    expect(f.stats().resubscribes).toBe(1);
    expect(f.stats().errors['99']).toBe(1);
    expect(sessions).toEqual([true]);

    const b = make();
    server.failNextSubscribe('fill', 99, 5);
    b.f.setKey(keyOf());
    await until(() => b.sessions.length === 2 && b.f.isLive(), 'a second session after five errors in a row', 4000);
    expect(b.logs.some((l) => l.includes('keep failing'))).toBe(true);
  });

  it('does not take an unsubscribed for a sid it does not know for anything', async () => {
    const { f } = await live();
    server.pushRaw(JSON.stringify({ type: 'unsubscribed', sid: 99999 }));
    await sleep(60);
    expect(f.isLive()).toBe(true);
    expect(subscribes('fill').length).toBe(1);
  });

  it('ends a confirm / error 10 loop in a new connection after five, instead of subscribing again for ever', async () => {
    const { f, sessions, logs } = await live();
    for (let i = 0; i < 4; i++) {
      server.endSubscription('fill');
      await until(() => !f.isLive(), 'the feed to stop being live');
      await until(() => f.isLive(), 'live again');
    }
    expect(server.accepted).toBe(1);
    expect(f.stats().resubscribes).toBe(4);
    server.endSubscription('fill'); // the fifth loss in a row, each time confirmed in between
    await until(() => sessions.length === 2 && f.isLive(), 'a second session after the fifth', 4000);
    expect(logs.some((l) => l.includes('keep failing'))).toBe(true);
    expect(f.stats().resubscribes).toBe(4);
  });

  it('does not carry the streak of a channel that stayed confirmed for healthyMs before it was lost', async () => {
    const { f } = await live({ healthyMs: 300 });
    for (let i = 0; i < 3; i++) {
      server.endSubscription('fill');
      await until(() => !f.isLive(), 'the feed to stop being live');
      await until(() => f.isLive(), 'live again');
    }
    await sleep(350); // the channel stays confirmed past healthyMs
    for (let i = 0; i < 4; i++) {
      server.endSubscription('fill'); // the first of these starts the count afresh: 4 more in all, not 7 in a row
      await until(() => !f.isLive(), 'the feed to stop being live');
      await until(() => f.isLive(), 'live again');
    }
    expect(server.accepted).toBe(1);
    expect(f.stats().resubscribes).toBe(7);
  });

  it('does not take a channel for confirmed since long ago after it was lost: errors on its next subscribes count in a row', async () => {
    const { f, sessions, logs } = await live({ healthyMs: 300 });
    await sleep(350); // the channel has stayed confirmed past healthyMs
    server.failNextSubscribe('fill', 99, 4);
    server.endSubscription('fill'); // the loss starts the streak at 1; the four errors make five with none confirmed in between
    await until(() => sessions.length === 2 && f.isLive(), 'a second session after the fifth failure in a row', 4000);
    expect(logs.some((l) => l.includes('keep failing'))).toBe(true);
    expect(f.stats().resubscribes).toBe(4);
  });
});

describe('messages', () => {
  it('hands on fills, order updates and group updates through their callbacks', async () => {
    const { fills, orders, groups } = await live();
    server.pushPrivate('fill', 'fill', fillMsg());
    server.pushPrivate('user_orders', 'user_order', orderMsg({ status: 'executed', fill_count_fp: '2.00', remaining_count_fp: '0.00' }));
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('created', { contracts_limit_fp: '10.00' }));
    await until(() => fills.length === 1 && orders.length === 1 && groups.length === 1, 'all three');
    expect(fills[0]).toMatchObject({ tradeId: 'T-SECRET-1', ticker: 'MKT-A', yesPrice: 5600, count: 100, outcomeSide: 'yes', bookSide: 'bid', isTaker: true });
    expect(orders[0]).toMatchObject({ orderId: 'O-SECRET-1', status: 'executed', fillCount: 200, remainingCount: 0, initialCount: 200 });
    expect(groups[0]).toEqual({ eventType: 'created', orderGroupId: 'G-SECRET-1', contractsLimit: 1000 });
  });

  it('hands on each fill with the frame text exactly as received (byte for byte), and puts none of it in a log line or a state detail', async () => {
    const { f, fills, raws, logs, details, frames } = await live();
    // Odd spacing and key order on purpose: a re-serialised frame would differ.
    const frame = `{ "msg" :${JSON.stringify(fillMsg({ trade_id: 'T-RAW-1', note: 'RAWFRAMEMARK-31' }))},  "type":"fill" ,"sid" : ${sidOf(frames, 'fill')} }`;
    server.pushRaw(frame);
    await until(() => fills.length === 1, 'the fill');
    expect(fills[0]!.tradeId).toBe('T-RAW-1');
    expect(raws).toEqual([frame]);
    server.pushRaw('{"type":"fill","msg":RAWFRAMEMARK-31'); // unreadable: counted, and its text goes nowhere
    server.pushRaw('{"type":"fill","msg":{"trade_id":"x"},"sid":99999} RAWFRAMEMARK-31'); // not JSON as a whole
    await until(() => f.stats().bad >= 2, 'the unreadable ones');
    expect(raws.length).toBe(1);
    expect(logs.concat(details).some((l) => l.includes('RAWFRAMEMARK-31'))).toBe(false);
    expect(JSON.stringify(f.stats())).not.toContain('RAWFRAMEMARK-31');
  });

  it('keeps going when a callback throws, and counts it', async () => {
    const seen: string[] = [];
    const { f, logs } = await live({
      onFill: (x) => {
        seen.push(x.tradeId);
        throw new Error('boom');
      },
      onOrder: () => {
        throw new Error('boom');
      },
      onGroup: () => {
        throw new Error('boom');
      },
      onStreamStart: () => {
        throw new Error('boom');
      },
      onMissed: () => {
        throw new Error('boom');
      },
      onState: () => {
        throw new Error('boom');
      },
    });
    const bad0 = f.stats().bad; // the three stream starts and the state changes of getting live
    expect(bad0).toBeGreaterThanOrEqual(3);
    server.pushPrivate('fill', 'fill', fillMsg());
    server.pushPrivate('fill', 'fill', fillMsg({ trade_id: 'T2' }));
    server.pushPrivate('user_orders', 'user_order', orderMsg());
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg());
    await until(() => seen.length === 2 && f.stats().bad >= bad0 + 4, 'the callbacks to be called and counted');
    const bad1 = f.stats().bad;
    server.pushRaw('not json'); // bad (counted), and onMissed throws too (counted)
    await until(() => f.stats().bad >= bad1 + 2, 'the bad message and the throwing onMissed');
    server.endSubscription('user_orders'); // a new stream start that throws
    await until(() => f.stats().bad >= bad1 + 3 && f.isLive(), 'the throwing stream start, and live again');
    expect(f.isLive()).toBe(true);
    expect(logs.every((l) => !l.includes('boom'))).toBe(true);
  });

  it('counts and logs bad, ignored and unknown-sid messages with fixed phrases, never their text', async () => {
    const { f, fills, orders, groups, logs, frames, missed } = await live();
    server.pushRaw('{"type":"fill","msg":SECRET-TEXT');
    server.pushRaw(JSON.stringify({ type: 'fill', sid: sidOf(frames, 'fill'), msg: { trade_id: 'T-SECRET-2' } })); // required fields missing
    server.pushRaw(JSON.stringify({ type: 'something_new', sid: 99998, msg: { note: 'SECRET-TEXT' } })); // a sid nobody confirmed
    server.pushRaw(JSON.stringify({ type: 'fill', sid: 99999, msg: fillMsg() })); // a subscription nobody confirmed
    server.pushRaw(JSON.stringify({ type: 'fill', sid: sidOf(frames, 'user_orders'), msg: fillMsg() })); // another channel's sid
    server.pushRaw(JSON.stringify({ type: 'user_order', sid: sidOf(frames, 'fill'), msg: orderMsg() }));
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid: sidOf(frames, 'fill'), seq: 1, msg: groupMsg() }));
    await until(() => f.stats().unknownSid === 4 && f.stats().bad === 2 && f.stats().ignored === 1, 'the counts');
    expect(fills.length + orders.length + groups.length).toBe(0);
    expect(f.isLive()).toBe(true);
    expect(missed.length).toBe(6); // two unreadable and four unknown; the ignored one says nothing
    for (const l of logs) for (const secret of ['SECRET', 'T-SECRET', 'MKT-A', 'something_new']) expect(l).not.toContain(secret);
    expect(logs).toContain('a message from Kalshi could not be read');
    expect(logs).toContain('a message of a kind this feed does not use');
    expect(logs).toContain('a message for a subscription that is not confirmed');
  });

  it('still says a message was missed when the log function throws, and does not count that as a bad message', async () => {
    const { f, missed } = await live({
      log: () => {
        throw new Error('log boom');
      },
    });
    server.pushRaw('not json');
    await until(() => missed.length === 1, 'the missed signal');
    expect(missed).toEqual([{ channel: undefined, why: 'unreadable' }]);
    expect(f.stats().bad).toBe(1); // the message only
    expect(f.isLive()).toBe(true);
  });

  it('logs a repeating fault no more often than logEveryMs', async () => {
    const { f, logs } = await live({ logEveryMs: 10_000 });
    for (let i = 0; i < 5; i++) server.pushRaw('not json');
    await until(() => f.stats().bad === 5, 'five bad messages');
    expect(logs.filter((l) => l.includes('could not be read')).length).toBe(1);
  });

  it('notices a gap in the order-group sequence, tells the raw recorder, and still hands the message on; fills and orders have none', async () => {
    const { f, groups, events, frames, missed } = await live();
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('created'));
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('triggered'));
    server.pushPrivate('fill', 'fill', fillMsg());
    server.pushPrivate('user_orders', 'user_order', orderMsg());
    await until(() => groups.length === 2, 'two group messages');
    expect(f.stats().gaps).toBe(0);
    expect(missed).toEqual([]);
    server.skipSeq('order_group_updates');
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('reset'));
    await until(() => groups.length === 3, 'the third');
    expect(f.stats().gaps).toBe(1);
    expect(missed).toEqual([{ channel: 'order_group_updates', why: 'gap' }]);
    const gaps = events.filter((e) => e.kind === 'gap');
    expect(gaps.length).toBe(1);
    const g = gaps[0] as Extract<RawEvent, { kind: 'gap' }>;
    expect(g.sid).toBe(sidOf(frames, 'order_group_updates'));
    expect(g.got).toBe(g.expected + 1);
    expect(g.connection).toBe(1);
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('deleted'));
    await until(() => groups.length === 4, 'the fourth');
    expect(f.stats().gaps).toBe(1); // the count goes on from the message after the gap
    expect(missed.length).toBe(1);
  });

  it('drops a repeated group sequence number without saying anything was missed, and counts it', async () => {
    const { f, groups, missed, frames, logs } = await live();
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('created')); // seq 1
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('triggered')); // seq 2
    await until(() => groups.length === 2, 'two group messages');
    const sid = sidOf(frames, 'order_group_updates');
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid, seq: 2, msg: groupMsg('reset') }));
    await until(() => f.stats().duplicates === 1, 'the repeat to be counted');
    expect(groups.length).toBe(2);
    expect(missed).toEqual([]);
    expect(f.stats().gaps).toBe(0);
    expect(logs).toContain('a repeated or out-of-order order-group message');
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('deleted')); // seq 3: lastSeq stayed 2
    await until(() => groups.length === 3, 'the next');
    expect(f.stats().gaps).toBe(0);
  });

  it('drops a step back in the group sequence, says something may be missed, and goes on from the highest number', async () => {
    const { f, groups, missed, frames, events } = await live();
    for (const t of ['created', 'triggered', 'reset']) server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg(t)); // 1, 2, 3
    await until(() => groups.length === 3, 'three group messages');
    const sid = sidOf(frames, 'order_group_updates');
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid, seq: 1, msg: groupMsg('deleted') }));
    await until(() => f.stats().duplicates === 1, 'the step back to be counted');
    expect(groups.length).toBe(3);
    expect(missed).toEqual([{ channel: 'order_group_updates', why: 'gap' }]);
    expect(f.stats().gaps).toBe(0);
    expect(events.some((e) => e.kind === 'gap')).toBe(false);
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('deleted')); // seq 4: next after lastSeq 3, no gap
    await until(() => groups.length === 4, 'the next');
    expect(f.stats().gaps).toBe(0);
    expect(missed.length).toBe(1);
  });

  it('takes the first group message of a subscription as the start of the sequence, whatever its number', async () => {
    const { f, groups, missed, events, frames } = await live();
    const sid = sidOf(frames, 'order_group_updates');
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid, seq: 41, msg: groupMsg('created') }));
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid, seq: 42, msg: groupMsg('triggered') }));
    await until(() => groups.length === 2, 'two group messages');
    expect(f.stats().gaps).toBe(0);
    expect(f.stats().duplicates).toBe(0);
    expect(missed).toEqual([]);
    expect(events.some((e) => e.kind === 'gap')).toBe(false);
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid, seq: 44, msg: groupMsg('reset') }));
    await until(() => groups.length === 3, 'the third');
    expect(f.stats().gaps).toBe(1);
    const g = events.find((e) => e.kind === 'gap') as Extract<RawEvent, { kind: 'gap' }>;
    expect([g.expected, g.got]).toEqual([43, 44]);
  });

  it('starts the group sequence afresh when the channel is confirmed again under a new sid', async () => {
    const { f, groups, missed, starts } = await live();
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('created')); // seq 1
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('triggered')); // seq 2
    await until(() => groups.length === 2, 'two group messages');
    server.pushRaw(JSON.stringify({ type: 'subscribed', msg: { channel: 'order_group_updates', sid: 777 } })); // no unsubscribed before it
    await until(() => starts.length === 4, 'the new confirmation');
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid: 777, seq: 1, msg: groupMsg('reset') }));
    await until(() => groups.length === 3, 'the message on the new sid');
    expect(f.stats().duplicates).toBe(0);
    expect(f.stats().gaps).toBe(0);
    expect(missed).toEqual([]);
  });

  it('starts the group sequence afresh at every subscription', async () => {
    const { f, groups } = await live();
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg());
    server.endSubscription('order_group_updates');
    await until(() => !f.isLive(), 'the end');
    await until(() => f.isLive(), 'live again');
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('deleted'));
    await until(() => groups.length === 2, 'the message on the new subscription');
    expect(f.stats().gaps).toBe(0);
  });
});

describe('missed messages', () => {
  it('says so, with the channel, for a fill, an order and a group that could not be read, and without one for text that is not JSON', async () => {
    const { f, frames, missed, fills, orders, groups } = await live();
    server.pushRaw(JSON.stringify({ type: 'fill', sid: sidOf(frames, 'fill') })); // no msg
    server.pushRaw(JSON.stringify({ type: 'user_order', sid: sidOf(frames, 'user_orders') }));
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid: sidOf(frames, 'order_group_updates'), seq: 1 }));
    server.pushRaw('not json');
    await until(() => missed.length === 4, 'four missed signals');
    expect(missed).toEqual([
      { channel: 'fill', why: 'unreadable' },
      { channel: 'user_orders', why: 'unreadable' },
      { channel: 'order_group_updates', why: 'unreadable' },
      { channel: undefined, why: 'unreadable' },
    ]);
    expect(f.stats().bad).toBe(4);
    expect(fills.length + orders.length + groups.length).toBe(0);
  });

  it('says so for a fill, an order and a group for a sid nobody confirmed, or another channel\'s, and does not deliver them', async () => {
    const { f, frames, missed, fills, orders, groups } = await live();
    server.pushRaw(JSON.stringify({ type: 'fill', sid: 99999, msg: fillMsg() }));
    server.pushRaw(JSON.stringify({ type: 'user_order', sid: 99999, msg: orderMsg() }));
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid: 99999, seq: 1, msg: groupMsg() }));
    server.pushRaw(JSON.stringify({ type: 'fill', sid: sidOf(frames, 'order_group_updates'), msg: fillMsg() })); // another channel's sid
    await until(() => missed.length === 4, 'four missed signals');
    expect(missed).toEqual([
      { channel: 'fill', why: 'unknown-subscription' },
      { channel: 'user_orders', why: 'unknown-subscription' },
      { channel: 'order_group_updates', why: 'unknown-subscription' },
      { channel: 'fill', why: 'unknown-subscription' },
    ]);
    expect(f.stats().unknownSid).toBe(4);
    expect(f.stats().late).toBe(0);
    expect(fills.length + orders.length + groups.length).toBe(0);
  });

  it('delivers a late message from a sid this session confirmed earlier for the same channel, counts it, and says nothing missed', async () => {
    const { f, frames, missed, fills, raws, orders } = await live();
    const oldFill = sidOf(frames, 'fill');
    const oldOrder = sidOf(frames, 'user_orders');
    server.endSubscription('fill');
    server.endSubscription('user_orders');
    await until(() => !f.isLive(), 'the end');
    await until(() => f.isLive(), 'live again');
    expect(sidOf(frames, 'fill')).not.toBe(oldFill);
    const lateFrame = `{"sid": ${oldFill} ,  "msg":${JSON.stringify(fillMsg({ trade_id: 'T-LATE' }))}, "type" : "fill"}`;
    server.pushRaw(lateFrame);
    server.pushRaw(JSON.stringify({ type: 'user_order', sid: oldOrder, msg: orderMsg() }));
    await until(() => fills.length === 1 && orders.length === 1, 'the late messages');
    expect(fills[0]!.tradeId).toBe('T-LATE');
    expect(raws).toEqual([lateFrame]); // a late fill carries its frame text too
    expect(f.stats().late).toBe(2);
    expect(f.stats().unknownSid).toBe(0);
    expect(missed).toEqual([]);
    // A late message of one channel under another channel's past sid is still unknown.
    server.pushRaw(JSON.stringify({ type: 'fill', sid: oldOrder, msg: fillMsg() }));
    await until(() => f.stats().unknownSid === 1, 'the unknown one');
    expect(missed).toEqual([{ channel: 'fill', why: 'unknown-subscription' }]);
    expect(fills.length).toBe(1);
  });

  it('delivers a late group message without the sequence check, which belongs to the new subscription', async () => {
    const { f, frames, missed, groups, events } = await live();
    const oldSid = sidOf(frames, 'order_group_updates');
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('created'));
    await until(() => groups.length === 1, 'the first');
    server.endSubscription('order_group_updates');
    await until(() => !f.isLive(), 'the end');
    await until(() => f.isLive(), 'live again');
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('triggered')); // seq 1 of the new subscription
    await until(() => groups.length === 2, 'the second');
    server.pushRaw(JSON.stringify({ type: 'order_group_updates', sid: oldSid, seq: 77, msg: groupMsg('reset') }));
    await until(() => groups.length === 3, 'the late one');
    expect(f.stats().late).toBe(1);
    server.pushPrivate('order_group_updates', 'order_group_updates', groupMsg('deleted')); // seq 2 of the new subscription
    await until(() => groups.length === 4, 'the next');
    expect(f.stats().gaps).toBe(0);
    expect(f.stats().duplicates).toBe(0);
    expect(events.some((e) => e.kind === 'gap')).toBe(false);
    expect(missed).toEqual([]);
  });

  it('says a message of an unused type on one of its subscriptions may have been missed: on the current sid and on a past one, not on an unknown or no sid', async () => {
    const { f, frames, missed } = await live();
    const oldFill = sidOf(frames, 'fill');
    server.pushRaw(JSON.stringify({ type: 'fill_v2', sid: oldFill, msg: { note: 'x' } }));
    server.pushRaw(JSON.stringify({ type: 'order_renamed', sid: sidOf(frames, 'user_orders'), msg: {} }));
    await until(() => missed.length === 2, 'the two on current sids');
    expect(missed).toEqual([
      { channel: 'fill', why: 'unreadable' },
      { channel: 'user_orders', why: 'unreadable' },
    ]);
    server.endSubscription('fill');
    await until(() => !f.isLive(), 'the end');
    await until(() => f.isLive(), 'live again');
    expect(missed.length).toBe(2); // the error 10 and unsubscribed for the old sid said nothing
    server.pushRaw(JSON.stringify({ type: 'fill_v2', sid: oldFill, msg: {} })); // a past sid
    await until(() => missed.length === 3, 'the one on a past sid');
    expect(missed[2]).toEqual({ channel: 'fill', why: 'unreadable' });
    server.pushRaw(JSON.stringify({ type: 'fill_v2', sid: 99997, msg: {} })); // unknown sid
    server.pushRaw(JSON.stringify({ type: 'fill_v2', msg: {} })); // no sid
    server.pushRaw('not json'); // a marker, after the two above
    await until(() => missed.length === 4, 'the marker');
    expect(missed[3]).toEqual({ channel: undefined, why: 'unreadable' });
    expect(f.stats().ignored).toBe(5);
  });

  it('says a channel error when an unsubscribed names no subscription of this session, and nothing for one on a past sid', async () => {
    const { f, frames, missed } = await live();
    const oldFill = sidOf(frames, 'fill');
    server.endSubscription('fill'); // error 10, then unsubscribed for the old sid: the normal follow-up
    await until(() => !f.isLive(), 'the end');
    await until(() => f.isLive(), 'live again');
    server.pushRaw(JSON.stringify({ type: 'unsubscribed', sid: oldFill })); // a past sid again: still silent
    server.pushRaw('not json'); // a marker
    await until(() => missed.length === 1, 'the marker');
    expect(missed).toEqual([{ channel: undefined, why: 'unreadable' }]);
    server.pushRaw(JSON.stringify({ type: 'unsubscribed' })); // no sid
    server.pushRaw(JSON.stringify({ type: 'unsubscribed', sid: 99999 })); // a sid of no subscription of this session
    await until(() => missed.length === 3, 'two channel errors');
    expect(missed.slice(1)).toEqual([
      { channel: undefined, why: 'channel-error' },
      { channel: undefined, why: 'channel-error' },
    ]);
    expect(f.isLive()).toBe(true);
    expect(subscribes('fill').length).toBe(2);
  });

  it('says a channel error when an error other than 10, 25, 8 or 9 names a confirmed subscription, and leaves it as it is', async () => {
    const { f, frames, missed, states } = await live();
    const sid = sidOf(frames, 'user_orders');
    server.pushRaw(JSON.stringify({ type: 'error', sid, msg: { code: 5, msg: 'synthetic' } }));
    await until(() => missed.length === 1, 'the channel error');
    expect(missed).toEqual([{ channel: 'user_orders', why: 'channel-error' }]);
    expect(f.isLive()).toBe(true);
    expect(f.state()).toBe('live');
    expect(states.filter((s) => s !== 'live' && s !== 'connecting').length).toBe(0);
    expect(subscribes('user_orders').length).toBe(1);
    expect(f.stats().resubscribes).toBe(0);
    expect(f.stats().errors['5']).toBe(1);
    // An error with a sid that is no subscription's says nothing.
    server.pushRaw(JSON.stringify({ type: 'error', sid: 99999, msg: { code: 5, msg: 'synthetic' } }));
    server.pushRaw('not json'); // a marker
    await until(() => missed.length === 2, 'the marker');
    expect(missed[1]).toEqual({ channel: undefined, why: 'unreadable' });
  });

  it('says nothing missed for an error other than 10, 25, 8 or 9 on a past sid', async () => {
    const { f, frames, missed } = await live();
    const oldFill = sidOf(frames, 'fill');
    server.endSubscription('fill');
    await until(() => !f.isLive(), 'the end');
    await until(() => f.isLive(), 'live again');
    server.pushRaw(JSON.stringify({ type: 'error', sid: oldFill, msg: { code: 5, msg: 'synthetic' } })); // a subscription that has ended
    server.pushRaw('not json'); // a marker, after it
    await until(() => missed.length === 1, 'the marker');
    expect(missed).toEqual([{ channel: undefined, why: 'unreadable' }]);
    expect(f.stats().errors['5']).toBe(1);
    expect(f.isLive()).toBe(true);
  });

  it('goes on to subscribe again for an error that fails a pending subscribe, although onMissed throws for the confirmed subscription it also names', async () => {
    const seen: { channel: PrivateChannel | undefined; why: PrivateMissedWhy }[] = [];
    const { f, frames } = make({
      commandTimeoutMs: 5000,
      onMissed: (x) => {
        seen.push(x);
        throw new Error('boom');
      },
    });
    server.dropNextCommand(1); // the subscribe for fill (command 1) is never answered, so it stays pending
    f.setKey(keyOf());
    await until(() => sidOf(frames, 'user_orders') >= 0 && sidOf(frames, 'order_group_updates') >= 0, 'the other two confirmed');
    server.pushRaw(JSON.stringify({ type: 'error', id: 1, sid: sidOf(frames, 'user_orders'), msg: { code: 5, msg: 'synthetic' } }));
    await until(() => f.isLive(), 'live, well before the command deadline', 1500);
    expect(seen).toEqual([{ channel: 'user_orders', why: 'channel-error' }]);
    expect(f.stats().resubscribes).toBe(1);
    expect(f.stats().bad).toBe(1); // the throwing callback, counted once
    expect(f.stats().commandTimeouts).toBe(0);
  });

  it('is not troubled by a throwing onMissed on an unknown sid', async () => {
    const { f } = await live({
      onMissed: () => {
        throw new Error('boom');
      },
    });
    server.pushRaw(JSON.stringify({ type: 'fill', sid: 99999, msg: fillMsg() }));
    await until(() => f.stats().unknownSid === 1 && f.stats().bad === 1, 'the count and the throwing callback');
    expect(f.isLive()).toBe(true);
  });
});

describe('the raw recorder\'s hooks', () => {
  it('gives every frame in and every command out, with connection numbers, and open and close events', async () => {
    const { f, frames, events, sessions } = await live();
    server.disconnectAll();
    await until(() => sessions.length === 2 && f.isLive(), 'the second session');
    const out = frames.filter((x) => x.direction === 'out');
    expect(out.length).toBe(6);
    expect(out.every((x) => !x.binary && (JSON.parse(x.data) as { cmd?: string }).cmd === 'subscribe')).toBe(true);
    expect(out.every((x) => typeof (JSON.parse(x.data) as { id?: unknown }).id === 'number')).toBe(true);
    expect(out.filter((x) => x.connection === 1).length).toBe(3);
    expect(out.filter((x) => x.connection === 2).length).toBe(3);
    const subscribed = frames.filter((x) => x.direction === 'in' && x.data.includes('"subscribed"'));
    expect(subscribed.map((x) => x.connection)).toEqual([1, 1, 1, 2, 2, 2]);
    expect(frames.every((x) => typeof x.atMs === 'number')).toBe(true);
    const lifecycle = events.filter((e) => e.kind === 'open' || e.kind === 'close').map((e) => `${e.kind}:${e.connection}`);
    expect(lifecycle).toEqual(['open:1', 'close:1', 'open:2']);
  });

  it('gives the close code of a connection Kalshi closed, and none for a session the feed dropped itself', async () => {
    const { f, events, sessions } = await live();
    server.disconnectAll(4001);
    await until(() => sessions.length === 2 && f.isLive(), 'the second session');
    const closes = events.filter((e) => e.kind === 'close') as Extract<RawEvent, { kind: 'close' }>[];
    expect(closes.length).toBe(1);
    expect(closes[0]!.code).toBe(4001);
    f.setKey(null);
    const dropped = events.filter((e) => e.kind === 'close') as Extract<RawEvent, { kind: 'close' }>[];
    expect(dropped.length).toBe(2);
    expect(dropped[1]!.code).toBeUndefined();
  });

  it('numbers an attempt that never opened, and says nothing of its close', async () => {
    const { f, events, frames } = make();
    server.failNextHandshake(500);
    f.setKey(keyOf());
    await until(() => f.isLive(), 'live');
    expect(events.filter((e) => e.kind === 'open').map((e) => e.connection)).toEqual([2]);
    expect(events.some((e) => e.kind === 'close')).toBe(false);
    expect(frames.every((x) => x.connection === 2)).toBe(true);
  });

  it('is not troubled by hooks that throw', async () => {
    const { f } = await live({
      onRaw: () => {
        throw new Error('boom');
      },
      onRawEvent: () => {
        throw new Error('boom');
      },
    });
    server.pushPrivate('fill', 'fill', fillMsg());
    await sleep(100);
    expect(f.isLive()).toBe(true);
  });

  it('records a frame as received, even one that cannot be read', async () => {
    const { f, frames } = await live();
    server.pushRaw('not json at all');
    await until(() => frames.some((x) => x.data === 'not json at all'), 'the frame');
    expect(f.stats().bad).toBe(1);
  });
});

describe('silentMs', () => {
  const START = 1_000_000_000_000;

  /** A feed on a clock the test moves by hand. The silence limit is out of reach, so moving the clock never ends the connection. */
  function onClock(extra: Partial<PrivateFeedOptions> = {}) {
    const clock = { ms: START };
    const ctx = make({ now: () => clock.ms, signNow: () => Date.now(), pingTimeoutMs: 1e12, ...extra });
    return { ...ctx, clock };
  }

  /** Live, with the fake's pings off and any ping already on its way delivered: the clock alone decides what silentMs says. */
  async function quiet(extra: Partial<PrivateFeedOptions> = {}) {
    const ctx = onClock(extra);
    ctx.f.setKey(keyOf());
    await until(() => ctx.f.isLive(), 'live');
    server.pinging = false;
    await sleep(100); // a ping sent before the switch has arrived by now (the clock has not moved, so it set the same time)
    return ctx;
  }

  it('is undefined with no key', () => {
    const { f } = onClock();
    expect(f.state()).toBe('no-key');
    expect(f.silentMs()).toBeUndefined();
  });

  it('is undefined while connecting, and while the channels are not all confirmed (not live), even with the socket open', async () => {
    const { f } = onClock({ commandTimeoutMs: 5000 });
    server.dropNextCommand(1); // the first subscribe is never answered
    f.setKey(keyOf());
    expect(f.silentMs()).toBeUndefined(); // the socket is not open yet
    await until(() => server.commands.length === 3, 'all three subscribes');
    await sleep(60);
    expect(Object.keys(server.subscriptions()).length).toBe(2); // two are confirmed
    expect(f.isLive()).toBe(false);
    expect(f.silentMs()).toBeUndefined();
  });

  it('is 0 once live, and grows with the clock while nothing is heard', async () => {
    const { f, clock } = await quiet();
    expect(f.silentMs()).toBe(0);
    clock.ms += 250;
    expect(f.silentMs()).toBe(250);
    clock.ms += 750;
    expect(f.silentMs()).toBe(1000);
    clock.ms += 60_000;
    expect(f.silentMs()).toBe(61_000);
    expect(f.isLive()).toBe(true); // the number does not end the connection by itself
  });

  it('goes back to 0 when a message arrives, and counts again from there', async () => {
    const { f, clock } = await quiet();
    clock.ms += 5_000;
    expect(f.silentMs()).toBe(5_000);
    server.pushPrivate('fill', 'fill', fillMsg());
    await until(() => f.silentMs() === 0, 'the silence to reset on a message');
    clock.ms += 300;
    expect(f.silentMs()).toBe(300);
    server.pushRaw(JSON.stringify({ type: 'something_new', sid: 99998, msg: {} })); // a message that is not used still shows Kalshi is there
    await until(() => f.silentMs() === 0, 'the silence to reset on a message that is not used');
  });

  it('goes back to 0 when a ping arrives, with no message at all', async () => {
    const { f, clock, fills, orders, groups } = await quiet();
    clock.ms += 5_000;
    expect(f.silentMs()).toBe(5_000);
    server.pinging = true; // the fake pings every 40 ms
    await until(() => f.silentMs() === 0, 'the silence to reset on a ping');
    server.pinging = false;
    expect(fills.length + orders.length + groups.length).toBe(0);
    await sleep(100);
    clock.ms += 400;
    expect(f.silentMs()).toBe(400);
  });

  it('is undefined while reconnecting after the socket closed', async () => {
    const { f, clock } = await quiet({ backoffBaseMs: 5_000, backoffMaxMs: 5_000 });
    clock.ms += 1_000;
    expect(f.silentMs()).toBe(1_000);
    server.disconnectAll();
    await until(() => f.state() === 'reconnecting', 'the loss to be noticed');
    expect(f.silentMs()).toBeUndefined();
    await sleep(100);
    expect(f.state()).toBe('reconnecting'); // still waiting out the backoff
    expect(f.silentMs()).toBeUndefined();
  });

  it('starts from 0 again in a new session after a reconnect, not from the old session\'s last sign of life', async () => {
    const { f, clock } = await quiet({ backoffBaseMs: 100, backoffMaxMs: 100 });
    clock.ms += 10_000;
    expect(f.silentMs()).toBe(10_000);
    server.disconnectAll();
    await until(() => f.state() === 'reconnecting', 'the loss to be noticed');
    expect(f.silentMs()).toBeUndefined();
    await until(() => f.isLive(), 'live in the new session');
    expect(f.silentMs()).toBe(0);
  });

  it('is undefined as soon as a channel is lost, and a number again once it is confirmed afresh', async () => {
    const { f } = await quiet({ commandTimeoutMs: 5000 });
    expect(f.silentMs()).toBe(0);
    server.pinging = true;
    server.endSubscription('user_orders');
    await until(() => !f.isLive(), 'the feed to stop being live');
    expect(f.silentMs()).toBeUndefined();
    await until(() => f.isLive(), 'live again');
    expect(f.silentMs()).toBe(0); // the clock has not moved
  });

  it('is undefined once the feed is stopped, and stays so', async () => {
    const { f, clock } = await quiet();
    expect(f.silentMs()).toBe(0);
    f.stop();
    expect(f.silentMs()).toBeUndefined();
    clock.ms += 1_000;
    expect(f.silentMs()).toBeUndefined();
    server.pinging = true;
    await sleep(100);
    expect(f.silentMs()).toBeUndefined();
  });

  it('is undefined once the key is taken away', async () => {
    const { f } = await quiet();
    expect(f.silentMs()).toBe(0);
    f.setKey(null);
    expect(f.state()).toBe('no-key');
    expect(f.silentMs()).toBeUndefined();
  });
});

describe('stopping', () => {
  it('closes for good: no reconnect, no new key, no resume, and a last state of stopped', async () => {
    const { f, states } = await live();
    f.stop();
    expect(f.state()).toBe('stopped');
    expect(f.isLive()).toBe(false);
    await until(() => server.connectionCount === 0, 'the connection to close');
    f.setKey(keyOf());
    f.resume();
    await sleep(100);
    expect(server.accepted).toBe(1);
    expect(states.at(-1)).toBe('stopped');
    f.stop();
  });

  it('does not reconnect after stop while a backoff is waiting', async () => {
    const { f } = make({ backoffBaseMs: 100, backoffMaxMs: 100 });
    server.failNextHandshake(500, 10);
    f.setKey(keyOf());
    await until(() => server.refused.length === 1, 'the first refusal');
    f.stop();
    const n = server.refused.length;
    await sleep(300);
    expect(server.refused.length).toBe(n);
  });
});
