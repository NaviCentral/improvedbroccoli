import { generateKeyPairSync, sign } from 'node:crypto';
import { createConnection } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { WS_PATH, SyntheticKalshiWs } from './synthetic-ws';

/** The fake's own protocol, at the socket level: the handshake's verdicts, the connection limit, and the replies to commands. Throwaway keys only. */

const KEY_ID = 'protocol-test-key';
const pair = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');

let server: SyntheticKalshiWs;
let url: string;
const open: WebSocket[] = [];

beforeEach(async () => {
  server = new SyntheticKalshiWs();
  server.addKey(KEY_ID, pair.publicKey);
  url = (await server.start()).url;
});
afterEach(async () => {
  for (const w of open.splice(0)) w.terminate();
  await server.stop();
});

function headers(over: { keyId?: string; timestamp?: string; signWith?: typeof pair.privateKey; signature?: string } = {}): Record<string, string> {
  const timestamp = over.timestamp ?? String(Date.now());
  const signature = over.signature ?? sign(null, Buffer.from(`${timestamp}GET${WS_PATH}`), over.signWith ?? pair.privateKey).toString('base64');
  return { 'KALSHI-ACCESS-KEY': over.keyId ?? KEY_ID, 'KALSHI-ACCESS-TIMESTAMP': timestamp, 'KALSHI-ACCESS-SIGNATURE': signature };
}

/** Connects with the given headers: the HTTP status of a refusal, or the open socket. */
function connect(h: Record<string, string> | undefined): Promise<{ status: number } | { ws: WebSocket }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: h });
    open.push(ws);
    ws.on('open', () => resolve({ ws }));
    ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode ?? 0 }));
    ws.on('error', (e) => (/Unexpected server response/.test(String(e)) ? undefined : reject(e)));
  });
}

async function session(): Promise<WebSocket> {
  const r = await connect(headers());
  if (!('ws' in r)) throw new Error(`refused with ${r.status}`);
  return r.ws;
}

/** Sends a command (text as given) and returns the next message. */
function ask(ws: WebSocket, text: string): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    ws.once('message', (raw) => resolve(JSON.parse(raw.toString())));
    ws.send(text);
  });
}
const cmd = (id: number, name: string, params: Record<string, unknown>) => JSON.stringify({ id, cmd: name, params });

describe('the handshake', () => {
  it('accepts a good signature', async () => {
    expect('ws' in (await connect(headers()))).toBe(true);
    expect(server.accepted).toBe(1);
  });
  it('refuses a request with no headers: 401', async () => {
    expect(await connect(undefined)).toEqual({ status: 401 });
    expect(server.refused).toEqual([401]);
  });
  it('refuses an unregistered key: 401', async () => {
    expect(await connect(headers({ keyId: 'someone-else' }))).toEqual({ status: 401 });
  });
  it('refuses a wrong signature: 401', async () => {
    expect(await connect(headers({ signWith: other.privateKey }))).toEqual({ status: 401 });
  });
  it('refuses a stale timestamp: 401', async () => {
    expect(await connect(headers({ timestamp: String(Date.now() - 10 * 60_000) }))).toEqual({ status: 401 });
  });
  it('refuses a non-numeric timestamp: 401', async () => {
    expect(await connect(headers({ timestamp: 'yesterday', signature: 'AAAA' }))).toEqual({ status: 401 });
  });
  it('refuses a key of a type it cannot verify with, without crashing: 401', async () => {
    (server as unknown as { keys: Map<string, unknown> }).keys.set('bad-type', {});
    expect(await connect(headers({ keyId: 'bad-type' }))).toEqual({ status: 401 });
  });
  it('answers 429 beyond maxConnections', async () => {
    await server.stop();
    server = new SyntheticKalshiWs({ maxConnections: 1 });
    server.addKey(KEY_ID, pair.publicKey);
    url = (await server.start()).url;
    expect('ws' in (await connect(headers()))).toBe(true);
    expect(await connect(headers())).toEqual({ status: 429 });
    expect(server.refused).toEqual([429]);
  });
});

