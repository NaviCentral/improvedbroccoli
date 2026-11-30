import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { bookWatched, gap, lv, make, server, signer, sleep, until, useFeedServer } from './feed-test-support';

useFeedServer();

describe('what leaves the feed', () => {
  it('counts what it received and keeps no error text', async () => {
    const { f, logs } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'subscribed');
    server.failNextCommand(11);
    f.watch('M2', { book: false });
    await until(() => f.stats().errors['11'] === 1, 'an error');
    const stats = JSON.stringify(f.stats());
    expect(stats).not.toContain('synthetic error'); // the server's error text
    expect(logs.join('\n')).not.toContain('synthetic error');
    expect(f.stats().received.subscribed).toBeGreaterThanOrEqual(3);
  });
});

describe('robustness', () => {
  it('survives a callback that throws: the message is counted as bad, and the feed carries on', async () => {
    let boom = true;
    const { f } = make({
      onData: () => {
        if (boom) throw new Error('a bug in a callback');
      },
    });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'subscribed');
    server.pushTicker('M1', { last: 4500 });
    await until(() => f.stats().bad === 1, 'the failure to be counted');
    boom = false;
    const got: number[] = [];
    const { f: f2 } = make({ onData: (m) => void (m.kind === 'ticker' && got.push(m.last ?? -1)) });
    f2.setKey(signer());
    f2.watch('M1', { book: false });
    await until(() => server.connectionCount === 2, 'a second feed');
    await until(() => server.tickersOf('ticker').length === 1, 'subscribed');
    server.pushTicker('M1', { last: 4600 });
    await until(() => got.length > 0, 'a message after the failure');
    expect(f.currentState).toBe('live'); // the first feed was not brought down by its failing callback
  });

  it('does not reconnect once stopped', async () => {
    const { f } = make();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    f.stop();
    await sleep(200);
    expect(server.accepted).toBe(1);
    expect(f.currentState).toBe('stopped');
    f.setKey(signer()); // a key after stop is ignored
    await sleep(100);
    expect(server.accepted).toBe(1);
  });

  it('ignores a server that sends garbage, and counts it', async () => {
    const { f } = make();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    // The fake only sends well-formed messages, so reach in through a raw socket on the server side.
    const conns = (server as unknown as { conns: Set<{ socket: { send(s: string): void } }> }).conns;
    for (const c of conns) {
      c.socket.send('not json at all');
      c.socket.send('{"type":"orderbook_delta","sid":1,"seq":1,"msg":{"market_ticker":"M","price_dollars":"x","delta_fp":"1.00","side":"yes"}}');
    }
    await until(() => f.stats().bad === 2, 'both to be counted as bad');
    expect(f.currentState).toBe('live');
  });
});

const getSnapshots = () => server.commands.filter((c) => c.action === 'get_snapshot').length;

