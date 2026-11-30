import { generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { LiveFeed, type FeedOptions, type FeedState } from './feed';
import { KEY_ID, lv, make, pair, server, signer, sleep, until, url, useFeedServer } from './feed-test-support';
import { SyntheticKalshiWs, WS_PATH } from './synthetic-ws';
import type { WsFactory } from './ws-factory';
import type WebSocket from 'ws';

useFeedServer();

describe('connecting', () => {
  it('stays at "no key" without a key, and connects, signed, once it has one', async () => {
    const { f, states } = make();
    expect(f.currentState).toBe('no-key');
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    expect(states).toContain('connecting');
    expect(server.accepted).toBe(1);
    f.setKey(null);
    expect(f.currentState).toBe('no-key');
    await until(() => server.connectionCount === 0, 'the connection to close');
  });

  it('stops retrying when Kalshi does not accept the key, and says so; a new key starts afresh', async () => {
    const { f, states } = make();
    const other = generateKeyPairSync('ed25519');
    f.setKey({ signer: loadSigner(other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: KEY_ID }); // the wrong private key
    await until(() => f.currentState === 'auth-failed', 'auth-failed');
    await sleep(250);
    expect(server.refused).toEqual([401]); // one attempt, no retries
    expect(states.at(-1)).toBe('auth-failed');
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live with the right key');
  });

  it('tries a refused key again after a while (the clock may have been off), and goes live when it is accepted', async () => {
    const { f, states } = make({ authRetryMs: 150 });
    server.failNextHandshake(401); // a hiccup: the key is right
    f.setKey(signer());
    await until(() => f.currentState === 'auth-failed', 'auth-failed');
    expect(server.refused).toEqual([401]);
    await until(() => f.currentState === 'live', 'live after the slow retry', 4000);
    expect(server.refused).toEqual([401]); // one refusal, one retry, and it was accepted
    expect(states).toContain('auth-failed');
  });

  it('keeps trying a key that stays refused, at the slow rate, and a new key or a wake still starts afresh', async () => {
    const { f } = make({ authRetryMs: 120 });
    const other = generateKeyPairSync('ed25519');
    f.setKey({ signer: loadSigner(other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: KEY_ID });
    await until(() => server.refused.length >= 3 && f.currentState === 'auth-failed', 'three refusals, a slow retry apart', 4000);
    expect(f.currentState).toBe('auth-failed');
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live with the right key');
  });

  it('waits at least the rate-limit time after a 429 on the handshake', async () => {
    const { f } = make({ rateLimitWaitMs: 200 });
    server.failNextHandshake(429);
    const t0 = Date.now();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live after the 429');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    expect(server.refused).toEqual([429]);
  });

  it('backs off between failed attempts and then connects', async () => {
    const { f } = make({ backoffBaseMs: 50, backoffMaxMs: 400 });
    server.failNextHandshake(500, 3);
    const t0 = Date.now();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live after three failures');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50 + 100 + 200 - 20); // 50, then 100, then 200
    expect(f.stats().reconnects).toBe(3);
  });

  it('reconnects at once on resume, without waiting out a long backoff', async () => {
    const { f } = make({ backoffBaseMs: 5000, backoffMaxMs: 5000 });
    server.failNextHandshake(500);
    f.setKey(signer());
    await until(() => server.refused.length === 1, 'the first refusal');
    await until(() => f.stats().reconnects >= 1 && f.currentState === 'connecting', 'the client to have handled the refusal and set its 5 s backoff'); // counted just before the timer is set
    const t0 = Date.now();
    f.resume();
    await until(() => f.currentState === 'live', 'live after resume');
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('reconnects after a lost connection, and restores its subscriptions with fresh snapshots', async () => {
    const { f, sessions, missedTrades } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.synced === true, 'the first snapshot');
    server.pushDelta('M1', 'yes', 4100, 50);
    await until(() => f.bookOf('M1')?.bestBid?.price === 4100, 'the delta');
    const missedBefore = missedTrades();
    server.disconnectAll();
    await until(() => f.currentState === 'reconnecting' || f.currentState === 'live', 'the loss to be noticed');
    await until(() => sessions.length === 2 && f.bookOf('M1')?.synced === true, 'the second session and a new snapshot');
    expect(sessions).toEqual([true, false]);
    expect(f.bookOf('M1')!.bestBid!.price).toBe(4100); // the server's book, resynced
    expect(missedTrades()).toBeGreaterThan(missedBefore); // bars built from trades are told to refresh
    expect(server.subscriptions()).toEqual({ ticker: ['M1'], trade: ['M1'], orderbook_delta: ['M1'], market_lifecycle_v2: ['*'] });
  });

  it('treats 30 seconds (here 400 ms) without a ping or message as a dead connection and reconnects', async () => {
    const { f, sessions, logs } = make({ pingTimeoutMs: 300 });
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    server.pinging = false;
    await until(() => sessions.length >= 2, 'a second session after the silence', 4000);
    expect(logs.some((l) => l.includes('no ping'))).toBe(true);
  });
});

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
    const { f, states, data } = make({
      signNow: () => 1_700_000_000_000,
      socketFactory: (address, options) => {
        calls.push({ address, options });
        return fake as unknown as WebSocket;
      },
    });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => calls.length === 1, 'the factory to be called');
    expect(server.accepted).toBe(0); // no real connection was made
    expect(calls[0]!.address).toBe(url);
    const { headers, ...rest } = calls[0]!.options;
    expect(rest).toEqual({ handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: 2 * 1024 * 1024 });
    expect(Object.keys(headers).sort()).toEqual(['KALSHI-ACCESS-KEY', 'KALSHI-ACCESS-SIGNATURE', 'KALSHI-ACCESS-TIMESTAMP']);
    expect(headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1700000000000');
    expect(verify(null, Buffer.from(`1700000000000GET${WS_PATH}`), pair.publicKey, Buffer.from(headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true);

    // The socket's events reach the feed: its open makes the session live, and the feed's commands go to its `send`.
    expect(states).not.toContain('live');
    fake.emit('open');
    expect(f.currentState).toBe('live');
    const subscribes = fake.sent.map((t) => JSON.parse(t) as { id: number; cmd: string; params?: { channels: string[] } }).filter((c) => c.cmd === 'subscribe');
    expect(subscribes.length).toBeGreaterThan(0);
    const tickerCmd = subscribes.find((c) => c.params?.channels.includes('ticker'));
    expect(tickerCmd).toBeDefined();

    // A frame the socket emits reaches the feed's handlers.
    fake.emit('message', Buffer.from(JSON.stringify({ type: 'subscribed', id: tickerCmd!.id, msg: { channel: 'ticker', sid: 7 } })), false);
    fake.emit('message', Buffer.from(JSON.stringify({ type: 'ticker', sid: 7, msg: { market_ticker: 'M1', price_dollars: '0.5600', ts_ms: 1_700_000_000_000 } })), false);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ kind: 'ticker', ticker: 'M1', last: 5600 });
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
    f.setKey(signer());
    await until(() => fakes.length === 1, 'the first socket');
    fakes[0]!.emit('open');
    fakes[0]!.emit('close', 1006);
    await until(() => fakes.length === 2, 'the second socket after the loss');
    fakes[1]!.emit('open');
    expect(sessions).toEqual([true, false]);
    f.stop();
  });
});

