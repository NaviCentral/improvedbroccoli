import type { Bar, FeedState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { NOW, OPEN, harness, lifecycle, ticker, trade, type Live, useFakeClock } from './hub-test-support';

const NONE = { open: null, high: null, low: null, close: null };

useFakeClock();

describe('pushing', () => {
  it('sends everything known at once when a subscription is made, then only what changed, at most every 250 ms', async () => {
    const { hub, pushes, subscribe } = harness();
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ type: 'live', id: 1, ticker: 'M1', quote: { last: null }, marketStatus: null, bar: null });
    expect('book' in pushes[0]!).toBe(false); // no book asked for
    hub.onData(ticker());
    hub.onData(ticker({ last: 4600 })); // a burst: one push, the latest
    hub.onData(ticker({ last: 4700 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(pushes).toHaveLength(1); // not yet
    await vi.advanceTimersByTimeAsync(150);
    expect(pushes).toHaveLength(2);
    expect(pushes[1]).toEqual({ type: 'live', id: 1, ticker: 'M1', quote: { last: 4700, yesBid: 4400, yesAsk: 4600, volume: 1000, openInterest: 500, ts: 1 } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(pushes).toHaveLength(2); // nothing changed: nothing sent
  });

  it('keeps the last known value of a quote field the next ticker message leaves out', async () => {
    const { hub, pushes, subscribe } = harness();
    subscribe();
    hub.onData(ticker());
    hub.onData(ticker({ last: null, yesBid: 4450, yesAsk: null, volume: null, openInterest: null, ts: null }));
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.quote).toEqual({ last: 4500, yesBid: 4450, yesAsk: 4600, volume: 1000, openInterest: 500, ts: 1 });
  });

  it('pushes each subscription its own market, and the book only to those that asked', async () => {
    const { hub, pushes, subscribe, setBook } = harness();
    setBook({ bids: [{ price: 4400, qty: 100 }], asks: [{ price: 4600, qty: 50 }], bestBid: { price: 4400, qty: 100 }, bestAsk: { price: 4600, qty: 50 }, synced: true, reliable: true, unavailable: false });
    subscribe(1, { ticker: 'M1', book: true });
    subscribe(2, { ticker: 'M2', book: false });
    await vi.advanceTimersByTimeAsync(250);
    pushes.length = 0;
    hub.onData(ticker({ ticker: 'M2', last: 3000 }));
    hub.onBook('M2'); // M2's book is not wanted by anyone: no book push
    hub.onBook('M1');
    await vi.advanceTimersByTimeAsync(250);
    const byId = Object.fromEntries(pushes.map((p) => [p.id, p]));
    expect(byId[2]).toMatchObject({ ticker: 'M2', quote: { last: 3000 } });
    expect(byId[2]!.book).toBeUndefined();
    expect(byId[1]).toEqual({ type: 'live', id: 1, ticker: 'M1', book: { bids: [{ price: 4400, qty: 100 }], asks: [{ price: 4600, qty: 50 }], synced: true, reliable: true, unavailable: false } });
  });

  it('pushes a book as null while there is none, and carries the sync state of a book that is behind', async () => {
    const { hub, pushes, subscribe, setBook } = harness();
    subscribe(1, { book: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes[0]!.book).toBeNull();
    setBook({ bids: [], asks: [], bestBid: null, bestAsk: null, synced: false, reliable: false, unavailable: false });
    hub.onBook('M1');
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.book).toMatchObject({ synced: false, reliable: false });
  });

  it('turns lifecycle events into the status words the page knows, and keeps the result', async () => {
    const { hub, pushes, subscribe } = harness();
    subscribe();
    const life = lifecycle;
    const status = async () => {
      await vi.advanceTimersByTimeAsync(250);
      return pushes.at(-1)!.marketStatus;
    };
    hub.onData(life('deactivated', { isDeactivated: true }));
    expect(await status()).toEqual({ status: 'inactive', result: null });
    hub.onData(life('activated', { isDeactivated: false }));
    expect(await status()).toEqual({ status: 'active', result: null });
    hub.onData(life('determined', { result: 'yes' }));
    expect(await status()).toEqual({ status: 'determined', result: 'yes' });
    hub.onData(life('settled'));
    expect(await status()).toEqual({ status: 'finalized', result: 'yes' });
    const before = pushes.length;
    hub.onData(life('price_level_structure_updated', { priceLevelStructure: 'linear_cent' })); // nothing for the page
    await vi.advanceTimersByTimeAsync(500);
    expect(pushes).toHaveLength(before);
  });

  it('stops pushing, and watching, when a subscription ends, and stops its timer when the last has gone', async () => {
    const { pushes, watched, subscribe, hub } = harness();
    const stop1 = subscribe(1);
    const stop2 = subscribe(2, { ticker: 'M2' });
    expect(watched.map((w) => w.ticker)).toEqual(['M1', 'M2']);
    stop1();
    expect(watched[0]!.released).toBe(true);
    pushes.length = 0;
    hub.onData(ticker());
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.filter((p) => p.id === 1)).toEqual([]);
    stop2();
    await vi.advanceTimersByTimeAsync(30_000); // the quote and status are kept for the feed's grace, then dropped
    expect(vi.getTimerCount()).toBe(0); // the push timer, the refresh timers and the grace timers are gone
    stop1(); // a second call does nothing
  });

  it('is told the state of the feed now and at every change', () => {
    const { hub } = harness();
    const seen: [FeedState, string][] = [];
    const off = hub.onFeedState((s, d) => seen.push([s, d]));
    hub.onFeed('live', 'connected');
    hub.onFeed('reconnecting', 'connection lost');
    off();
    hub.onFeed('live', 'connected');
    expect(seen).toEqual([['no-key', 'no read key'], ['live', 'connected'], ['reconnecting', 'connection lost']]);
  });

  it('tells the next feed-state listener when one throws, at once and at a change, and counts the failures', () => {
    const { hub } = harness();
    const bad = vi.fn(() => {
      throw new Error('listener bug');
    });
    const seen: FeedState[] = [];
    hub.onFeedState(bad); // throws on the immediate call
    expect(hub.pushFailures).toBe(1);
    hub.onFeedState((s) => seen.push(s));
    expect(() => hub.onFeed('live', 'connected')).not.toThrow();
    expect(seen).toEqual(['no-key', 'live']);
    expect(bad).toHaveBeenCalledTimes(2);
    expect(hub.pushFailures).toBe(2);
  });
});

describe('the forming bar', () => {
  const restBar = (over: Partial<Bar> = {}): Bar => ({ time: OPEN, open: 4400, high: 4800, low: 4300, close: 4700, previous: 4350, volume: 1000, bid: { ...NONE }, ask: { ...NONE }, openInterest: null, ...over });

  it("starts from Kalshi's own bar, and counts trades on top of it", async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => restBar() });
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toEqual(restBar());
    hub.onData(trade({ yesPrice: 4900, count: 50 }));
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toEqual(restBar({ high: 4900, close: 4900, volume: 1050 }));
  });

  it("resets from Kalshi's bar every 60 seconds, and again after a reconnect or missed trades", async () => {
    let calls = 0;
    const { hub, subscribe } = harness({ forming: async () => (calls++, restBar()) });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);
    hub.refreshAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);
  });

  it("builds the bar from trades alone when REST cannot say (undefined), and keeps it through the next refresh", async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe();
    hub.onData(trade({ yesPrice: 4500, count: 100 }));
    hub.onData(trade({ yesPrice: 4600, count: 20 }));
    await vi.advanceTimersByTimeAsync(60_000); // a refresh that says nothing
    expect(pushes.at(-1)!.bar).toMatchObject({ time: OPEN, open: 4500, high: 4600, close: 4600, volume: 120 });
  });

  it("clears the bar when Kalshi says there is none (null: nothing has traded this period)", async () => {
    const { pushes, subscribe } = harness({ forming: async () => null });
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toBeNull();
  });

  it('keeps what it has when the REST request fails, and counts the failure', async () => {
    let fail = false;
    const { hub, pushes, subscribe } = harness({ forming: async () => (fail ? Promise.reject(new Error('down')) : restBar()) });
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    fail = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hub.refreshFailures).toBe(1);
    expect(pushes.at(-1)!.bar).toEqual(restBar());
  });

  it('keeps one bar per market and period, shared by the subscriptions that want it, and drops it with the last', async () => {
    let calls = 0;
    const { hub, pushes, subscribe } = harness({ forming: async () => (calls++, restBar()) });
    const a = subscribe(1);
    const b = subscribe(2); // the same market and period: no second REST request
    subscribe(3, { periodMinutes: 60 }); // another period: its own bar
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    hub.onData(trade({ yesPrice: 4950, count: 10 }));
    await vi.advanceTimersByTimeAsync(250);
    const minute = pushes.filter((p) => p.bar && p.bar.time === OPEN && p.bar.high === 4950);
    expect(minute.map((p) => p.id).sort()).toEqual([1, 2]);
    a();
    b();
  });

  it('takes a trade time far from now (ahead, 1970, not whole) as now, so a wild time does not open a far bar and make later trades late', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => restBar() });
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    hub.onData(trade({ ts: OPEN + 3600, yesPrice: 4900, count: 10 })); // an hour ahead
    hub.onData(trade({ ts: 0, yesPrice: 4950, count: 10 }));
    hub.onData(trade({ ts: OPEN + 0.5, yesPrice: 4960, count: 10 }));
    hub.onData(trade({ ts: OPEN + 5, yesPrice: 4000, count: 10 })); // a real one after them
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toEqual(restBar({ high: 4960, low: 4000, close: 4000, volume: 1040 })); // all in the bar that is forming
  });

  it('ignores a trade for a bar that has already moved on', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => restBar() });
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    pushes.length = 0;
    hub.onData(trade({ ts: OPEN - 120, yesPrice: 1000, count: 10 })); // two minutes ago
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes).toEqual([]);
  });
});

