import { authHeaders } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { RawEvent, RawFrame } from './feed';
import { make, server, signer, until, useFeedServer } from './feed-test-support';

useFeedServer();

type Wire = { type?: string; cmd?: string; id?: number; sid?: number; seq?: number; params?: Record<string, unknown> };
const parse = (fr: RawFrame): Wire => {
  try {
    return JSON.parse(fr.data) as Wire;
  } catch {
    return {}; // a malformed frame is recorded as received; the helper must not throw on it
  }
};
/** Sends text to every connection of the fake as it is, which the fake's own pushes can't do (they always send JSON). */
const sendText = (text: string) => {
  const conns = (server as unknown as { conns: Set<{ socket: { send(s: string): void } }> }).conns;
  for (const c of conns) c.socket.send(text);
};

/** The hooks, recording into one list as well as their own, so the order of calls can be checked. */
function hooks() {
  const frames: RawFrame[] = [];
  const events: RawEvent[] = []; // everything but pings, which the fake sends every 40 ms and which would drown the others
  const pings: Extract<RawEvent, { kind: 'ping' }>[] = [];
  const order: string[] = [];
  return {
    frames,
    events,
    pings,
    order,
    opts: {
      onRaw: (fr: RawFrame) => {
        frames.push(fr);
        order.push(`raw:${fr.direction}:${fr.direction === 'in' ? (parse(fr).type ?? '') : (parse(fr).cmd ?? '')}`);
      },
      onRawEvent: (e: RawEvent) => {
        if (e.kind === 'ping') {
          pings.push(e);
          return;
        }
        events.push(e);
        order.push(`event:${e.kind}`);
      },
    },
  };
}