describe('the time the connection is signed with (signNow, step 9c-i)', () => {
  /** A server that records each upgrade request's headers and drops it, so that the feed keeps reconnecting. */
  async function recordingServer() {
    const seen: { key?: string; ts?: string; sig?: string; path?: string }[] = [];
    const http: HttpServer = createHttpServer();
    http.on('upgrade', (req, socket) => {
      seen.push({ key: req.headers['kalshi-access-key'] as string, ts: req.headers['kalshi-access-timestamp'] as string, sig: req.headers['kalshi-access-signature'] as string, path: req.url });
      socket.destroy();
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const address = `ws://127.0.0.1:${(http.address() as AddressInfo).port}${WS_PATH}`;
    const close = async () => {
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
      f.setKey(signer());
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
      f.setKey(signer());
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
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live, signed with signNow');
    expect(server.refused).toEqual([]);
    expect(signed).toBe(1);
    server.pinging = false;
    skew += 10_000; // now moves on by 10 s: the silence limit (300 ms) is passed by now's clock, not by signNow's
    await until(() => sessions.length >= 2 && f.currentState === 'live', 'a second session after the silence', 4000);
    expect(logs.some((l) => l.includes('no ping'))).toBe(true);
    expect(signed).toBeGreaterThanOrEqual(2); // the reconnect signed with a fresh signNow()
    expect(server.refused).toEqual([]);
  });
});

describe('subscriptions', () => {
  it('subscribes each channel once for a market, with the order book only when asked, and always in YES terms', async () => {
    const { f } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => Object.keys(server.subscriptions()).length === 3, 'ticker, trade and lifecycle');
    expect(server.subscriptions()).toEqual({ ticker: ['M1'], trade: ['M1'], market_lifecycle_v2: ['*'] });
    f.watch('M2', { book: true });
    await until(() => 'orderbook_delta' in server.subscriptions(), 'the order book');
    const book = server.commands.find((c) => c.channels?.includes('orderbook_delta'))!;
    expect(book.useYesPrice).toBe(true);
    expect(book.tickers).toEqual(['M2']);
  });

  it('adds and removes markets on the existing subscriptions, with a grace before removing, and no false gap from the replies', async () => {
    const { f } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    server.setBook('M2', [lv(3000, 100)], [lv(3600, 70)]);
    const release1 = f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.synced === true, 'M1 snapshot');
    const release2 = f.watch('M2', { book: true });
    await until(() => f.bookOf('M2')?.synced === true, 'M2 snapshot');
    expect(server.commands.filter((c) => c.action === 'add_markets').length).toBeGreaterThan(0);
    server.pushDelta('M1', 'yes', 4050, 10); // after the `ok` replies, which carry a seq
    await until(() => f.bookOf('M1')?.bestBid?.price === 4050, 'a delta after the replies');
    expect(f.stats().gaps).toBe(0);
    release2();
    expect(server.tickersOf('ticker')).toEqual(['M1', 'M2']); // still there inside the grace
    await until(() => server.tickersOf('ticker').join() === 'M1', 'M2 to be removed after the grace');
    expect(server.commands.some((c) => c.action === 'delete_markets')).toBe(true);
    release1();
    await until(() => Object.keys(server.subscriptions()).length === 0, 'everything unsubscribed');
    expect(f.bookOf('M1')).toBeUndefined();
  });

  it('does not take the sequence number of a reply (which Kalshi numbers like any message) for a gap in the next delta', async () => {
    const { f } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    server.setBook('M2', [lv(3000, 100)], [lv(3600, 70)]);
    f.watch('M1', { book: true });
    const release2 = f.watch('M2', { book: true });
    await until(() => f.bookOf('M1')?.synced === true && f.bookOf('M2')?.synced === true, 'both snapshots');
    release2(); // after the grace: delete_markets, whose `ok` reply takes a seq number
    await until(() => server.commands.some((c) => c.action === 'delete_markets' && c.channels === undefined) && server.tickersOf('orderbook_delta').join() === 'M1', 'M2 removed from the order-book subscription');
    server.pushDelta('M1', 'yes', 4100, 10);
    await until(() => f.bookOf('M1')?.bestBid?.price === 4100, 'a delta after the reply');
    expect(f.stats().gaps).toBe(0);
    expect(f.stats().resyncs).toBe(0);
  });

  it('shares one subscription between watchers of the same market, and keeps it until the last has gone', async () => {
    const { f } = make();
    f.setKey(signer());
    const a = f.watch('M1', { book: false });
    const b = f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'the subscription');
    a();
    await sleep(150);
    expect(server.tickersOf('ticker')).toEqual(['M1']); // the other watcher is still there
    b();
    await until(() => server.tickersOf('ticker').length === 0, 'removal after the last release');
    expect(server.commands.filter((c) => c.cmd === 'subscribe' && c.channels?.includes('ticker')).length).toBe(1);
  });

  it('cancels a pending removal when a watcher comes back inside the grace', async () => {
    const { f } = make({ graceMs: 200 });
    f.setKey(signer());
    const a = f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'the subscription');
    a();
    await sleep(80);
    f.watch('M1', { book: false });
    await sleep(300);
    expect(server.tickersOf('ticker')).toEqual(['M1']);
    expect(server.commands.some((c) => c.action === 'delete_markets' || c.cmd === 'unsubscribe')).toBe(false);
  });

  it('does not ask again for a market Kalshi refuses (too many on the subscription), and keeps the others', async () => {
    const { f, logs } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'M1');
    server.failNextCommand(26);
    f.watch('M2', { book: false });
    await until(() => f.stats().rejectedMarkets > 0, 'the refusal');
    await sleep(200);
    const adds = server.commands.filter((c) => c.action === 'add_markets' && c.tickers?.includes('M2')).length;
    expect(adds).toBe(2); // the ticker and the trade channels: asked once each, not again
    expect(f.stats().errors['26']).toBeGreaterThanOrEqual(1);
    expect(logs.some((l) => l.includes('code 26'))).toBe(true);
    expect(server.tickersOf('ticker')).toEqual(['M1']);
  });
});

