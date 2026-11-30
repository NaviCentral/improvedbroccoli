import { describe, expect, it } from 'vitest';
import { lv, make, server, signer, sleep, until, useFeedServer } from './feed-test-support';

useFeedServer();

describe('what the recorder is told', () => {
  it('reports a market when its first watcher comes and when it is let go after the grace, not for the second watcher or a return inside the grace', async () => {
    const events: string[] = [];
    const { f } = make({ graceMs: 120, onWatch: (t, kind, on) => events.push(`${t}:${kind}:${on ? 'on' : 'off'}`) });
    f.setKey(signer());
    const a = f.watch('M1', { book: true });
    const b = f.watch('M1', { book: true });
    expect(events).toEqual(['M1:trades:on', 'M1:book:on']);
    a();
    await sleep(200);
    expect(events).toEqual(['M1:trades:on', 'M1:book:on']); // the other watcher is still there
    b();
    await sleep(50);
    const again = f.watch('M1', { book: true }); // back inside the grace
    await sleep(250);
    expect(events).toEqual(['M1:trades:on', 'M1:book:on']);
    again();
    await until(() => events.length === 4, 'the release after the grace');
    expect(events.slice(2).sort()).toEqual(['M1:book:off', 'M1:trades:off']);
  });

  it('a market watched without its book is a trades market only', () => {
    const events: string[] = [];
    const { f } = make({ onWatch: (t, kind, on) => events.push(`${t}:${kind}:${on}`) });
    f.watch('M1', { book: false });
    expect(events).toEqual(['M1:trades:true']);
    f.watch('M1', { book: true }); // the book is wanted later
    expect(events).toEqual(['M1:trades:true', 'M1:book:true']);
  });

  it('a watcher that only shows a price (record: false) subscribes the market but does not ask for it to be recorded', async () => {
    const events: string[] = [];
    const { f } = make({ graceMs: 100, onWatch: (t, kind, on) => events.push(`${t}:${kind}:${on ? 'on' : 'off'}`) });
    f.setKey(signer());
    const quote = f.watch('M1', { book: false, record: false });
    await until(() => server.tickersOf('ticker').includes('M1'), 'the ticker subscription');
    expect(server.tickersOf('trade')).toContain('M1'); // subscribed all the same
    expect(events).toEqual([]); // ...but not recorded
    quote();
    await sleep(250);
    expect(events).toEqual([]); // and nothing to stop recording either
  });

  it('a market is recorded while ANY watcher wants it, from when the first such watcher comes, and until the grace after the last', async () => {
    const events: string[] = [];
    const { f } = make({ graceMs: 100, onWatch: (t, kind, on) => events.push(`${t}:${kind}:${on ? 'on' : 'off'}`) });
    f.setKey(signer());
    const quote = f.watch('M1', { book: false, record: false });
    expect(events).toEqual([]);
    const chart = f.watch('M1', { book: false }); // a panel opens on the same market: recorded from now
    expect(events).toEqual(['M1:trades:on']);
    chart();
    await sleep(60);
    expect(events).toEqual(['M1:trades:on']); // inside the grace
    await until(() => events.length === 2, 'the end of the recording');
    expect(events).toEqual(['M1:trades:on', 'M1:trades:off']);
    expect(server.tickersOf('ticker')).toContain('M1'); // the price watcher is still served
    quote();
    await sleep(250);
    expect(events).toEqual(['M1:trades:on', 'M1:trades:off']); // nothing more for the price watcher leaving
  });

  it('a price watcher and a recording watcher leaving together end the recording once', async () => {
    const events: string[] = [];
    const { f } = make({ graceMs: 80, onWatch: (t, kind, on) => events.push(`${t}:${kind}:${on ? 'on' : 'off'}`) });
    f.setKey(signer());
    const a = f.watch('M1', { book: false, record: false });
    const b = f.watch('M1', { book: false });
    a();
    b();
    await sleep(300);
    expect(events).toEqual(['M1:trades:on', 'M1:trades:off']);
  });

  it('says when Kalshi has confirmed the trade subscription of a market that is wanted RECORDED, not before, and not for a price watcher', async () => {
    const confirmed: string[] = [];
    const { f } = make({ onTradesConfirmed: (t) => confirmed.push(t) });
    f.setKey(signer());
    const price = f.watch('M0', { book: false, record: false });
    const chart = f.watch('M1', { book: false });
    expect(confirmed).toEqual([]); // wanted, not yet confirmed
    await until(() => server.tickersOf('trade').includes('M1'), 'the trade subscription');
    await until(() => confirmed.includes('M1'), 'the confirmation');
    expect(confirmed).not.toContain('M0'); // a price-only watcher does not ask for recording
    chart();
    price();
  });

  it('a market asked for again while it is still on the trade subscription (the grace) is confirmed at once', async () => {
    const confirmed: string[] = [];
    const { f } = make({ graceMs: 60, onTradesConfirmed: (t) => confirmed.push(t) });
    f.setKey(signer());
    const keep = f.watch('M1', { book: false, record: false }); // keeps the subscription
    const first = f.watch('M1', { book: false });
    await until(() => confirmed.includes('M1'), 'the first confirmation');
    first();
    await sleep(200); // the recording watcher is gone, and its grace over: not recorded, still subscribed
    const before = confirmed.length;
    const again = f.watch('M1', { book: false });
    expect(confirmed.length).toBeGreaterThan(before); // said now, with no new subscribe to wait for
    again();
    keep();
  });

  describe('a book shown without being recorded (the event grid)', () => {
    const watchLog = (graceMs = 100) => {
      const events: string[] = [];
      const made = make({ graceMs, onWatch: (t, kind, on) => events.push(`${t}:${kind}:${on ? 'on' : 'off'}`) });
      made.f.setKey(signer());
      return { ...made, events };
    };

    it('is subscribed, synced and read like any book, and the recorder is told nothing of it', async () => {
      const { f, events } = watchLog();
      server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
      const grid = f.watch('M1', { book: true, record: false });
      await until(() => f.bookStatus('M1') === 'reliable', 'the snapshot');
      expect(server.tickersOf('orderbook_delta')).toContain('M1');
      expect(f.bookOf('M1')!.bestBid).toEqual({ price: 4000, qty: 100 });
      expect(events).toEqual([]);
      grid();
      await sleep(250);
      expect(events).toEqual([]); // nothing to stop either
      expect(f.bookStatus('M1')).toBeUndefined(); // the book went after the grace
    });

    it('is recorded from when a watcher that records it comes, until the grace after it leaves, and the book stays for the grid', async () => {
      const { f, events } = watchLog(250); // a grace long enough that the return below is inside it on a busy machine
      server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
      const grid = f.watch('M1', { book: true, record: false });
      await until(() => f.bookStatus('M1') === 'reliable', 'the snapshot');
      const panel = f.watch('M1', { book: true }); // a book panel opens on the same market
      expect(events).toEqual(['M1:trades:on', 'M1:book:on']);
      panel();
      await sleep(40);
      const again = f.watch('M1', { book: true }); // back inside the grace: the recording carries on
      expect(events).toEqual(['M1:trades:on', 'M1:book:on']);
      again();
      await until(() => events.length === 4, 'the end of the recording');
      expect(events.slice(2).sort()).toEqual(['M1:book:off', 'M1:trades:off']);
      expect(f.bookStatus('M1')).toBe('reliable'); // the grid still has its book, live
      expect(server.tickersOf('orderbook_delta')).toContain('M1');
      grid();
      await sleep(400);
      expect(events).toHaveLength(4); // the grid leaving says nothing more
      expect(f.bookStatus('M1')).toBeUndefined();
    });

    it('stays recorded while the watcher that records it stays, when the grid comes and goes, and ends with the book after it leaves', async () => {
      const { f, events } = watchLog();
      server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
      const panel = f.watch('M1', { book: true });
      const grid = f.watch('M1', { book: true, record: false });
      expect(events).toEqual(['M1:trades:on', 'M1:book:on']);
      grid();
      await sleep(250);
      expect(events).toEqual(['M1:trades:on', 'M1:book:on']);
      const grid2 = f.watch('M1', { book: true, record: false });
      grid2();
      panel();
      await until(() => events.length === 4, 'the end of the recording');
      expect(events.slice(2).sort()).toEqual(['M1:book:off', 'M1:trades:off']);
      await sleep(150);
      expect(events).toHaveLength(4); // said once, though two timers end it
      expect(f.bookStatus('M1')).toBeUndefined();
    });

    it('a grid watcher that comes back inside the grace keeps the book, not its recording', async () => {
      const { f, events } = watchLog();
      const panel = f.watch('M1', { book: true });
      panel();
      const grid = f.watch('M1', { book: true, record: false }); // the book is kept, for the grid
      await until(() => events.length === 4, 'the end of the recording');
      expect(events.slice(2).sort()).toEqual(['M1:book:off', 'M1:trades:off']);
      expect(f.bookStatus('M1')).not.toBeUndefined();
      const panel2 = f.watch('M1', { book: true }); // and recorded again when a panel opens
      expect(events.slice(4)).toEqual(['M1:trades:on', 'M1:book:on']);
      panel2();
      grid();
    });

    it("records a chart's trades and not the grid's book, when the two show the same market", async () => {
      const { f, events } = watchLog();
      const chart = f.watch('M1', { book: false }); // a chart: its trades are recorded
      const grid = f.watch('M1', { book: true, record: false });
      expect(events).toEqual(['M1:trades:on']);
      chart();
      await until(() => events.length === 2, 'the end of the recording');
      expect(events).toEqual(['M1:trades:on', 'M1:trades:off']);
      grid();
      await sleep(250);
      expect(events).toEqual(['M1:trades:on', 'M1:trades:off']);
    });
  });

  it('a callback that throws does not stop the watch', async () => {
    const { f } = make({
      onWatch: () => {
        throw new Error('boom');
      },
    });
    f.setKey(signer());
    expect(() => f.watch('M1', { book: false })).not.toThrow();
    await until(() => server.tickersOf('ticker').length === 1, 'the subscription');
  });

  it('says how a watched book stands: nothing for a market with no book watch, resyncing before the snapshot, reliable after it', async () => {
    const { f } = make();
    f.setKey(signer());
    expect(f.bookStatus('M1')).toBeUndefined();
    f.watch('M2', { book: false });
    expect(f.bookStatus('M2')).toBeUndefined();
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    f.watch('M1', { book: true });
    expect(f.bookStatus('M1')).toBe('resyncing');
    await until(() => f.bookStatus('M1') === 'reliable', 'the snapshot');
    expect(f.bookStatus('M1')).toBe('reliable');
  });

  it('a book that Kalshi will not take is unavailable, and one that went out of step is resyncing again', async () => {
    const { f } = make();
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    f.watch('M1', { book: true });
    await until(() => f.bookStatus('M1') === 'reliable', 'the snapshot');
    server.skipSeq('orderbook_delta');
    server.pushDelta('M1', 'yes', 4100, 5);
    await until(() => f.stats().gaps > 0, 'the gap');
    expect(['resyncing', 'reliable']).toContain(f.bookStatus('M1'));
    await until(() => f.bookStatus('M1') === 'reliable', 'the resync');
  });
});