describe('stopping', () => {
  it('releases every watch and ends all timers', async () => {
    const { hub, watched, subscribe } = harness({ forming: async () => undefined });
    subscribe(1);
    subscribe(2, { ticker: 'M2' });
    hub.stop();
    expect(watched.every((w) => w.released)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(hub.subscribe(3, { ticker: 'M3', periodMinutes: 1, book: false }, () => undefined)).toBeTypeOf('function'); // a late call is harmless
    expect(watched).toHaveLength(2);
  });
});

describe('stale state, finished bars and late answers', () => {
  const restBar = (over: Partial<Bar> = {}): Bar => ({ time: OPEN, open: 4400, high: 4800, low: 4300, close: 4700, previous: 4350, volume: 1000, bid: { ...NONE }, ask: { ...NONE }, openInterest: null, ...over });

  const life = (event: string, result: string | null = null) => lifecycle(event, { result });

  it('keeps a market\'s quote and status for the feed\'s grace, so a page that comes back (a timeframe switch) is not shown old REST values', async () => {
    const { hub, pushes, subscribe } = harness();
    const stop = subscribe(1);
    hub.onData(ticker({ last: 4500 }));
    hub.onData(life('deactivated'));
    await vi.advanceTimersByTimeAsync(250);
    stop(); // the live effect ends and starts again at a timeframe switch
    hub.onData(ticker({ last: 4700 })); // the feed still delivers during its grace: kept
    pushes.length = 0;
    subscribe(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes[0]).toMatchObject({ id: 2, quote: { last: 4700 }, marketStatus: { status: 'inactive' } });
  });

  it('drops them when the grace ends, and ignores a message that arrives after it, so an old value never greets a market opened later', async () => {
    const { hub, pushes, subscribe } = harness();
    const stop = subscribe(1);
    hub.onData(ticker({ last: 4500 }));
    hub.onData(life('settled', 'yes'));
    await vi.advanceTimersByTimeAsync(250);
    stop();
    await vi.advanceTimersByTimeAsync(31_000);
    hub.onData(ticker({ last: 9999 })); // after the grace: nothing is kept for a market nobody shows
    hub.onData(life('determined', 'no'));
    pushes.length = 0;
    subscribe(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes[0]).toMatchObject({ id: 2, quote: { last: null }, marketStatus: null });
  });

  it('pushes a bar that has just finished at once, with the new one, so the last trades of a bar are not lost to the coalescing', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => restBar() });
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    pushes.length = 0;
    hub.onData(trade({ ts: OPEN + 50, yesPrice: 4900, count: 20 })); // the last trade of this minute
    hub.onData(trade({ ts: OPEN + 61, yesPrice: 5000, count: 5 })); // the first of the next, inside the same push interval
    expect(pushes).toHaveLength(1); // no waiting for the next tick
    expect(pushes[0]!.finished).toEqual([restBar({ high: 4900, close: 4900, volume: 1020 })]);
    expect(pushes[0]!.bar).toMatchObject({ time: OPEN + 60, open: 5000, volume: 5 });
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.filter((p) => p.finished)).toHaveLength(1); // not sent twice
  });

  it("asks Kalshi for the bar of the time the request is MADE, and pushes its answer as the finished bar when it arrives after the boundary", async () => {
    let release!: (b: Bar) => void;
    const asked: number[] = [];
    const { hub, pushes, subscribe } = harness({
      forming: (_t, _p, at) => {
        asked.push(at);
        return new Promise<Bar>((resolve) => (release = resolve));
      },
    });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual([Math.floor(NOW / 1000)]);
    // The request is out; the minute turns and a trade opens the next bar.
    vi.setSystemTime(NOW + 40_000);
    hub.onData(trade({ ts: OPEN + 65, yesPrice: 5000, count: 5 }));
    pushes.length = 0;
    release(restBar({ volume: 1234 })); // the answer, for the bar that was forming when it was asked
    await vi.advanceTimersByTimeAsync(0);
    expect(pushes.find((p) => p.finished)!.finished).toEqual([restBar({ volume: 1234 })]);
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar ?? pushes.find((p) => p.bar)!.bar).toMatchObject({ time: OPEN + 60, open: 5000, volume: 5 }); // the new bar was not wiped
  });

  it('replaces a subscription that repeats an id, and does not leak the old one\'s watch', () => {
    const { watched, subscribe } = harness();
    subscribe(1, { ticker: 'M1' });
    subscribe(1, { ticker: 'M2' });
    expect(watched.map((w) => [w.ticker, w.released])).toEqual([['M1', true], ['M2', false]]);
  });

  it('does not take an event that merely carries is_deactivated:false for a change of status', async () => {
    const { hub, pushes, subscribe } = harness();
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    pushes.length = 0;
    hub.onData(lifecycle('created', { isDeactivated: false }));
    hub.onData(lifecycle('close_date_updated', { isDeactivated: false, closeTs: 5 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(pushes).toEqual([]);
  });

  it('keeps pushing to the others when one push fails (a closed port), and counts it', async () => {
    const { hub } = harness();
    const got: number[] = [];
    hub.subscribe(1, { ticker: 'M1', periodMinutes: 1, book: false }, () => {
      throw new Error('port closed');
    });
    hub.subscribe(2, { ticker: 'M1', periodMinutes: 1, book: false }, (m) => got.push((m as Live).id));
    await vi.advanceTimersByTimeAsync(250);
    expect(got).toEqual([2]);
    expect(hub.pushFailures).toBe(1);
  });
});

describe('a refresh asked for while one is in flight', () => {
  it('is not lost: another follows when the first lands', async () => {
    const releases: (() => void)[] = [];
    let calls = 0;
    const { hub, subscribe } = harness({
      forming: () =>
        new Promise((resolve) => {
          calls += 1;
          releases.push(() => resolve(null));
        }),
    });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    hub.refreshAll(); // a reconnect: the answer in flight was asked for before the trades that were missed
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1); // not asked twice at once
    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2); // asked again once the first landed
    releases[1]!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2); // and not again
  });
});