describe('ticker, trade and lifecycle messages', () => {
  it('passes them on for watched markets only', async () => {
    const { f, data } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('trade').length === 1 && 'market_lifecycle_v2' in server.subscriptions(), 'subscriptions');
    server.pushTicker('M1', { last: 4500, bid: 4400, ask: 4600 });
    server.pushTicker('OTHER', { last: 1000 });
    server.pushTrade('M1', 4500, 300);
    server.pushLifecycle('M1', 'deactivated', { is_deactivated: true });
    server.pushLifecycle('OTHER', 'activated');
    await until(() => data.length >= 3, 'three messages');
    await sleep(60);
    expect(data.map((m) => m.kind)).toEqual(['ticker', 'trade', 'lifecycle']);
    expect(data[0]).toMatchObject({ kind: 'ticker', ticker: 'M1', last: 4500, yesBid: 4400, yesAsk: 4600 });
    expect(data[1]).toMatchObject({ kind: 'trade', ticker: 'M1', yesPrice: 4500, count: 300 });
    expect(data[2]).toMatchObject({ kind: 'lifecycle', ticker: 'M1', event: 'deactivated', isDeactivated: true });
  });

  it('says trades were missed when the trade sequence has a gap', async () => {
    const { f, missedTrades } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('trade').length === 1, 'the trade subscription');
    server.pushTrade('M1', 4500, 100);
    await until(() => f.stats().received.trade === 1, 'a trade');
    const before = missedTrades();
    server.skipSeq('trade');
    server.pushTrade('M1', 4600, 100);
    await until(() => f.stats().gaps === 1, 'the gap');
    expect(missedTrades()).toBeGreaterThan(before);
  });
});