describe('the commands', () => {
  it('answers subscribe with subscribed and a sid, then a repeat with an ok that takes seq 1', async () => {
    const ws = await session();
    const first = await ask(ws, cmd(1, 'subscribe', { channels: ['trade'], market_tickers: ['M1'] }));
    expect(first).toMatchObject({ type: 'subscribed', id: 1, msg: { channel: 'trade' } });
    expect(first.seq).toBeUndefined();
    const sid = first.sid;
    expect(first.msg.sid).toBe(sid);
    const again = await ask(ws, cmd(2, 'subscribe', { channels: ['trade'], market_tickers: ['M2'] }));
    expect(again).toMatchObject({ type: 'ok', id: 2, sid, seq: 1, msg: { market_tickers: ['M1', 'M2'] } });
  });
  it('answers unsubscribe with unsubscribed, which takes the next seq', async () => {
    const ws = await session();
    const sub = await ask(ws, cmd(1, 'subscribe', { channels: ['trade'], market_tickers: ['M1'] }));
    const gone = await ask(ws, cmd(2, 'unsubscribe', { sids: [sub.sid] }));
    expect(gone).toMatchObject({ type: 'unsubscribed', id: 2, sid: sub.sid, seq: 1 });
    expect(server.subscriptions()).toEqual({});
  });
  it('answers an unknown sid with error 7', async () => {
    const ws = await session();
    expect(await ask(ws, cmd(3, 'unsubscribe', { sids: [999] }))).toMatchObject({ type: 'error', id: 3, msg: { code: 7 } });
  });
  it('answers an unknown command with error 5', async () => {
    const ws = await session();
    expect(await ask(ws, cmd(4, 'dance', {}))).toMatchObject({ type: 'error', id: 4, msg: { code: 5 } });
  });
  it('answers malformed JSON with error 1', async () => {
    const ws = await session();
    expect(await ask(ws, '{not json')).toMatchObject({ type: 'error', id: 0, msg: { code: 1 } });
  });
});

/** Collects every message a socket receives from now on. */
function collect(ws: WebSocket): Record<string, any>[] {
  const got: Record<string, any>[] = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  return got;
}
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