describe('keeping a market\'s state for a page that comes back', () => {
  it('cancels the drop when the page comes back inside the grace, so the original deadline does not wipe a market that is on show', async () => {
    const { hub, pushes, subscribe } = harness();
    const stop = subscribe(1);
    hub.onData(ticker({ last: 4500, yesBid: 4400, yesAsk: 4600 }));
    await vi.advanceTimersByTimeAsync(250);
    stop(); // t0
    await vi.advanceTimersByTimeAsync(10_000);
    subscribe(2); // back after 10 s, inside the grace
    await vi.advanceTimersByTimeAsync(25_000); // past t0 + 30 s: the original timer would have fired by now
    hub.onData(ticker({ last: null, yesBid: 4450, yesAsk: null, volume: null, openInterest: null, ts: null })); // a partial ticker
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.quote).toMatchObject({ last: 4500, yesBid: 4450, yesAsk: 4600 }); // the fields it left out are still there
    pushes.length = 0;
    subscribe(3); // a second panel opening the same market
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.find((p) => p.id === 3)!.quote).toMatchObject({ last: 4500 });
  });

  it('clears the pending drop when it is stopped', async () => {
    const { hub, subscribe } = harness({ forming: async () => undefined });
    const stop = subscribe(1);
    hub.onData(ticker());
    stop(); // a grace timer is pending now
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    hub.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('what is recorded and what is stored', () => {
  it('says whether the market is being recorded: with the first push, and again when that changes, only to the pages that show the market', async () => {
    let on = false;
    const { hub, pushes, subscribe } = harness({ isRecording: (t) => t === 'M1' && on });
    subscribe(1, { ticker: 'M1' });
    subscribe(2, { ticker: 'M2' });
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.find((p) => p.id === 1)!.recording).toBe(false);
    expect(pushes.find((p) => p.id === 2)!.recording).toBe(false);
    pushes.length = 0;
    on = true;
    hub.onRecording('M1');
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes).toEqual([{ type: 'live', id: 1, ticker: 'M1', recording: true }]);
    on = false;
    hub.onRecording('M1');
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)).toEqual({ type: 'live', id: 1, ticker: 'M1', recording: false });
  });

  it('with nothing to ask, a market is not recording', async () => {
    const { pushes, subscribe } = harness();
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes[0]!.recording).toBe(false);
  });

  it('offers a finished bar once, with its market and timeframe, however many pages show it', async () => {
    const finished: [string, number, number][] = [];
    const { hub, subscribe } = harness({ onFinished: (t, p, bar) => finished.push([t, p, bar.time]) });
    subscribe(1);
    subscribe(2);
    hub.onData(trade({ ts: OPEN + 5 }));
    hub.onData(trade({ ts: OPEN + 65 })); // closes the bar that opened at OPEN
    expect(finished).toEqual([['M1', 1, OPEN]]);
  });

  it('a derived timeframe offers its finished bars too (the core decides what to store)', async () => {
    const finished: [number, number][] = [];
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock, onFinished: (_t, p, bar) => finished.push([p, bar.time]) });
    subscribe(1, { periodMinutes: 15 });
    const bucket = Math.floor(OPEN / 900) * 900;
    hub.onData(trade({ ts: bucket + 5 }));
    clock = (bucket + 905) * 1000; // the next bucket's trade comes in real time (a time far ahead of now is not used)
    hub.onData(trade({ ts: bucket + 905 }));
    expect(finished).toEqual([[15, bucket]]);
  });

  it('a failing store of the finished bar does not stop the push of it', async () => {
    const { hub, pushes, subscribe } = harness({
      onFinished: () => {
        throw new Error('boom');
      },
    });
    subscribe(1);
    hub.onData(trade({ ts: OPEN + 5 }));
    hub.onData(trade({ ts: OPEN + 65 }));
    expect(pushes.some((p) => (p.finished?.length ?? 0) === 1)).toBe(true);
    expect(hub.pushFailures).toBe(1);
  });

  it('builds the bar of a derived timeframe from trades in the same buckets as the stored bars', async () => {
    const { hub, pushes, subscribe } = harness();
    subscribe(1, { periodMinutes: 5 });
    const bucket = Math.floor(OPEN / 300) * 300;
    hub.onData(trade({ ts: bucket + 10, yesPrice: 4000, count: 100 }));
    hub.onData(trade({ ts: bucket + 250, yesPrice: 4200, count: 50 }));
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toMatchObject({ time: bucket, open: 4000, high: 4200, close: 4200, volume: 150 });
  });
});