describe('the order book', () => {
  async function watched(book: Parameters<SyntheticKalshiWs['setBook']> = ['M1', [lv(4000, 100), lv(4200, 50)], [lv(4600, 70), lv(4500, 30)]]) {
    const ctx = make();
    ctx.f.setKey(signer());
    server.setBook(...book);
    ctx.f.watch(book[0], { book: true });
    await until(() => ctx.f.bookOf(book[0])?.synced === true, 'the snapshot');
    return ctx;
  }

  it('takes the snapshot and applies deltas', async () => {
    const { f } = await watched();
    const b = f.bookOf('M1')!;
    expect(b.bestBid).toEqual({ price: 4200, qty: 50 });
    expect(b.bestAsk).toEqual({ price: 4500, qty: 30 });
    expect(b.reliable).toBe(true);
    server.pushDelta('M1', 'yes', 4300, 2500);
    server.pushDelta('M1', 'no', 4500, -30);
    await until(() => f.bookOf('M1')!.bestAsk?.price === 4600, 'the deltas');
    expect(f.bookOf('M1')!.bestBid).toEqual({ price: 4300, qty: 2500 });
  });

  it('resyncs through get_snapshot after a gap in the sequence, and the book matches the server again', async () => {
    const { f } = await watched();
    server.skipSeq('orderbook_delta');
    server.pushDelta('M1', 'yes', 4400, 100); // the client never sees a clean sequence for this one
    await until(() => f.stats().gaps === 1, 'the gap');
    await until(() => f.bookOf('M1')?.synced === true && f.bookOf('M1')!.bestBid!.price === 4400, 'the resync');
    expect(server.commands.some((c) => c.action === 'get_snapshot')).toBe(true);
    expect(f.stats().resyncs).toBe(1);
  });

  it('drops deltas while a market has no snapshot, rather than applying them to nothing', async () => {
    const { f } = await watched();
    server.ignoreGetSnapshot = true; // the resync gets no answer
    server.skipSeq('orderbook_delta');
    server.pushDelta('M1', 'yes', 4400, 100);
    await until(() => f.stats().gaps === 1, 'the gap');
    expect(f.bookOf('M1')!.synced).toBe(false);
    const dropped = f.stats().droppedDeltas;
    server.pushDelta('M1', 'yes', 4410, 100);
    await until(() => f.stats().droppedDeltas > dropped, 'the delta to be dropped');
    expect(f.bookOf('M1')!.reliable).toBe(false);
  });

  it('asks again when no snapshot comes, then rebuilds the subscription (unsubscribe, subscribe), and recovers', async () => {
    const { f } = await watched();
    server.ignoreGetSnapshot = true;
    server.skipSeq('orderbook_delta');
    server.pushDelta('M1', 'yes', 4400, 100);
    await until(() => f.stats().rebuilds === 1, 'the rebuild', 5000);
    await until(() => f.bookOf('M1')?.synced === true, 'a snapshot from the new subscription');
    expect(server.commands.some((c) => c.cmd === 'unsubscribe')).toBe(true);
    expect(server.commands.filter((c) => c.cmd === 'subscribe' && c.channels?.includes('orderbook_delta')).length).toBe(2);
    expect(f.bookOf('M1')!.bestBid!.price).toBe(4400);
  });

  it('resyncs a market whose level would go below zero (the book had diverged), and not the others', async () => {
    const { f } = await watched();
    server.setBook('M1', [lv(4000, 100), lv(4200, 50)], [lv(4600, 70), lv(4500, 30)]);
    server.pushDelta('M1', 'yes', 4200, -9000); // more than the client holds at 4200 (50)
    await until(() => f.stats().negatives === 1, 'the negative level');
    await until(() => f.bookOf('M1')?.synced === true, 'the resync');
    expect(f.bookOf('M1')!.bestBid).toEqual({ price: 4000, qty: 100 }); // the server's book: 4200 was reduced to nothing there too
  });

  it('raises the crossed-book alarm, resyncs once, and trusts the book again when it is fine', async () => {
    const { f, logs } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    server.crossNextSnapshot = true;
    f.watch('M1', { book: true });
    await until(() => f.stats().crossed >= 1, 'the alarm');
    await until(() => f.bookOf('M1')?.synced === true && f.bookOf('M1')!.reliable, 'a good snapshot after the resync');
    expect(logs.some((l) => l.includes('crossed'))).toBe(true);
    expect(f.stats().resyncs).toBeGreaterThanOrEqual(1);
  });

  it('marks a book unreliable when it is crossed again soon after the resync', async () => {
    const { f } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(5000, 100)], [lv(4600, 70)]); // crossed on the server itself: a resync cannot fix it
    f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.reliable === false && f.stats().crossed >= 2, 'the book to be marked unreliable', 4000);
    expect(f.bookOf('M1')!.synced).toBe(true);
  });

  it('tells the owner of a change through onBook, including when the sync is lost', async () => {
    const { f, bookChanges } = await watched();
    const before = bookChanges.length;
    server.pushDelta('M1', 'yes', 4300, 100);
    await until(() => bookChanges.length > before, 'a change');
    const lost = bookChanges.length;
    server.disconnectAll();
    await until(() => bookChanges.length > lost, 'the loss of sync to be reported');
  });

  it('records the first sequence number it sees on a channel (the docs do not say where it starts)', async () => {
    const { f } = await watched();
    expect(f.stats().firstSeq.orderbook_delta).toBe(1);
  });
});