describe('resyncs, commands and missed trades', () => {
  it('still resyncs after a reconnect that came while a resync was queued (the timer was cleared but still looked set)', async () => {
    const { f, sessions } = await bookWatched({ resyncMinIntervalMs: 700, snapshotWaitMs: 4000 });
    gap('M1', 4300); // the first resync goes out at once
    await until(() => getSnapshots() === 1 && f.bookOf('M1')?.synced === true, 'the first resync');
    gap('M1', 4310); // inside the minimum interval: it is queued
    await until(() => f.stats().gaps === 2, 'the second gap');
    server.disconnectAll(); // the connection goes while it waits
    await until(() => sessions.length === 2 && f.bookOf('M1')?.synced === true, 'the second session');
    const before = getSnapshots();
    gap('M1', 4320);
    await until(() => getSnapshots() > before, 'a resync in the new session', 2500);
    await until(() => f.bookOf('M1')?.synced === true, 'the book to be synced again', 2500);
  });

  it('treats a command that is never answered as a broken connection, and restores the subscriptions on the new one', async () => {
    const { f, sessions } = make();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    server.dropNextCommand(); // the next command is received and never answered
    f.watch('M1', { book: false });
    await until(() => f.stats().commandTimeouts === 1, 'the deadline to pass', 3000);
    await until(() => sessions.length === 2 && server.tickersOf('ticker').join() === 'M1', 'the subscriptions on the new connection');
    expect(f.currentState).toBe('live');
  });

  it('does not take the seq of a get_snapshot reply that comes after the snapshots for a gap in the next delta', async () => {
    server.getSnapshotOk = 'after'; // the ok takes a seq number between the snapshot and the next delta
    const { f } = await bookWatched({ resyncMinIntervalMs: 20 });
    gap('M1', 4300);
    await until(() => f.stats().gaps === 1 && f.bookOf('M1')?.synced === true && f.stats().received.ok !== undefined, 'the resync and its ok');
    server.pushDelta('M1', 'yes', 4400, 10);
    await until(() => f.bookOf('M1')?.bestBid?.price === 4400, 'a delta after the ok');
    expect(f.stats().gaps).toBe(1); // only the real one
  });

  it('starts from the seq of a reply that is no answer to anything it asked', async () => {
    server.getSnapshotOk = 'before';
    const { f } = await bookWatched({ resyncMinIntervalMs: 20 });
    gap('M1', 4300);
    await until(() => f.stats().gaps === 1 && f.bookOf('M1')?.synced === true, 'the resync');
    server.pushDelta('M1', 'yes', 4400, 10);
    await until(() => f.bookOf('M1')?.bestBid?.price === 4400, 'a delta after');
    expect(f.stats().gaps).toBe(1);
  });

  it('tells the owner of missed trades at once, then at most once per cooldown, with one more at the end if some were held back', async () => {
    const { f, missedCalls } = make({ missedTradesCooldownMs: 250 });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('trade').length === 1, 'the trade subscription');
    server.pushTrade('M1', 4500, 100); // a first trade, so there is a count to break
    await until(() => f.stats().received.trade === 1, 'a trade');
    await sleep(300); // the cooldown from the connection has passed
    const base = missedCalls();
    for (let i = 0; i < 4; i++) {
      server.skipSeq('trade');
      server.pushTrade('M1', 4500 + i, 100);
    }
    await until(() => f.stats().gaps === 4, 'four gaps');
    expect(missedCalls() - base).toBe(1); // at once, and no more inside the cooldown
    await sleep(400);
    expect(missedCalls() - base).toBe(2); // one more once it ended, for the ones held back
    await sleep(400);
    expect(missedCalls() - base).toBe(2);
  });

  it('logs a repeating gap once, not at message rate', async () => {
    const { f, logs } = await bookWatched({ resyncMinIntervalMs: 20, logEveryMs: 5000 });
    for (let i = 0; i < 4; i++) {
      gap('M1', 4300 + i);
      await sleep(40);
    }
    expect(f.stats().gaps).toBeGreaterThanOrEqual(3);
    expect(logs.filter((l) => l.includes('gap in the order-book sequence'))).toHaveLength(1);
  });

  it('gives up the book of a market whose snapshot never comes, after a few rebuilds, and leaves the other books alone', async () => {
    server.withheld.add('M1');
    const { f } = make({ snapshotWaitMs: 80, maxSnapshotFailures: 2, resyncMinIntervalMs: 20 });
    f.setKey(signer());
    server.setBook('M2', [lv(4000, 100)], [lv(4600, 70)]);
    f.watch('M2', { book: true });
    await until(() => f.bookOf('M2')?.synced === true, 'M2');
    f.watch('M1', { book: true });
    await until(() => f.stats().unavailableBooks === 1, 'M1 to be given up', 5000);
    expect(f.bookOf('M1')).toMatchObject({ unavailable: true, synced: false, reliable: false });
    expect(f.stats().rebuilds).toBeLessThanOrEqual(2);
    await until(() => server.tickersOf('orderbook_delta').join() === 'M2', 'M1 to be taken off the subscription');
    await until(() => f.bookOf('M2')?.synced === true, 'M2 to be fine again');
    const rebuilds = f.stats().rebuilds;
    await sleep(500);
    expect(f.stats().rebuilds).toBe(rebuilds); // it stopped
    expect(f.bookOf('M2')).toMatchObject({ synced: true, reliable: true });
  });

  it('stops repeating a command that makes no progress (an ok that lists only the markets just added)', async () => {
    server.okListsOnlyAdded = true;
    const { f } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'M1');
    f.watch('M2', { book: false });
    await until(() => f.stats().rejectedMarkets > 0, 'the loop to be cut off', 4000);
    const adds = server.commands.filter((c) => c.action === 'add_markets').length;
    await sleep(400);
    expect(server.commands.filter((c) => c.action === 'add_markets').length).toBe(adds); // it stopped
    expect(adds).toBeLessThan(30);
  });

  it('keeps a working connection when the same key is given again, and reconnects for a different key', async () => {
    const { f } = make();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    f.setKey(signer()); // the key service sends the key again at every refresh
    f.setKey(signer());
    await sleep(150);
    expect(server.accepted).toBe(1);
    const other = generateKeyPairSync('ed25519');
    server.addKey('99999999-2222-3333-4444-555555555559', other.publicKey);
    f.setKey({ signer: loadSigner(other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: '99999999-2222-3333-4444-555555555559' });
    await until(() => server.accepted === 2, 'a connection for the new key');
  });
});