describe('a subscription without bars, or with more book levels', () => {
  const book = (n: number) => {
    const bids = Array.from({ length: n }, (_, i) => ({ price: 4000 - i * 10, qty: 100 }));
    return { bids, asks: [], bestBid: bids[0] ?? null, bestAsk: null, synced: true, reliable: true, unavailable: false };
  };

  it('costs no candle requests, makes no forming bar and pushes none, whatever the market does', async () => {
    const forming = vi.fn(async () => undefined);
    const { hub, pushes, subscribe } = harness({ forming });
    subscribe(1, { bars: false });
    await vi.advanceTimersByTimeAsync(250);
    expect(forming).not.toHaveBeenCalled();
    expect('bar' in pushes[0]!).toBe(false);
    hub.onData(trade());
    hub.onData(ticker());
    await vi.advanceTimersByTimeAsync(70_000); // a minute passes: no refresh either
    expect(forming).not.toHaveBeenCalled();
    expect(pushes.every((p) => !('bar' in p))).toBe(true);
    expect(pushes.at(-1)).toMatchObject({ quote: { last: 4500 } }); // the quote still comes
  });

  it('leaves no timer behind when it ends (the push timer goes with the last subscription)', async () => {
    const { hub, subscribe } = harness();
    const stop = subscribe(1, { bars: false });
    stop();
    expect(vi.getTimerCount()).toBe(1); // only the timer that drops the market's held state after its grace: no refresh interval, no push timer
    await vi.advanceTimersByTimeAsync(70_000);
    hub.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not take a share of the forming bar that another subscription uses: ending it leaves that bar refreshing', async () => {
    const forming = vi.fn(async () => undefined);
    const { hub, pushes, subscribe } = harness({ forming });
    subscribe(1, { bars: true });
    const stopNoBars = subscribe(2, { bars: false });
    await vi.advanceTimersByTimeAsync(250);
    hub.onData(trade()); // a trade moves the forming bar of subscription 1; subscription 2 must not be sent it
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.filter((p) => p.id === 1).every((p) => 'bar' in p)).toBe(true);
    expect(pushes.filter((p) => p.id === 2).every((p) => !('bar' in p))).toBe(true);
    stopNoBars();
    forming.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forming).toHaveBeenCalledTimes(1); // the forming bar of subscription 1 is still refreshed
  });

  it('asks the feed for as many book levels as the subscription wants, and the hub default for the rest', async () => {
    const { pushes, bookMaxes, setBook, subscribe } = harness();
    setBook(book(150));
    subscribe(1, { book: true, bookLevels: 120 });
    subscribe(2, { book: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.map((p) => p.id).sort()).toEqual([1, 2]);
    expect(bookMaxes.sort((a, b) => a - b)).toEqual([20, 120]);
  });

  it('is not pushed a bar that has just finished, even for the period of a bar another subscription wants (a rollover)', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe(1, { bars: true, periodMinutes: 1 });
    subscribe(2, { bars: false, periodMinutes: 1 });
    hub.onData(trade({ ts: OPEN + 5 }));
    await vi.advanceTimersByTimeAsync(250);
    pushes.length = 0;
    // the minute ends and a trade of the next minute arrives: the finished bar is pushed at once to those that show bars
    vi.setSystemTime(NOW + 60_000);
    hub.onData(trade({ tradeId: 't2', ts: OPEN + 65 }));
    await vi.advanceTimersByTimeAsync(300);
    expect(pushes.some((p) => p.id === 1 && p.finished !== undefined)).toBe(true); // the subscription that wants bars gets it
    expect(pushes.filter((p) => p.id === 2).every((p) => !('bar' in p) && !('finished' in p))).toBe(true);
  });

  it('asks for a market to be recorded unless the subscription only shows a quote (no bar and no book)', () => {
    const { watched, subscribe } = harness();
    subscribe(1, { ticker: 'M1' }); // a chart: bars by default
    subscribe(2, { ticker: 'M2', bars: false, book: true }); // the order book or depth panel
    subscribe(3, { ticker: 'M3', bars: false, book: false }); // a watchlist row
    subscribe(4, { ticker: 'M4', bars: true, book: false });
    expect(watched.map((w) => [w.ticker, w.record])).toEqual([['M1', true], ['M2', true], ['M3', false], ['M4', true]]);
  });

  it('lets a subscription say whether its market is recorded, whatever it shows', () => {
    const { watched, subscribe } = harness();
    subscribe(1, { ticker: 'M1', bars: false, book: true, record: false }); // the event grid: a book, not recorded
    subscribe(2, { ticker: 'M2', record: false }); // bars, not recorded
    subscribe(3, { ticker: 'M3', bars: false, book: false, record: true }); // a quote only, recorded all the same
    subscribe(4, { ticker: 'M4', bars: false, book: true, record: true });
    expect(watched.map((w) => [w.ticker, w.book, w.record])).toEqual([['M1', true, false], ['M2', false, false], ['M3', false, true], ['M4', true, true]]);
  });
});

