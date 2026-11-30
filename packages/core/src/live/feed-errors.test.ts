import { describe, expect, it } from 'vitest';
import { bookWatched, lv, make, server, signer, sleep, until, useFeedServer } from './feed-test-support';

useFeedServer();

describe('book trust, error codes and callbacks that throw', () => {
  it('marks a book unreliable when it keeps disagreeing with the ticker, and trusts it again when they agree', async () => {
    const { f, bookChanges } = await bookWatched();
    // The book's best bid is 4200 and best ask 4500 (a YES-term book). A ticker that says otherwise, for long enough:
    server.pushTicker('M1', { bid: 4000, ask: 4600 });
    await sleep(40);
    expect(f.bookOf('M1')!.reliable).toBe(true); // not yet: the two channels are not in step to the millisecond
    await sleep(80);
    server.pushTicker('M1', { bid: 4000, ask: 4600 });
    await until(() => f.bookOf('M1')!.reliable === false, 'the book to be marked unreliable');
    expect(f.stats().disagreements).toBe(1);
    const before = bookChanges.length;
    server.pushTicker('M1', { bid: 4200, ask: 4500 }); // they agree again
    await until(() => f.bookOf('M1')!.reliable === true, 'the book to be trusted again');
    expect(bookChanges.length).toBeGreaterThan(before); // and the owner was told
  });

  it('does not mark a book unreliable for a short disagreement that clears', async () => {
    const { f } = await bookWatched();
    server.pushTicker('M1', { bid: 4000, ask: 4600 });
    await sleep(30);
    server.pushTicker('M1', { bid: 4200, ask: 4500 });
    await sleep(150);
    server.pushTicker('M1', { bid: 4200, ask: 4500 });
    await sleep(30);
    expect(f.bookOf('M1')!.reliable).toBe(true);
    expect(f.stats().disagreements).toBe(0);
  });

  it('does not compare a book that has an empty side, or a ticker that has not said', async () => {
    const { f } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4200, 50)], []); // no asks
    f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.synced === true, 'the snapshot');
    server.pushTicker('M1', { bid: 1000, ask: 2000 });
    server.pushTicker('M1', { last: 3000 }); // says nothing about bid and ask
    await sleep(200);
    server.pushTicker('M1', { last: 3000 });
    await sleep(50);
    expect(f.bookOf('M1')!.reliable).toBe(true);
  });

  it('counts a delta whose clock is not above the book\'s, without skipping it', async () => {
    const { f } = await bookWatched();
    server.pushDelta('M1', 'yes', 4300, 10, 1); // a clock below the snapshot's
    await until(() => f.bookOf('M1')?.bestBid?.price === 4300, 'the delta to be applied anyway');
    expect(f.stats().clockNotAbove).toBe(1);
  });

  it('does not take error 14 (our own missing market) for a refusal by Kalshi, and carries on', async () => {
    const { f } = make();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    server.failNextCommand(14);
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').join() === 'M1', 'the subscription after the error', 3000);
    expect(f.stats().rejectedMarkets).toBe(0);
    expect(f.stats().errors['14']).toBe(1);
  });

  it('survives a callback that throws in state changes, sessions and book changes', async () => {
    const { f } = make({
      onState: () => {
        throw new Error('bug in onState');
      },
      onSession: () => {
        throw new Error('bug in onSession');
      },
      onBook: () => {
        throw new Error('bug in onBook');
      },
    });
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    f.watch('M1', { book: true });
    await until(() => server.accepted === 1 && f.bookOf('M1')?.synced === true, 'a working feed', 4000);
    expect(f.stats().bad).toBeGreaterThan(0);
    expect(f.currentState).toBe('live');
  });

  it('keeps the count of distinct error codes small', async () => {
    const { f } = make();
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'subscribed');
    for (let code = 100; code < 160; code++) {
      server.failNextCommand(code);
      f.watch(`X${code}`, { book: false });
      await sleep(5);
    }
    await sleep(300);
    expect(Object.keys(f.stats().errors).length).toBeLessThanOrEqual(31);
  });
});