describe('the feed talks only to production', () => {
  const PROD_WS = 'wss://external-api-ws.kalshi.com/trade-api/ws/v2';
  const DEMO_WS = 'wss://external-api.demo.kalshi.co/trade-api/ws/v2';
  const build = (environment: unknown, address: string | (() => string)) => new LiveFeed({ environment, url: address } as unknown as FeedOptions);

  it('needs its environment, and exposes it', () => {
    expect(() => new LiveFeed({ url: PROD_WS } as unknown as FeedOptions)).toThrow('the live feed needs its environment: production');
    expect(() => build('staging', PROD_WS)).toThrow('the live feed needs its environment: production');
    expect(() => build('demo', PROD_WS)).toThrow('the live feed needs its environment: production');
    expect(() => new LiveFeed(undefined as unknown as FeedOptions)).toThrow('the live feed needs its environment: production');
    expect(build('production', PROD_WS).environment).toBe('production');
  });

  it('refuses, at construction, an address on the demo domain, older hosts and a trailing dot included, and never names it', () => {
    const demoAddresses = [DEMO_WS, 'wss://demo-api.kalshi.co/trade-api/ws/v2', 'wss://demo-api.kalshi.co./trade-api/ws/v2', 'wss://kalshi.co/x'];
    const prodAddresses = [PROD_WS, 'wss://api.elections.kalshi.com/trade-api/ws/v2', 'wss://api.elections.kalshi.com./trade-api/ws/v2', 'wss://kalshi.com/x'];
    for (const a of demoAddresses) expect(() => build('production', a), a).toThrow("a production live feed can't use that address");
    for (const a of prodAddresses) expect(() => build('production', a), a).not.toThrow();
    try {
      build('production', DEMO_WS);
    } catch (e) {
      expect(String(e)).not.toContain('kalshi');
    }
  });

  it("refuses a wss: host that is not Kalshi's production (a look-alike or a mistyped one is not Kalshi), a ws: address that is not loopback and another scheme, with the same fixed phrase", () => {
    for (const a of ['wss://kalshi.com.cn/x', 'wss://example.test/x', 'wss://external-api-ws.kalshi.net/trade-api/ws/v2', 'wss://external-api-ws.kalshi.com.evil.test/x']) {
      expect(() => build('production', a), a).toThrow("a production live feed can't use that address");
    }
    for (const a of ['ws://example.test/x', 'ws://external-api.demo.kalshi.co/x', 'ws://external-api-ws.kalshi.com/x', 'ws://192.168.1.5:80/x', 'ws://localhost.example.com/x', 'http://127.0.0.1/x', 'https://example.test/x', 'not an address', '',
      // a user name, password, query or fragment, on Kalshi's own host or the fake's
      'wss://u@external-api-ws.kalshi.com/x', 'wss://:pw@external-api.demo.kalshi.co/x', 'wss://external-api-ws.kalshi.com/x?a=1',
      'wss://external-api.demo.kalshi.co/x#f', 'ws://u:pw@127.0.0.1/x', 'ws://127.0.0.1/x?a=1']) {
      expect(() => build('production', a), a).toThrow("a production live feed can't use that address");
    }
  });

  it('accepts the loopback fake, on 127.0.0.1, localhost and ::1', async () => {
    expect(() => build('production', 'ws://localhost:1/x')).not.toThrow();
    expect(() => build('production', 'ws://[::1]:1/x')).not.toThrow();
    expect(() => build('production', 'ws://127.4.5.6:1/x')).not.toThrow();
    const { f } = make({ environment: 'production' });
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live as production');
    f.stop();
    expect(server.accepted).toBe(1);
  });

  it('does not connect, stops with a fixed phrase and does not retry when a function gives an address on the demo domain', async () => {
    const asked: string[] = [];
    const details: string[] = [];
    const states: FeedState[] = [];
    const { f, logs } = make({
      environment: 'production',
      url: () => {
        asked.push('x');
        return 'wss://demo-api.kalshi.co/trade-api/ws/v2';
      },
      onState: (s, d) => {
        states.push(s);
        details.push(d);
      },
    });
    f.setKey(signer());
    expect(f.currentState).toBe('stopped');
    await sleep(250); // several backoffs (20 ms each) would have passed
    expect(asked).toEqual(['x']);
    expect(states).toEqual(['stopped']);
    expect(details).toEqual(['the connection address is not one this environment may use']);
    expect(f.stats().reconnects).toBe(0);
    expect(server.accepted).toBe(0);
    expect(server.refused).toEqual([]);
    expect([...details, ...logs].join(' ')).not.toContain('kalshi');
  });

  it('refuses, by the same fixed phrase, a function address that is not loopback on ws:, on the demo domain, or hidden behind userinfo', async () => {
    const cases: string[] = [
      'ws://example.test/x',
      'ws://192.168.1.5:80/x',
      'ws://localhost.example.com/x',
      'ws://localhost./x',
      'wss://external-api.demo.kalshi.co/trade-api/ws/v2',
      'ws://127.0.0.1@example.test/x', // the host is example.test
      'ws://localhost:80@example.test/x',
      'wss://external-api.demo.kalshi.co@external-api-ws.kalshi.com/x', // the host is the production one
    ];
    for (const address of cases) {
      const details: string[] = [];
      const { f, logs } = make({ environment: 'production', url: () => address, onState: (_s, d) => details.push(d) });
      f.setKey(signer());
      expect(f.currentState, address).toBe('stopped');
      expect(details, address).toEqual(['the connection address is not one this environment may use']);
      expect([...details, ...logs].join(' '), address).not.toContain('example');
      f.stop();
    }
    await sleep(50);
    expect(server.accepted).toBe(0);
    expect(server.refused).toEqual([]);
  });

  it('asks the function again after resume(): an address that is allowed by then connects, and one still refused changes nothing', async () => {
    const answers: string[] = ['wss://demo-api.kalshi.co/trade-api/ws/v2', 'wss://demo-api.kalshi.co/trade-api/ws/v2', url];
    let calls = 0;
    const { f, states } = make({ environment: 'production', url: () => answers[Math.min(calls++, answers.length - 1)]! });
    f.setKey(signer());
    expect(f.currentState).toBe('stopped');
    f.resume(); // refused again: asked again, still stopped, and no second state change
    expect(calls).toBe(2);
    expect(f.currentState).toBe('stopped');
    expect(states).toEqual(['stopped']);
    expect(server.accepted).toBe(0);
    f.resume(); // allowed now
    await until(() => f.currentState === 'live', 'live once the address is allowed');
    expect(calls).toBe(3);
    expect(states).toEqual(['stopped', 'connecting', 'live']);
    expect(server.accepted).toBe(1);
  });

  it('checks the address a function gives at every attempt: the fake once, then a refused address ends the retries', async () => {
    let calls = 0;
    const { f, states } = make({ environment: 'production', url: () => (++calls === 1 ? url : 'wss://demo-api.kalshi.co/trade-api/ws/v2') });
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    server.disconnectAll();
    await until(() => f.currentState === 'stopped', 'stopped at the refused address');
    await sleep(150);
    expect(calls).toBe(2);
    expect(f.currentState).toBe('stopped');
    expect(states.at(-1)).toBe('stopped');
    expect(server.accepted).toBe(1);
  });
});