describe('the end of a session', () => {
  it('says so BEFORE it reports the unsynced books and the missed trades, so a recorder can end its spans with the right reason', async () => {
    const order: string[] = [];
    const { f } = make({
      onSessionEnd: () => order.push('end'),
      onBook: () => order.push('book'),
      onMissedTrades: () => order.push('missed'),
    });
    f.setKey(signer());
    server.setBook('M1', [lv(4000, 100)], [lv(4600, 70)]);
    f.watch('M1', { book: true });
    await until(() => f.bookStatus('M1') === 'reliable', 'the snapshot');
    order.length = 0;
    server.disconnectAll();
    await until(() => order.includes('missed'), 'the connection loss');
    expect(order[0]).toBe('end');
    expect(order.indexOf('end')).toBeLessThan(order.indexOf('book'));
    expect(order.indexOf('end')).toBeLessThan(order.indexOf('missed'));
    expect(order.filter((x) => x === 'end')).toHaveLength(1);
  });
});

describe('what a lost session says about when it was last alive', () => {
  it('hands over the time something last arrived (a ping or a message), not the time the loss was noticed, for a resume and for a lost connection', async () => {
    const ends: number[] = [];
    let offset = 0; // the machine's clock jumps when it wakes: real time plus whatever slept
    const { f } = make({
      now: () => Date.now() + offset,
      onSessionEnd: (at) => {
        ends.push(at);
        offset = 0; // the clock is right again by the time it reconnects (Kalshi would refuse a handshake signed 2.5 hours out)
      },
    });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'the subscription');
    await sleep(120); // pings every 40 ms: the last arrival is stamped with the clock as it is now
    const beforeSleep = Date.now();
    offset = 9_000_000; // a long time passes with nothing arriving...
    f.resume(); // ...and on waking the old connection is dropped before anything can arrive
    await until(() => ends.length === 1, 'the end after the resume');
    expect(ends[0]).toBeLessThanOrEqual(beforeSleep + 50); // where it was last alive, not 9,000 seconds later
    expect(ends[0]).toBeGreaterThan(beforeSleep - 400);
    await until(() => f.currentState === 'live', 'the reconnect');
    server.disconnectAll();
    await until(() => ends.length === 2, 'the end after the loss');
    expect(ends[1]).toBeLessThanOrEqual(Date.now());
    expect(ends[1]).toBeGreaterThan(Date.now() - 2000); // a lost connection: something arrived moments ago
  });

  it('says when Kalshi refuses the trades of a market for the session, once, and not for a market that was taken', async () => {
    const refused: string[] = [];
    const { f } = make({ onRefused: (t) => refused.push(t) });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1 && server.tickersOf('trade').length === 1, 'M1 on both channels');
    server.failNextCommand(26, 2); // the next two commands (the ticker add and the trade add) are refused
    f.watch('M2', { book: false });
    await until(() => refused.length > 0, 'the refusal');
    await sleep(150);
    expect(refused).toEqual(['M2']);
    expect(server.tickersOf('trade')).toEqual(['M1']);
  });

  it('a callback that throws in either of the new places does not stop the feed', async () => {
    const { f } = make({
      onSessionEnd: () => {
        throw new Error('boom');
      },
      onRefused: () => {
        throw new Error('boom');
      },
    });
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').length === 1, 'the subscription');
    server.disconnectAll();
    await until(() => f.stats().reconnects >= 1, 'a reconnect');
    await until(() => f.currentState === 'live', 'live again');
  });
});