describe('subscribing to markets and recovering from refusals', () => {
  it('asks for the current ticker of a market when adding it to the subscription, and shows it at once', async () => {
    const got: { ticker: string; last: number | null }[] = [];
    const { f } = make({ onData: (m) => void (m.kind === 'ticker' && got.push({ ticker: m.ticker, last: m.last })) });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').join() === 'M1', 'M1');
    server.pushTicker('M2', { last: 4321, bid: 4300, ask: 4400 }); // a market the server has a ticker for already
    f.watch('M2', { book: false });
    await until(() => got.some((g) => g.ticker === 'M2' && g.last === 4321), 'the initial ticker of M2');
    const add = server.commands.find((c) => c.action === 'add_markets' && c.tickers?.includes('M2') && c.initialSnapshot !== undefined);
    expect(add?.initialSnapshot).toBe(true);
  });

  it('says a refused book is unavailable, also when the market is watched again later, instead of "resyncing" for ever', async () => {
    const { f } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.synced === true, 'M1');
    server.failNextCommand(26, 3); // too many markets on the subscription: the ticker, trade and order-book additions for M2 are all refused
    const release = f.watch('M2', { book: true });
    await until(() => f.bookOf('M2')?.unavailable === true, 'M2 to be refused');
    expect(f.bookOf('M2')).toMatchObject({ synced: false, reliable: false, unavailable: true });
    release();
    await until(() => f.bookOf('M2') === undefined, 'the book to be forgotten after the grace');
    f.watch('M2', { book: true }); // opened again in the same session
    expect(f.bookOf('M2')).toMatchObject({ unavailable: true }); // not "resyncing": it will not be subscribed
    expect(f.bookOf('M1')).toMatchObject({ synced: true, reliable: true });
  });

  it('recovers when Kalshi no longer knows the subscription (error 7): forgets it, subscribes again, and the books resync', async () => {
    const { f } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    server.setBook('M2', [lv(3000, 100)], [lv(3600, 70)]);
    f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.synced === true, 'M1');
    server.failNextCommand(7, 3); // the ticker, trade and order-book additions for M2 are all answered "unknown subscription ID"
    f.watch('M2', { book: true });
    await until(() => f.bookOf('M1')?.synced === true && f.bookOf('M2')?.synced === true && server.tickersOf('orderbook_delta').join() === 'M1,M2', 'both books after the new subscription', 5000);
    expect(f.stats().errors['7']).toBe(3);
    expect(f.currentState).toBe('live');
    expect(f.stats().commandTimeouts).toBe(0);
    // The new subscription must be known by its sid (Kalshi's reply to the repeated subscribe carries it), or the sequence of
    // its messages cannot be followed: a gap must still be noticed, and the subscribe must not be repeated.
    await sleep(150);
    expect(server.commands.filter((c) => c.cmd === 'subscribe' && c.channels?.includes('orderbook_delta')).length).toBe(2);
    server.skipSeq('orderbook_delta');
    server.pushDelta('M1', 'yes', 4300, 10);
    await until(() => f.stats().gaps === 1, 'the gap to be noticed on the new subscription');
  });

  it('has no command timeouts in a normal run with subscriptions changing', async () => {
    const { f } = make();
    f.setKey(signer());
    const rel = f.watch('M1', { book: true });
    f.watch('M2', { book: false });
    await until(() => server.tickersOf('ticker').length === 2, 'both');
    rel();
    await until(() => server.tickersOf('orderbook_delta').length === 0, 'the book subscription to go');
    expect(f.stats().commandTimeouts).toBe(0);
    expect(f.stats().bad).toBe(0);
  });
});

describe('stopping', () => {
  it('does not tell the owner that trades were missed when it is stopped (shutdown must not start a refresh)', async () => {
    const { f, missedCalls } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'subscribed');
    await sleep(100); // the cooldown that the connection itself started has passed
    const before = missedCalls();
    f.stop();
    await sleep(100);
    expect(missedCalls()).toBe(before);
  });
});