describe('what is reported as a session that ended', () => {
  it('says nothing about attempts that failed before the connection opened, and reports the session that did open', async () => {
    const ends: number[] = [];
    const { f, missedTrades, sessions } = make({ onSessionEnd: (at) => ends.push(at) });
    server.failNextHandshake(500, 3);
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live after three failed handshakes');
    expect(server.refused).toEqual([500, 500, 500]);
    expect(f.stats().reconnects).toBe(3);
    expect(ends).toEqual([]);
    expect(missedTrades()).toBe(0);
    server.disconnectAll();
    await until(() => ends.length === 1 && sessions.length === 2, 'the opened session to be reported as ended, and a new one');
    expect(ends[0]).toBeGreaterThan(0);
    expect(missedTrades()).toBeGreaterThan(0);
  });

  it('says nothing about a refused key (a handshake that fails), also after the feed is stopped', async () => {
    const ends: number[] = [];
    const { f, missedTrades } = make({ onSessionEnd: (at) => ends.push(at), authRetryMs: 5000 });
    server.failNextHandshake(401);
    f.setKey(signer());
    await until(() => f.currentState === 'auth-failed', 'auth-failed');
    expect(ends).toEqual([]);
    expect(missedTrades()).toBe(0);
    f.stop();
    expect(ends).toEqual([]);
  });

  it('says nothing when a session whose handshake is still pending is dropped by a new key, a resume or a stop', async () => {
    const sockets: Socket[] = [];
    const hung = createServer((c) => sockets.push(c)); // accepts the TCP connection and never answers the upgrade
    await new Promise<void>((resolve) => hung.listen(0, '127.0.0.1', resolve));
    try {
      const port = (hung.address() as { port: number }).port;
      const ends: number[] = [];
      const { f, missedTrades } = make({ url: `ws://127.0.0.1:${port}/x`, onSessionEnd: (at) => ends.push(at) });
      f.setKey(signer());
      await until(() => sockets.length === 1, 'the first attempt to reach the server');
      expect(f.currentState).toBe('connecting');
      const other = generateKeyPairSync('ed25519');
      f.setKey({ signer: loadSigner(other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: '11111111-2222-3333-4444-555555555552' });
      await until(() => sockets.length === 2, 'the attempt of the new key');
      expect(ends).toEqual([]);
      expect(missedTrades()).toBe(0);
      f.resume();
      await until(() => sockets.length === 3, 'the attempt after the resume');
      expect(ends).toEqual([]);
      expect(missedTrades()).toBe(0);
      f.stop();
      expect(f.currentState).toBe('stopped');
      expect(ends).toEqual([]);
      expect(missedTrades()).toBe(0);
    } finally {
      for (const c of sockets) c.destroy();
      await new Promise<void>((resolve) => hung.close(() => resolve()));
    }
  });
});