describe('the private channels', () => {
  const PRIVATE = ['fill', 'user_orders', 'order_group_updates'] as const;

  it.each(PRIVATE)('accepts a subscribe to %s with no market filter, with a fresh sid, and sends no data', async (channel) => {
    const ws = await session();
    const got = collect(ws);
    ws.send(cmd(1, 'subscribe', { channels: [channel] }));
    await settle();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: 'subscribed', id: 1, msg: { channel } });
    expect(got[0]!.seq).toBeUndefined();
    expect(got[0]!.msg.sid).toBe(got[0]!.sid);
    expect(server.subscriptions()).toEqual({ [channel]: ['*'] });
  });

  it('gives each channel its own sid, and each connection its own', async () => {
    const a = await session();
    const b = await session();
    const sids: number[] = [];
    for (const ws of [a, b]) {
      for (const channel of PRIVATE) sids.push((await ask(ws, cmd(1, 'subscribe', { channels: [channel] }))).msg.sid);
    }
    expect(new Set(sids).size).toBe(6);
  });

  it('accepts all three in one subscribe, answering each', async () => {
    const ws = await session();
    const got = collect(ws);
    ws.send(cmd(1, 'subscribe', { channels: [...PRIVATE] }));
    await settle();
    expect(got.map((m) => m.msg.channel)).toEqual([...PRIVATE]);
    expect(got.every((m) => m.type === 'subscribed')).toBe(true);
  });

  it('applies a repeated subscribe to the existing sid, answering ok', async () => {
    const ws = await session();
    const first = await ask(ws, cmd(1, 'subscribe', { channels: ['fill'] }));
    const again = await ask(ws, cmd(2, 'subscribe', { channels: ['fill'] }));
    expect(again).toMatchObject({ type: 'ok', id: 2, sid: first.msg.sid });
    expect(server.subscriptions()).toEqual({ fill: ['*'] });
  });

  it('ignores a market filter on a private channel', async () => {
    const ws = await session();
    await ask(ws, cmd(1, 'subscribe', { channels: ['fill'], market_tickers: ['M1'] }));
    expect(server.subscriptions()).toEqual({ fill: ['*'] });
  });

  it('unsubscribes like any other channel', async () => {
    const ws = await session();
    const sub = await ask(ws, cmd(1, 'subscribe', { channels: ['user_orders'] }));
    const gone = await ask(ws, cmd(2, 'unsubscribe', { sids: [sub.msg.sid] }));
    expect(gone).toMatchObject({ type: 'unsubscribed', id: 2, sid: sub.msg.sid });
    expect(server.subscriptions()).toEqual({});
    expect(await ask(ws, cmd(3, 'unsubscribe', { sids: [sub.msg.sid] }))).toMatchObject({ type: 'error', msg: { code: 7 } });
  });

  it('keeps the four public channels working beside them, and error 8 for an unknown channel', async () => {
    const ws = await session();
    for (const channel of ['orderbook_delta', 'ticker', 'trade', 'market_lifecycle_v2']) {
      expect(await ask(ws, cmd(1, 'subscribe', { channels: [channel], market_tickers: ['M1'] }))).toMatchObject({ type: 'subscribed', msg: { channel } });
    }
    expect(await ask(ws, cmd(2, 'subscribe', { channels: ['orders'] }))).toMatchObject({ type: 'error', id: 2, msg: { code: 8 } });
    // An unknown channel anywhere in the list refuses the whole command: the private one named with it is not subscribed.
    expect(await ask(ws, cmd(3, 'subscribe', { channels: ['fill', 'orders'] }))).toMatchObject({ type: 'error', id: 3, msg: { code: 8 } });
    expect(server.subscriptions()).not.toHaveProperty('fill');
  });

  describe('the test seams', () => {
    it('failNextSubscribe answers the next subscribe of that channel with the code, once, and subscribes nothing', async () => {
      const ws = await session();
      server.failNextSubscribe('fill', 9);
      expect(await ask(ws, cmd(1, 'subscribe', { channels: ['user_orders'] }))).toMatchObject({ type: 'subscribed' }); // another channel is untouched
      expect(await ask(ws, cmd(2, 'subscribe', { channels: ['fill'] }))).toMatchObject({ type: 'error', id: 2, msg: { code: 9 } });
      expect(server.subscriptions()).toEqual({ user_orders: ['*'] });
      expect(await ask(ws, cmd(3, 'subscribe', { channels: ['fill'] }))).toMatchObject({ type: 'subscribed', id: 3, msg: { channel: 'fill' } });
    });

    it('failNextSubscribe takes a count', async () => {
      const ws = await session();
      server.failNextSubscribe('order_group_updates', 25, 2);
      expect(await ask(ws, cmd(1, 'subscribe', { channels: ['order_group_updates'] }))).toMatchObject({ type: 'error', msg: { code: 25 } });
      expect(await ask(ws, cmd(2, 'subscribe', { channels: ['order_group_updates'] }))).toMatchObject({ type: 'error', msg: { code: 25 } });
      expect(await ask(ws, cmd(3, 'subscribe', { channels: ['order_group_updates'] }))).toMatchObject({ type: 'subscribed' });
    });

    it('pushRaw sends the text exactly as given, to the connections subscribed to the channel', async () => {
      const subscribed = await session();
      const other = await session();
      await ask(subscribed, cmd(1, 'subscribe', { channels: ['fill'] }));
      await ask(other, cmd(1, 'subscribe', { channels: ['user_orders'] }));
      const raws: string[] = [];
      subscribed.on('message', (raw) => raws.push(raw.toString()));
      const otherGot = collect(other);
      const frame = '{"type":"fill","sid":1,"msg":{"trade_id":"t1"}}';
      expect(server.pushRaw(frame, 'fill')).toBe(1);
      await settle();
      expect(raws).toEqual([frame]);
      expect(otherGot).toEqual([]);
    });

    it('pushRaw with no channel goes to every open connection, even one with no subscription, and sends malformed text as is', async () => {
      const a = await session();
      const b = await session();
      const raws: string[] = [];
      for (const ws of [a, b]) ws.on('message', (raw) => raws.push(raw.toString()));
      expect(server.pushRaw('{not json')).toBe(2);
      await settle();
      expect(raws).toEqual(['{not json', '{not json']);
    });

    it('pushPrivate sends a message with the sid, to the subscribed connection only, and a seq only on order_group_updates', async () => {
      const ws = await session();
      const sub = await ask(ws, cmd(1, 'subscribe', { channels: ['fill'] }));
      const grp = await ask(ws, cmd(2, 'subscribe', { channels: ['order_group_updates'] }));
      const got = collect(ws);
      expect(server.pushPrivate('user_orders', 'user_order', { order_id: 'o' })).toBe(0);
      expect(server.pushPrivate('fill', 'fill', { trade_id: 't1' })).toBe(1);
      expect(server.pushPrivate('fill', 'fill', { trade_id: 't2' })).toBe(1);
      expect(server.pushPrivate('order_group_updates', 'order_group_updates', { order_group_id: 'g' })).toBe(1);
      expect(server.pushPrivate('order_group_updates', 'order_group_updates', { order_group_id: 'g' })).toBe(1);
      await settle();
      expect(got).toHaveLength(4);
      expect(got[0]).toMatchObject({ type: 'fill', sid: sub.msg.sid, msg: { trade_id: 't1' } });
      expect(got[0]).not.toHaveProperty('seq');
      expect(got[1]).not.toHaveProperty('seq');
      expect(got[2]).toMatchObject({ type: 'order_group_updates', sid: grp.msg.sid, seq: 1 });
      expect(got[3]).toMatchObject({ seq: 2 });
    });

    it.each([10, 25])('endSubscription sends error %i with the sid, then unsubscribed, and drops the subscription', async (code) => {
      const ws = await session();
      const sub = await ask(ws, cmd(1, 'subscribe', { channels: ['fill'] }));
      await ask(ws, cmd(2, 'subscribe', { channels: ['user_orders'] }));
      const got = collect(ws);
      expect(server.endSubscription('fill', code)).toBe(1);
      await settle();
      expect(got).toHaveLength(2);
      expect(got[0]).toMatchObject({ type: 'error', sid: sub.msg.sid, msg: { code } });
      expect(got[1]).toMatchObject({ type: 'unsubscribed', sid: sub.msg.sid });
      expect(server.subscriptions()).toEqual({ user_orders: ['*'] });
      expect(server.endSubscription('fill')).toBe(0); // nothing left to end
    });
  });
});

describe('starting and stopping', () => {
  it('rejects a start on a port that is taken', async () => {
    const second = new SyntheticKalshiWs();
    try {
      await expect(second.start(Number(new URL(url).port))).rejects.toThrow();
    } finally {
      await second.stop();
    }
  });

  it('stops even with a connection that never finished its handshake', async () => {
    const port = Number(new URL(url).port);
    const raw = createConnection({ port, host: '127.0.0.1' });
    raw.on('error', () => undefined);
    await new Promise<void>((resolve) => raw.once('connect', () => resolve()));
    raw.write('GET / HTTP/1.1\r\nHost: x\r\n'); // a request that is never finished
    await new Promise((r) => setTimeout(r, 50));
    const outcome = await Promise.race([server.stop().then(() => 'stopped'), new Promise((r) => setTimeout(() => r('held'), 2000))]);
    raw.destroy();
    expect(outcome).toBe('stopped');
  });
});