describe('the initial snapshot parameter and given-up books', () => {
  it('asks again without the initial snapshot when Kalshi does not accept that parameter, instead of refusing the markets', async () => {
    server.rejectInitialSnapshot = true; // every command that carries it gets error 11
    const { f, logs } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').join() === 'M1', 'M1 on the ticker channel after the fallback');
    f.watch('M2', { book: false }); // and a later addition goes out without the parameter from the start
    await until(() => server.tickersOf('ticker').join() === 'M1,M2', 'M2');
    expect(f.stats().rejectedMarkets).toBe(0);
    expect(f.stats().errors['11']).toBeGreaterThanOrEqual(1);
    const tickerCommands = server.commands.filter((c) => c.channels?.includes('ticker') || (c.action === 'add_markets' && c.tickers?.includes('M2') && c.initialSnapshot !== undefined));
    expect(tickerCommands.length).toBeGreaterThanOrEqual(1);
    expect(server.commands.some((c) => c.action === 'add_markets' && c.tickers?.includes('M2') && c.initialSnapshot === undefined)).toBe(true);
    expect(logs.some((l) => l.includes('initial ticker snapshot'))).toBe(true);
  });

  it('still refuses markets for a genuine error 11 (one that does not involve the initial snapshot)', async () => {
    const { f } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'M1');
    server.rejectInitialSnapshot = false;
    // Two refusals in a row: the first is taken as being about the parameter (asked again without it), the second is a refusal.
    server.failNextCommand(11, 6);
    f.watch('M2', { book: false });
    await until(() => f.stats().rejectedMarkets > 0, 'the refusal');
    // The first refusal was taken as being about the parameter: M2 was asked for again, without it, before being refused.
    const adds = server.commands.filter((c) => c.action === 'add_markets' && c.tickers?.includes('M2'));
    expect(adds.some((c) => c.initialSnapshot === true)).toBe(true);
    expect(adds.some((c) => c.initialSnapshot === undefined)).toBe(true);
  });

  it('works when the server ignores the initial snapshot: the market simply has no ticker until its next change', async () => {
    server.ignoreInitialTicker = true;
    const got: number[] = [];
    const { f } = make({ onData: (m) => void (m.kind === 'ticker' && got.push(m.last ?? -1)) });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'M1');
    server.pushTicker('M2', { last: 4321 });
    f.watch('M2', { book: false });
    await until(() => server.tickersOf('ticker').join() === 'M1,M2', 'M2');
    await sleep(100);
    expect(got).toEqual([]); // nothing came with the add
    server.pushTicker('M2', { last: 4400 });
    await until(() => got.includes(4400), 'the next change');
  });

  it('gives a book that was given up a fresh chance as soon as the session ends, not only when the next one opens', async () => {
    server.withheld.add('M1');
    const { f } = make({ snapshotWaitMs: 60, maxSnapshotFailures: 1, resyncMinIntervalMs: 20, backoffBaseMs: 600, backoffMaxMs: 600 });
    f.setKey(signer());
    f.watch('M1', { book: true });
    await until(() => f.bookOf('M1')?.unavailable === true, 'the book to be given up', 4000);
    server.disconnectAll();
    await until(() => f.currentState === 'reconnecting', 'the loss to be noticed');
    expect(f.bookOf('M1')).toMatchObject({ unavailable: false, synced: false }); // "resyncing" while it reconnects, not "unavailable"
  });

  it('does not refuse the markets of a delete that Kalshi answers with an error', async () => {
    const { f } = make({ graceMs: 40 });
    f.setKey(signer());
    f.watch('M1', { book: false });
    const release = f.watch('M2', { book: false });
    await until(() => server.tickersOf('ticker').join() === 'M1,M2', 'both');
    server.failNextCommand(11, 2); // the ticker and trade deletions of M2
    release();
    await until(() => (f.stats().errors['11'] ?? 0) >= 2, 'the refusals of the delete');
    expect(f.stats().rejectedMarkets).toBe(0);
  });
});