describe('the forming bar: quotes', () => {
  it("pushes the forming bar's new bid, ask and open interest after a ticker message", async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe();
    hub.onData(trade({ yesPrice: 4500, count: 100 })); // the bar opens on a trade
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toMatchObject({ bid: NONE, ask: NONE, openInterest: null });
    hub.onData(ticker({ yesBid: 4400, yesAsk: 4600, openInterest: 500 }));
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toMatchObject({ bid: { open: 4400, high: 4400, low: 4400, close: 4400 }, ask: { open: 4600, close: 4600 }, openInterest: 500 });
    hub.onData(ticker({ yesBid: 4350, yesAsk: null, openInterest: null }));
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toMatchObject({ bid: { open: 4400, high: 4400, low: 4350, close: 4350 }, ask: { open: 4600, close: 4600 }, openInterest: 500 });
  });

  it('pushes no bar when a quote changes nothing in it, and opens none from a quote', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe();
    hub.onData(ticker());
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar ?? null).toBeNull(); // nothing is forming: a quote opens no bar
    hub.onData(trade({ yesPrice: 4500, count: 100 })); // opens from the latest quote
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.at(-1)!.bar).toMatchObject({ bid: { open: 4400, close: 4400 }, ask: { open: 4600, close: 4600 }, openInterest: 500 });
    const count = pushes.length;
    hub.onData(ticker({ last: 4510 })); // the same bid and ask again
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.length).toBeGreaterThan(count);
    expect('bar' in pushes.at(-1)!).toBe(false); // the quote goes again; the bar is not pushed anew
  });
});