describe('the raw hooks', () => {
  it('hands over every frame received before the feed acts on it, with its exact text and the connection number', async () => {
    const h = hooks();
    const { f } = make({ ...h.opts, onData: (m) => h.order.push(`data:${m.kind}`) });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('trade').length === 1 && 'market_lifecycle_v2' in server.subscriptions(), 'subscriptions');
    server.pushTicker('M1', { last: 4500, bid: 4400, ask: 4600 });
    await until(() => h.order.includes('data:ticker'), 'the quote');
    // The raw ticker frame precedes the quote it carried.
    expect(h.order.indexOf('raw:in:ticker')).toBeGreaterThanOrEqual(0);
    expect(h.order.indexOf('raw:in:ticker')).toBeLessThan(h.order.indexOf('data:ticker'));
    const ticker = h.frames.find((fr) => fr.direction === 'in' && parse(fr).type === 'ticker')!;
    // Exact text: the compact JSON the fake sent, as received; text, not binary; the first session; the feed's clock.
    expect(ticker.data).toBe(JSON.stringify(JSON.parse(ticker.data)));
    expect(ticker.data.startsWith('{"type":"ticker"')).toBe(true);
    expect(ticker).toMatchObject({ direction: 'in', connection: 1, binary: false });
    expect(Math.abs(ticker.atMs - Date.now())).toBeLessThan(10_000);
    // Replies are in there too: nothing is filtered.
    expect(h.frames.some((fr) => fr.direction === 'in' && parse(fr).type === 'subscribed')).toBe(true);
    // Every frame handed over is counted by the feed (`received` counts bad frames too).
    const received = h.frames.filter((fr) => fr.direction === 'in').length;
    expect(received).toBe(Object.values(f.stats().received).reduce((a, b) => a + b, 0));
  });

  it('records a frame that cannot be parsed exactly as received, and the feed counts it as bad', async () => {
    const h = hooks();
    const { f, sessions } = make(h.opts);
    f.setKey(signer());
    await until(() => sessions.length === 1, 'the session');
    const odd = ['not json {', '{"type":"ticker","msg":', 'é 日本語 😀 	'];
    const badBefore = f.stats().bad;
    for (const text of odd) sendText(text);
    await until(() => f.stats().bad - badBefore === odd.length, 'the bad frames');
    const got = h.frames.filter((fr) => fr.direction === 'in').slice(-odd.length);
    expect(got.map((fr) => fr.data)).toEqual(odd);
    expect(got.every((fr) => fr.connection === 1 && !fr.binary)).toBe(true);
    // Counted once each: the frames handed over still match what the feed counted.
    const received = h.frames.filter((fr) => fr.direction === 'in').length;
    expect(received).toBe(Object.values(f.stats().received).reduce((a, b) => a + b, 0));
  });

  it('says every ping received on a live session, with the session number and the feed clock', async () => {
    const h = hooks();
    const { f, sessions } = make(h.opts);
    f.setKey(signer());
    await until(() => sessions.length === 1, 'the session');
    await until(() => h.pings.length >= 2, 'two pings');
    expect(h.pings[0]).toEqual({ kind: 'ping', atMs: expect.any(Number), connection: 1 });
    expect(Math.abs(h.pings[0]!.atMs - Date.now())).toBeLessThan(10_000);
    expect(h.pings[1]!.atMs).toBeGreaterThanOrEqual(h.pings[0]!.atMs);
    // The ping comes after the open of its session, and is not a frame: control frames never reach onRaw.
    expect(h.events[0]).toMatchObject({ kind: 'open', connection: 1 });
    expect(h.frames.every((fr) => fr.data !== 'heartbeat')).toBe(true);
    // A new session's pings carry its own number.
    server.disconnectAll();
    await until(() => sessions.length === 2, 'the second session');
    const before = h.pings.length;
    await until(() => h.pings.length > before && h.pings.at(-1)!.connection === 2, 'a ping on the second session');
  });

  it('never hands the signed headers to either hook', async () => {
    const h = hooks();
    // The handshake's real headers, as the fake receives them (the feed signs each attempt afresh, so a signature made here would differ).
    const handshakes: Record<string, string | string[] | undefined>[] = [];
    (server as unknown as { http: { on(e: 'upgrade', l: (req: { headers: Record<string, string | string[] | undefined> }) => void): void } }).http.on('upgrade', (req) =>
      handshakes.push(req.headers),
    );
    const { f, sessions } = make(h.opts);
    const s = signer();
    f.setKey(s);
    f.watch('M1', { book: false });
    await until(() => sessions.length === 1 && server.tickersOf('trade').length === 1, 'the session and the subscription');
    await until(() => h.pings.length >= 1, 'a ping');
    server.pushTicker('M1', { last: 4500, bid: 4400, ask: 4600 });
    await until(() => h.frames.some((fr) => fr.direction === 'in' && parse(fr).type === 'ticker'), 'the quote');
    const everything = JSON.stringify([h.frames, h.events, h.pings]);
    // The header names are the ones the signer produces; their values are the key id, a signature and a timestamp.
    const sample = authHeaders(s.signer, s.keyId, 'GET', '/trade-api/ws/v2', Date.now());
    expect(Object.keys(sample).length).toBeGreaterThan(0);
    for (const [name, value] of Object.entries(sample)) {
      expect(everything.toLowerCase()).not.toContain(name.toLowerCase());
      if (name.toLowerCase().includes('signature')) expect(everything).not.toContain(value);
    }
    expect(everything).not.toContain(s.keyId);
    // And the values the fake actually received: the key id and the signature of the handshake.
    expect(handshakes.length).toBeGreaterThanOrEqual(1);
    const sent = handshakes[0]!;
    const actual = [sent['kalshi-access-key'], sent['kalshi-access-signature']]; // not the timestamp: a bare number could equal a frame's own `atMs`
    expect(actual.every((v) => typeof v === 'string' && v.length > 0)).toBe(true);
    expect(actual[0]).toBe(s.keyId);
    for (const v of actual as string[]) expect(everything).not.toContain(v);
  });

  it('hands over every command sent, with its exact text', async () => {
    const h = hooks();
    const { f } = make(h.opts);
    f.setKey(signer());
    server.setBook('M1', [[4000, 100]], [[4600, 70]]);
    const release = f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.synced === true, 'the snapshot');
    server.skipSeq('orderbook_delta');
    server.pushDelta('M1', 'yes', 4400, 100); // a gap: the feed asks for a snapshot
    await until(() => h.frames.some((fr) => fr.direction === 'out' && parse(fr).params?.action === 'get_snapshot'), 'get_snapshot');
    release();
    await until(() => h.frames.some((fr) => fr.direction === 'out' && (parse(fr).cmd === 'unsubscribe' || parse(fr).params?.action === 'delete_markets')), 'the book to be dropped', 3000);
    const out = h.frames.filter((fr) => fr.direction === 'out');
    const cmds = out.map((fr) => parse(fr).cmd);
    expect(cmds).toContain('subscribe');
    expect(cmds).toContain('unsubscribe');
    expect(out.map((fr) => parse(fr).params?.action)).toEqual(expect.arrayContaining(['get_snapshot']));
    // What the server received, command by command, is what was handed over; the ids count up from 1 on the session.
    expect(cmds).toEqual(server.commands.slice(0, out.length).map((c) => c.cmd));
    expect(out.map((fr) => parse(fr).id)).toEqual(out.map((_, i) => i + 1));
    for (const fr of out) {
      expect(fr).toMatchObject({ direction: 'out', connection: 1, binary: false });
      expect(fr.data).toBe(JSON.stringify(JSON.parse(fr.data))); // compact, as the feed sends it
      expect(fr.data.startsWith('{"id":')).toBe(true);
    }
    expect(parse(out.find((fr) => parse(fr).cmd === 'subscribe')!).params).toMatchObject({ channels: expect.any(Array) });
    // The first command goes out before the first frame comes in.
    expect(h.order.findIndex((o) => o.startsWith('raw:out'))).toBeLessThan(h.order.findIndex((o) => o.startsWith('raw:in')));
  });

  it('does not hand over a command whose send threw: a command not sent is not recorded as sent', async () => {
    const h = hooks();
    const proto = WebSocket.prototype as unknown as { send: (this: unknown, ...a: unknown[]) => void };
    const real = proto.send;
    let refused = 0;
    proto.send = function (this: unknown, ...a: unknown[]) {
      // Only the feed's commands (the fake server's replies never carry a `cmd`).
      if (typeof a[0] === 'string' && a[0].includes('"cmd"')) {
        refused += 1;
        throw new Error('socket gone');
      }
      return real.apply(this, a);
    };
    try {
      const { f, sessions } = make(h.opts);
      f.setKey(signer());
      f.watch('M1', { book: false });
      await until(() => sessions.length === 1 && refused >= 1, 'a command the socket refused');
      expect(h.events[0]).toMatchObject({ kind: 'open', connection: 1 });
      expect(h.frames.filter((fr) => fr.direction === 'out')).toEqual([]);
    } finally {
      proto.send = real;
    }
  });

  it('says a session opened and closed (with the close code), and nothing for a handshake that failed; numbers count up with each socket', async () => {
    const h = hooks();
    const { f, sessions } = make(h.opts);
    server.failNextHandshake(500); // the first socket never opens
    f.setKey(signer());
    await until(() => sessions.length === 1, 'the session');
    expect(server.refused).toEqual([500]);
    expect(h.events).toEqual([{ kind: 'open', atMs: expect.any(Number), connection: 2 }]); // socket 1 failed: no open, no close
    expect(h.frames.every((fr) => fr.connection === 2)).toBe(true);
    server.disconnectAll(1001);
    await until(() => sessions.length === 2, 'the second session');
    expect(h.events.map((e) => `${e.kind}${e.connection}`)).toEqual(['open2', 'close2', 'open3']);
    expect(h.events[1]).toMatchObject({ kind: 'close', code: 1001 });
    f.setKey(null); // the feed drops its own session: a close without a code
    expect(h.events.at(-1)).toEqual({ kind: 'close', atMs: expect.any(Number), connection: 3 });
  });

  it('numbers the first session 1 and counts up across a lost connection', async () => {
    const h = hooks();
    const { f, sessions } = make(h.opts);
    f.setKey(signer());
    await until(() => sessions.length === 1, 'the session');
    expect(h.events).toEqual([{ kind: 'open', atMs: expect.any(Number), connection: 1 }]);
    server.disconnectAll();
    await until(() => sessions.length === 2, 'the second session');
    expect(h.events.map((e) => `${e.kind}${e.connection}`)).toEqual(['open1', 'close1', 'open2']);
    expect(h.events[1]).toMatchObject({ kind: 'close', code: 1006 });
  });

  it('says a gap on a subscription with its sid, the seq expected and the seq received, after the frame that showed it', async () => {
    const h = hooks();
    const { f } = make(h.opts);
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('trade').length === 1, 'the trade subscription');
    server.pushTrade('M1', 4500, 100);
    await until(() => f.stats().received.trade === 1, 'a trade');
    expect(h.events.filter((e) => e.kind === 'gap')).toEqual([]);
    const first = h.frames.map(parse).find((m) => m.type === 'trade')!;
    server.skipSeq('trade');
    server.pushTrade('M1', 4600, 100);
    await until(() => f.stats().gaps === 1, 'the gap');
    expect(h.events.filter((e) => e.kind === 'gap')).toEqual([
      { kind: 'gap', atMs: expect.any(Number), connection: 1, sid: first.sid, expected: first.seq! + 1, got: first.seq! + 2 },
    ]);
    expect(h.order.lastIndexOf('raw:in:trade')).toBeLessThan(h.order.indexOf('event:gap'));
  });

  it('says a gap on the order book too', async () => {
    const h = hooks();
    const { f } = make(h.opts);
    f.setKey(signer());
    server.setBook('M1', [[4000, 100]], [[4600, 70]]);
    f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.synced === true, 'the snapshot');
    server.skipSeq('orderbook_delta');
    server.pushDelta('M1', 'yes', 4400, 100);
    await until(() => f.stats().gaps === 1, 'the gap');
    const gaps = h.events.filter((e): e is Extract<RawEvent, { kind: 'gap' }> => e.kind === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ connection: 1, got: gaps[0]!.expected + 1 });
  });

  it('is not stopped by hooks that throw, and counts them', async () => {
    const { f, sessions, data } = make({
      onRaw: () => {
        throw new Error('boom');
      },
      onRawEvent: () => {
        throw new Error('boom');
      },
    });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => sessions.length === 1 && server.tickersOf('trade').length === 1, 'the session and the subscription');
    server.pushTicker('M1', { last: 4500, bid: 4400, ask: 4600 });
    await until(() => data.length === 1, 'the quote');
    server.pushTrade('M1', 4500, 100);
    await until(() => f.stats().received.trade === 1, 'a trade');
    server.skipSeq('trade');
    server.pushTrade('M1', 4600, 100);
    await until(() => f.stats().gaps === 1, 'the gap');
    server.disconnectAll();
    await until(() => sessions.length === 2, 'the second session');
    expect(f.currentState).toBe('live');
    expect(f.stats().bad).toBeGreaterThan(0);
  });
});