describe('the forming bar: which quote reaches which bar', () => {
  const last = (pushes: Live[], id: number) => pushes.filter((p) => p.id === id && p.bar).at(-1)?.bar;

  it("applies a ticker message's time when it is inside the window (to that time's bar), and takes one far outside as now", async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe();
    hub.onData(trade({ yesPrice: 4500, count: 100 })); // the bar of OPEN
    hub.onData(ticker({ yesBid: 4300, yesAsk: 4700, openInterest: 500, ts: OPEN - 30 })); // the minute before: inside the window, not this bar's
    await vi.advanceTimersByTimeAsync(250);
    expect(last(pushes, 1)).toMatchObject({ time: OPEN, bid: NONE, ask: NONE, openInterest: null });
    hub.onData(ticker({ yesBid: 4400, yesAsk: 4600, openInterest: 510, ts: OPEN - 31 * 86_400 })); // a month ago: taken as now
    await vi.advanceTimersByTimeAsync(250);
    expect(last(pushes, 1)).toMatchObject({ bid: { open: 4400, close: 4400 }, ask: { open: 4600, close: 4600 }, openInterest: 510 });
  });

  it("does not let one market's quote reach another market's bar", async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe(1, { ticker: 'M1' });
    subscribe(2, { ticker: 'M2' });
    hub.onData(trade({ ticker: 'M1', yesPrice: 4500 }));
    hub.onData(trade({ ticker: 'M2', yesPrice: 3000 }));
    hub.onData(ticker({ ticker: 'M1', yesBid: 4400, yesAsk: 4600, openInterest: 500 }));
    hub.onData(ticker({ ticker: 'M2', yesBid: 2900, yesAsk: 3100, openInterest: 80 }));
    await vi.advanceTimersByTimeAsync(250);
    expect(last(pushes, 1)).toMatchObject({ bid: { close: 4400 }, ask: { close: 4600 }, openInterest: 500 });
    expect(last(pushes, 2)).toMatchObject({ bid: { close: 2900 }, ask: { close: 3100 }, openInterest: 80 });
  });

  it("marks each period's bar on its own: a quote for the minute before changes the 5-minute bar only", async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe(1, { periodMinutes: 1 });
    subscribe(2, { periodMinutes: 5 });
    hub.onData(trade({ yesPrice: 4500 }));
    await vi.advanceTimersByTimeAsync(250);
    const before = pushes.length;
    hub.onData(ticker({ yesBid: 4400, yesAsk: 4600, openInterest: 500, ts: OPEN - 30 })); // inside the 5-minute bar, not the 1-minute one
    await vi.advanceTimersByTimeAsync(250);
    const fresh = pushes.slice(before);
    expect(fresh.find((p) => p.id === 1)?.bar ?? null).toBeNull(); // the 1-minute bar is not pushed anew
    expect(fresh.find((p) => p.id === 2)?.bar).toMatchObject({ bid: { close: 4400 }, ask: { close: 4600 }, openInterest: 500 });
    hub.onData(ticker({ yesBid: 4410, yesAsk: 4590, openInterest: 520, ts: OPEN + 10 })); // inside both
    await vi.advanceTimersByTimeAsync(250);
    expect(last(pushes, 1)).toMatchObject({ time: OPEN, bid: { close: 4410 } });
    expect(last(pushes, 2)).toMatchObject({ bid: { close: 4410 } });
  });

  it('starts a bar that a trade opens from the quote the hub held before the subscription to its bars', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe(1, { bars: false }); // someone shows the market, without bars: the hub keeps its quote
    hub.onData(ticker({ yesBid: 4400, yesAsk: 4600, openInterest: 500 }));
    subscribe(2);
    hub.onData(trade({ yesPrice: 4500 }));
    await vi.advanceTimersByTimeAsync(250);
    expect(last(pushes, 2)).toMatchObject({ bid: { open: 4400, close: 4400 }, ask: { open: 4600, close: 4600 }, openInterest: 500 });
  });

  it("pushes a finished bar with its bid, ask and open interest", async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe();
    hub.onData(trade({ yesPrice: 4500, ts: OPEN + 5 }));
    hub.onData(ticker({ yesBid: 4400, yesAsk: 4600, openInterest: 500 }));
    hub.onData(trade({ yesPrice: 4510, ts: OPEN + 65 })); // the next minute closes the bar
    const done = pushes.find((p) => p.finished)!;
    expect(done.finished).toHaveLength(1);
    expect(done.finished![0]).toMatchObject({ time: OPEN, bid: { open: 4400, close: 4400 }, ask: { open: 4600, close: 4600 }, openInterest: 500 });
    expect(done.bar).toMatchObject({ time: OPEN + 60, bid: { open: 4400 }, openInterest: 500 }); // the bar forming now starts from the same quote
  });
});

describe('the forming bar: a REST answer and the quotes around it', () => {
  const rest = (over: Partial<Bar> = {}): Bar => ({
    time: OPEN, open: 4400, high: 4800, low: 4300, close: 4700, previous: 4350, volume: 1000,
    bid: { open: 4200, high: 4300, low: 4100, close: 4250 }, ask: { open: 4700, high: 4800, low: 4600, close: 4750 }, openInterest: 900, ...over,
  });
  const lastBar = (pushes: Live[]) => pushes.filter((p) => p.bar).at(-1)?.bar;

  it('lets the first REST answer win over the quote the bar was seeded from', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => rest() });
    subscribe(1, { bars: false });
    hub.onData(ticker({ yesBid: 4400, yesAsk: 4600, openInterest: 500 })); // held by the hub, then seeded into the bar of the next subscription
    subscribe(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(lastBar(pushes)).toMatchObject({ bid: { close: 4250 }, ask: { close: 4750 }, openInterest: 900 });
    hub.onData(trade({ yesPrice: 4500, ts: OPEN + 65 })); // the next bar starts from Kalshi's closes, not the older quote
    await vi.advanceTimersByTimeAsync(250);
    expect(lastBar(pushes)).toMatchObject({ time: OPEN + 60, bid: { open: 4250 }, ask: { open: 4750 }, openInterest: 900 });
  });

  it('judges a quote against the time the request was made, not the time the answer came', async () => {
    let release!: (b: Bar) => void;
    const { hub, pushes, subscribe } = harness({ forming: () => new Promise<Bar>((r) => (release = r)) });
    subscribe(); // the request is made now (OPEN + 30)
    hub.onData(trade({ yesPrice: 4500, ts: OPEN + 5 })); // a bar is forming from trades
    await vi.advanceTimersByTimeAsync(5000);
    hub.onData(ticker({ yesBid: 4350, yesAsk: null, openInterest: null })); // arrives during the request
    await vi.advanceTimersByTimeAsync(5000); // and the answer lands later still
    release(rest());
    await vi.advanceTimersByTimeAsync(250);
    expect(lastBar(pushes)).toMatchObject({ bid: { open: 4200, low: 4100, close: 4350 }, ask: { close: 4750 } });
  });
});

describe('the forming bar: an emptied side', () => {
  it('clears the bid in the forming bar when a ticker message says the side is empty, and keeps it when the message leaves it out', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe();
    hub.onData(trade({ yesPrice: 4500 }));
    hub.onData(ticker({ yesBid: 4400, yesAsk: 4600, openInterest: 500 }));
    await vi.advanceTimersByTimeAsync(250);
    hub.onData(ticker({ yesBid: null, yesAsk: 4650 })); // the bid is not mentioned: it stands
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.filter((p) => p.bar).at(-1)!.bar).toMatchObject({ bid: { close: 4400 }, ask: { close: 4650 } });
    hub.onData(ticker({ yesBid: 0, yesAsk: null })); // Kalshi's empty bid
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.filter((p) => p.bar).at(-1)!.bar).toMatchObject({ bid: { open: 4400, close: null }, ask: { close: 4650 } });
    hub.onData(trade({ yesPrice: 4500, ts: OPEN + 65 })); // the next bar starts with no bid
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.filter((p) => p.bar).at(-1)!.bar).toMatchObject({ time: OPEN + 60, bid: { open: null, close: null }, ask: { open: 4650 } });
  });
});

describe('the forming bar: a seed with an empty side', () => {
  it('starts a bar that a trade opens with no bid when the held quote said the bid was empty', async () => {
    const { hub, pushes, subscribe } = harness({ forming: async () => undefined });
    subscribe(1, { bars: false });
    hub.onData(ticker({ yesBid: 0, yesAsk: 4600, openInterest: 500 })); // an empty bid, held by the hub
    subscribe(2);
    hub.onData(trade({ yesPrice: 4500 }));
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes.filter((p) => p.id === 2 && p.bar).at(-1)!.bar).toMatchObject({ bid: { open: null, high: null, low: null, close: null }, ask: { open: 4600 }, openInterest: 500 });
  });
});
