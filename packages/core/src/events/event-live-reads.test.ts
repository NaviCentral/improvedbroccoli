import { describe, expect, it, vi } from 'vitest';
import { REFRESH_MS } from './event-live';
import { createdChange, E1_WITH_F, EVENT, infoWithMarks, tickerOf } from './fixtures';
import { advance, harness, last, NOW, settle, tick, TICKERS, useFakeClock } from './event-live-test-support';

// SYNTHETIC data only. Shared fakes: event-live-test-support.ts. This file: the reads: an unknown event, a 404, stale or unusable reads, retries and exception safety.
useFakeClock();

describe('an event Kalshi does not know', () => {
  it('shows `not-found` and is not read again, whatever happens, until the subscription ends', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    h.subscribe();
    await tick();
    expect(h.last()).toMatchObject({ state: 'not-found', markets: [] });
    expect(vi.getTimerCount()).toBe(1); // the push timer only: no retry planned
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    h.hub.setFeed('reconnecting');
    h.hub.setFeed('live');
    await advance(2 * REFRESH_MS);
    expect(h.reads()).toBe(1);
    expect(h.last().state).toBe('not-found');
  });

  it('keeps a failure that is not a 404 on the retry pause', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 500;
    h.subscribe();
    await advance(16_000);
    expect(h.readTimes()).toEqual([0, 5_000, 15_000]);
    expect(h.last().state).toBe('failed');
  });

  it('goes to `not-found` when a re-read of an event that was read says so, withdrawing the rows it had', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    await advance(5_000);
    expect(h.last()).toMatchObject({ state: 'not-found', markets: [], readAt: null, bidSum: null, askSum: null, flowWindowSec: 0 });
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'no-fresh-event-read' });
    expect(h.last().arbitrage.kind).toBe('withheld');
    expect(h.last().probability.kind).toBe('none');
    await advance(REFRESH_MS);
    expect(h.reads()).toBe(2);
  });

  it('releases the market watches and trade listeners on a 404, while the subscription stays open', async () => {
    const h = harness();
    h.subscribe(true);
    await tick();
    expect(h.hub.subs.size).toBe(TICKERS.length);
    h.hub.change(EVENT, createdChange(tickerOf('F'))); // a created market is watched too, until the 404
    expect(h.hub.subs.size).toBe(TICKERS.length + 1);
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    await advance(5_000);
    expect(h.last().state).toBe('not-found');
    // Only the feed, event, trades-missed and lifecycle listeners stay: no market subscription, market listener or trade listener.
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 4 });
    h.hub.change(EVENT, createdChange(tickerOf('G'))); // a message after the 404 watches nothing
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 4 });
  });

  it('is asked once more by a subscription that joins', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    h.subscribe(false, 7);
    await tick();
    h.c.state.fail.delete('eventWithMarkets');
    h.subscribe(false, 8);
    await advance(5_000); // the join's read waits out the 5 s since the last one began
    expect(h.readTimes()).toEqual([0, 5_000]);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready' });
    expect(h.pushesOf.get(7)?.at(-1)).toMatchObject({ state: 'ready' });
  });
});

describe('a view that joins an event once read and then not found', () => {
  /** A read at 0 and its first-watch read at 5 s, which says 404: the rows of the first are withdrawn. */
  async function afterA404() {
    const h = harness();
    h.subscribe(false, 7);
    await tick();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    await advance(5_000);
    expect(h.last()).toMatchObject({ state: 'not-found', markets: [] });
    return h;
  }

  it('starts from nothing: `reading` with no rows, sums or proof, nothing watched, and the pricing is handed nothing, until its own read answers', async () => {
    const h = await afterA404();
    const noted = h.hub.noted.length;
    h.c.state.fail.delete('eventWithMarkets');
    h.subscribe(false, 8);
    const first = h.pushesOf.get(8)?.[0];
    expect(first).toMatchObject({ state: 'reading', markets: [], readAt: null, bidSum: null, askSum: null });
    expect(first?.coverage).toEqual({ kind: 'not-proven', reason: 'no-fresh-event-read' });
    expect(first?.arbitrage.kind).toBe('withheld');
    expect(h.hub.subs.size).toBe(0);
    expect(h.hub.active().listeners).toBeGreaterThan(0); // the feed and event listeners stay: the view is still open
    await advance(4_000); // the join's read waits out the 5 s since the last one began
    expect(h.pushesOf.get(7)?.at(-1)).toMatchObject({ state: 'reading', markets: [] }); // the earlier view too: it is one state
    expect(h.hub.noted).toHaveLength(noted);
    expect(h.reads()).toBe(2);
    await advance(1_000);
    expect(h.readTimes()).toEqual([0, 5_000, 10_000]);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready' });
    expect(h.pushesOf.get(8)?.at(-1)?.markets.map((m) => m.ticker)).toEqual(TICKERS);
    expect(h.pushesOf.get(8)?.at(-1)?.coverage).toEqual({ kind: 'proven' });
    expect(h.hub.subs.size).toBe(TICKERS.length);
    expect(h.hub.noted).toHaveLength(noted + TICKERS.length); // the join's read alone
  });

  it('shows the new rows, not the old, once its read answers', async () => {
    const h = await afterA404();
    h.c.state.fail.delete('eventWithMarkets');
    h.c.state.markets = E1_WITH_F;
    h.subscribe(false, 8);
    await advance(5_000);
    expect(h.pushesOf.get(8)?.at(-1)?.markets.map((m) => m.ticker)).toEqual(E1_WITH_F.map(([k]) => tickerOf(k)));
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready' });
  });

  it('is judged as a first read when its read fails (not a 404): `failed`, no old rows, tried again after 5 s, doubling', async () => {
    const h = await afterA404();
    h.c.state.failStatus = 503;
    h.subscribe(false, 8);
    await advance(5_000); // the join's read, which fails
    expect(h.readTimes()).toEqual([0, 5_000, 10_000]);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'failed', markets: [], readAt: null });
    expect(h.pushesOf.get(8)?.at(-1)?.coverage).toEqual({ kind: 'not-proven', reason: 'no-fresh-event-read' });
    expect(h.hub.subs.size).toBe(0);
    await advance(5_000); // 5 s after the failure
    expect(h.readTimes()).toEqual([0, 5_000, 10_000, 15_000]);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'failed', markets: [] });
    await advance(10_000); // then 10 s
    expect(h.readTimes()).toEqual([0, 5_000, 10_000, 15_000, 25_000]);
    expect(h.pushesOf.get(7)?.at(-1)).toMatchObject({ state: 'failed', markets: [] });
    h.c.state.fail.delete('eventWithMarkets');
    await advance(20_000);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready' });
    expect(h.pushesOf.get(8)?.at(-1)?.markets).toHaveLength(TICKERS.length);
  });

  it('is `not-found` again, with no rows, when its read says 404 too', async () => {
    const h = await afterA404();
    h.subscribe(false, 8);
    await advance(5_000);
    expect(h.readTimes()).toEqual([0, 5_000, 10_000]);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'not-found', markets: [] });
    expect(h.hub.subs.size).toBe(0);
    await advance(2 * REFRESH_MS);
    expect(h.reads()).toBe(3);
  });

  it('watches nothing for a `created` message that comes after the 404, before or after the join: its own read lists the market', async () => {
    const h = await afterA404();
    h.hub.change(EVENT, createdChange(tickerOf('Z')));
    expect(h.hub.subs.size).toBe(0);
    h.subscribe(false, 8);
    expect(h.hub.subs.size).toBe(0);
  });

  it('counts the flow window from when its read\'s markets were watched, not from the join, also after a failed read and a retry', async () => {
    const h = await afterA404(); // at 5 s: the read of 5 s ago has been dropped by the 404
    h.c.state.failStatus = 503;
    h.subscribe(false, 8);
    expect(h.pushesOf.get(8)?.[0]).toMatchObject({ state: 'reading', flowWindowSec: 0 });
    await advance(4_000); // no read is in use, so there is no flow window to count
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'reading', flowWindowSec: 0 });
    await advance(1_000); // the join's read (10 s), which fails
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'failed', flowWindowSec: 0 });
    await advance(2_000);
    h.c.state.fail.delete('eventWithMarkets');
    await advance(3_000); // the retry (15 s) answers: the markets are watched now
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000, 10_000, 15_000]);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready', flowWindowSec: 0 });
    await advance(3_000);
    const sec = h.pushesOf.get(8)?.at(-1)?.flowWindowSec ?? -1;
    expect(sec).toBeGreaterThanOrEqual(2);
    expect(sec).toBeLessThanOrEqual(3);
  });

  it('counts the flow window from the join\'s read when it answers at once after the 5 s gap', async () => {
    const h = await afterA404();
    h.c.state.fail.delete('eventWithMarkets');
    h.subscribe(false, 8);
    await advance(5_000); // the join's read answers at 10 s
    await tick();
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready', flowWindowSec: 0 });
    await advance(3_000);
    const sec = h.pushesOf.get(8)?.at(-1)?.flowWindowSec ?? -1;
    expect(sec).toBeGreaterThanOrEqual(2);
    expect(sec).toBeLessThanOrEqual(3);
  });

  it('starts its failure count from nothing: its failing read is tried again after 5 s, not after the pause the earlier failures had reached', async () => {
    const h = harness();
    h.subscribe(false, 7);
    await tick();
    h.c.state.fail.add('eventWithMarkets'); // 503
    await advance(4_750); // the read at 5 s fails once: the next would wait 10 s
    h.c.state.failStatus = 404;
    await advance(5_000); // the read at 10 s says 404
    expect(h.last()).toMatchObject({ state: 'not-found' });
    h.c.state.failStatus = 503;
    h.subscribe(false, 8);
    await advance(10_000); // the join's read at 15 s fails, and is tried again 5 s on
    expect(h.readTimes()).toEqual([0, 5_000, 10_000, 15_000, 20_000]);
  });

  it('asks for a read after the pause when the past results failed, not at the half-hourly one, and backs off', async () => {
    const h = harness();
    h.c.state.fail.add('markets');
    h.subscribe();
    await advance(6_000); // reads at 0 and at 5 s (the first-watch read): the past results fail at each
    expect(h.c.count('markets')).toBe(2);
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'past-results' });
    await advance(8_000); // the next read is due 10 s after the second failure, at 15 s
    expect(h.readTimes()).toEqual([0, 5_000]);
    h.c.state.fail.delete('markets');
    await advance(2_000);
    expect(h.readTimes()).toEqual([0, 5_000, 15_000]);
    await advance(1_000);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    await advance(REFRESH_MS / 2);
    expect(h.readTimes()).toEqual([0, 5_000, 15_000]); // nothing more owed until the half-hourly re-read
  });

  it('asks again for the past results that failed before, once its read answers', async () => {
    const h = harness();
    h.c.state.fail.add('markets');
    h.subscribe(false, 7);
    await tick();
    expect(h.c.count('markets')).toBe(1);
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'past-results' });
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    await advance(5_000);
    expect(h.last()).toMatchObject({ state: 'not-found' });
    h.c.state.fail.delete('eventWithMarkets');
    h.c.state.fail.delete('markets');
    h.subscribe(false, 8);
    await advance(5_000);
    await tick();
    expect(h.c.count('markets')).toBe(2);
    expect(h.pushesOf.get(8)?.at(-1)?.coverage).toEqual({ kind: 'proven' });
  });

  it('leaves the hub empty when every subscription ends after the join, whether its read answered or not', async () => {
    const h = harness();
    const end7 = h.subscribe(false, 7);
    await tick();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    await advance(5_000);
    h.c.state.fail.delete('eventWithMarkets');
    const end8 = h.subscribe(true, 8);
    await advance(5_000);
    expect(h.hub.subs.size).toBe(TICKERS.length);
    end7();
    end8();
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
    expect(vi.getTimerCount()).toBe(0);

    const g = harness();
    const endG7 = g.subscribe(false, 7);
    await tick();
    g.c.state.fail.add('eventWithMarkets');
    g.c.state.failStatus = 404;
    await advance(5_000);
    g.c.state.failStatus = 503;
    const endG8 = g.subscribe(true, 8); // its read is still out when the views end
    endG8();
    endG7();
    expect(g.hub.active()).toEqual({ subs: 0, listeners: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('has nothing to watch again for a new record flag (the 404 released them), and watches the markets of the new read with the flag as it stands', async () => {
    const h = await afterA404();
    const before = h.hub.log.length;
    h.c.state.fail.delete('eventWithMarkets');
    h.subscribe(true, 8); // asks to record, which the earlier view did not
    const since = h.hub.log.slice(before);
    expect(since.filter((l) => l.startsWith('subscribe') || l.startsWith('release'))).toEqual([]);
    await advance(5_000);
    expect(h.hub.subs.size).toBe(TICKERS.length);
    expect([...h.hub.subs.values()].every((s) => s.spec.record === true)).toBe(true);
  });
});

describe('reads from before a 404', () => {
  it('a slow older read that answers after the 404 of a newer read is dropped: the view stays not-found, with nothing planned or handed to the hub', async () => {
    const h = harness();
    h.c.state.hold = true;
    h.subscribe();
    await settle(); // read 1 is out, and slow
    await advance(1000);
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null }); // read 2 starts at 5 s
    await advance(4000);
    expect(h.reads()).toBe(2);
    h.c.release('last');
    await tick();
    expect(h.last()).toMatchObject({ state: 'not-found', markets: [] });
    const pushes = h.pushes.length;
    h.c.release('first'); // read 1 was a good one
    await tick();
    expect(h.last()).toMatchObject({ state: 'not-found', markets: [] });
    expect(h.pushes.length).toBe(pushes);
    expect(h.hub.noted).toHaveLength(0);
    expect(h.hub.subs.size).toBe(0);
    expect(vi.getTimerCount()).toBe(1); // the push timer only: no read planned
    await advance(2 * REFRESH_MS);
    expect(h.reads()).toBe(2);
    expect(h.last().state).toBe('not-found');
  });

  it('is dropped too when a subscription joined after the 404 and before it answered: the read the join asked for decides', async () => {
    const h = harness();
    h.c.state.hold = true;
    h.subscribe(false, 7);
    await settle();
    await advance(1000);
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    await advance(4000);
    h.c.release('last');
    await tick();
    expect(h.last().state).toBe('not-found');
    h.c.state.fail.delete('eventWithMarkets');
    h.c.state.hold = false;
    h.subscribe(false, 8); // asks once more, 5 s after read 2 began
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'reading', markets: [] });
    h.c.release('first'); // read 1 answers late, good, and from before the 404
    await tick();
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'reading', markets: [] });
    expect(h.hub.noted).toHaveLength(0);
    expect(h.hub.subs.size).toBe(0);
    expect(h.reads()).toBe(2);
    await advance(5_000);
    expect(h.readTimes()).toEqual([0, 5_000, 10_000]);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready' });
    expect(h.hub.noted).toHaveLength(TICKERS.length); // read 3's alone
  });

  it('a 404 from an older read that arrives while a newer read is out does not stop the newer one: its good answer is used and reading goes on', async () => {
    const h = harness();
    h.c.state.hold = true;
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    h.subscribe();
    await settle(); // read 1 is out, and will answer 404
    await advance(1000);
    h.c.state.fail.delete('eventWithMarkets');
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null }); // read 2 starts at 5 s, and is a good one
    await advance(4000);
    expect(h.reads()).toBe(2);
    h.c.release('first');
    await tick();
    expect(h.last().state).toBe('reading'); // not `not-found`: a newer read is still out
    h.c.state.hold = false;
    h.c.release('last');
    await tick();
    expect(h.last()).toMatchObject({ state: 'ready' });
    expect(h.last().markets).toHaveLength(TICKERS.length);
    await advance(5_000 + REFRESH_MS);
    // Read 2 was used at 5.25 s, so the first-watch read follows 5 s on, and then the 30-minute refresh.
    expect(h.readTimes()).toEqual([0, 5_000, 10_250, 10_250 + REFRESH_MS]);
    expect(h.last().state).toBe('ready');
  });
});

describe('a read whose subscriptions have ended', () => {
  it('makes no further request after the end', async () => {
    const h = harness();
    h.c.state.hold = true;
    const end = h.subscribe();
    await settle();
    expect(h.c.calls.map((c) => c.method)).toEqual(['eventWithMarkets']);
    end();
    h.c.state.hold = false;
    h.c.release();
    await advance(60_000);
    expect(h.c.calls.map((c) => c.method)).toEqual(['eventWithMarkets']);
  });
});

describe('a read that cannot be started', () => {
  it('counts a throw from the injected reads (from the timer) as a failed read: logged, tried again after 5 s, nothing escapes', async () => {
    const log = vi.fn();
    const h = harness({ log });
    h.subscribe();
    await tick();
    expect(h.last().state).toBe('ready');
    h.throwOnReads(true);
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null }); // asks for a read at 5 s
    await advance(5_000);
    expect(log).toHaveBeenCalledWith('event view: a read could not be started (Error)');
    expect(h.reads()).toBe(1);
    expect(h.last().state).toBe('ready'); // the rows it had stay
    h.throwOnReads(false);
    await advance(5_000);
    expect(h.readTimes()).toEqual([0, 10_000]); // the retry was planned 5 s after the failure
  });

  it('keeps a first read that cannot be started `failed` and tried again', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.subscribe(); // the first read (503) fails at 0
    h.throwOnReads(true);
    await advance(6_000); // its retry at 5 s throws in the timer
    expect(h.last().state).toBe('failed');
    h.throwOnReads(false);
    h.c.state.fail.delete('eventWithMarkets');
    await advance(30_000);
    expect(h.last().state).toBe('ready');
  });
});

describe('a read that cannot be applied', () => {
  it('counts as failed and is tried again, releasing the market holds it half made', async () => {
    const h = harness();
    h.hub.faults.onTrade.add(tickerOf('C')); // the hub takes C's subscription, then fails on its trade listener
    h.subscribe();
    await tick();
    expect(h.service.applyFailures).toBe(1);
    expect(h.last().state).toBe('failed');
    expect([...h.hub.subs.values()].map((s) => s.spec.ticker)).toEqual([tickerOf('A'), tickerOf('B')]); // C's half is released
    await advance(5_000);
    expect(h.last().state).toBe('ready');
    expect(h.hub.subs.size).toBe(TICKERS.length);
    expect(h.readTimes().slice(0, 2)).toEqual([0, 5_000]);
  });

  it('retries when the hub fails to take the read, with nothing watched meanwhile', async () => {
    const h = harness();
    h.hub.faults.noteFreshRead = true;
    h.subscribe();
    await advance(20_000);
    expect(h.last().state).toBe('failed');
    expect(h.hub.subs.size).toBe(0);
    expect(h.readTimes()).toEqual([0, 5_000, 15_000]);
    h.hub.faults.noteFreshRead = false;
    await advance(20_000);
    expect(h.last().state).toBe('ready');
    expect(h.hub.subs.size).toBe(TICKERS.length);
  });

  it('keeps what a good read showed when a later one cannot be applied', async () => {
    const h = harness();
    h.subscribe();
    await advance(6_000);
    h.hub.faults.noteFreshRead = true;
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    await advance(10_000);
    expect(h.last().state).toBe('ready');
    expect(h.last().markets).toHaveLength(TICKERS.length);
    expect(h.service.applyFailures).toBeGreaterThanOrEqual(1);
  });

  it('never plans a read from a request time that is not a number: the read is not used and counts as failed', async () => {
    const h = harness({ requestTimeMs: () => NaN });
    h.subscribe();
    await advance(60_000);
    expect(h.last().state).toBe('failed');
    expect(h.hub.noted).toHaveLength(0);
    expect(h.hub.subs.size).toBe(0);
    expect(h.readTimes()).toEqual([0, 5_000, 15_000, 35_000]); // the pause grows: no tight loop
  });
});

describe('how a read is judged whole, and how failures are retried', () => {
  it.each(['series', 'seriesFeeChanges', 'eventFeeChanges'] as const)('a read whose %s part failed shows its rows and is tried again after the pause', async (part) => {
    const h = harness();
    h.c.state.fail.add(part);
    h.subscribe();
    await tick();
    expect(h.last().state).toBe('ready');
    expect(h.last().markets).toHaveLength(TICKERS.length);
    h.books();
    await tick();
    expect(h.last().arbitrage.kind).toBe('withheld'); // a fee or a proof that isn't known
    h.c.state.fail.delete(part);
    await advance(5_000);
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000]);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    expect(h.last().arbitrage.kind).toBe('value');
  });

  it.each(['series', 'seriesFeeChanges', 'eventFeeChanges'] as const)('a read whose %s part keeps failing is tried again after each pause, doubling it', async (part) => {
    const h = harness();
    h.c.state.fail.add(part);
    h.subscribe();
    await advance(16_000);
    // The retry at 5 s is also the first watch's re-read; the one after it shows the failure is still counted: 5 s, then 10 s.
    expect(h.readTimes()).toEqual([0, 5_000, 15_000]);
  });

  it('starts the pause over after a read that succeeded', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.subscribe();
    await advance(16_000); // reads at 0, 5 s and 15 s fail
    expect(h.readTimes()).toEqual([0, 5_000, 15_000]);
    h.c.state.fail.delete('eventWithMarkets');
    await advance(20_000); // the next, at 35 s, succeeds
    expect(h.last().state).toBe('ready');
    await advance(10_000);
    const reads = h.reads();
    h.c.state.fail.add('eventWithMarkets');
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    const at = Date.now() - NOW;
    await advance(30_000);
    // Fails at once, then 5 s later (a pause that had not started over would be 20 s), then 10 s later.
    expect(h.readTimes().slice(reads)).toEqual([at, at + 5_000, at + 15_000]);
  });

  it('a newer read that fails does not undo what an older one gives when it answers late, and its retry stands', async () => {
    const h = harness();
    h.c.state.hold = true;
    h.subscribe();
    await settle(); // the opening read (1) is out
    await advance(1000);
    h.c.state.fail.add('eventWithMarkets');
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    await advance(4000); // read 2 starts at 5 s, and will fail
    expect(h.reads()).toBe(2);
    h.c.state.hold = false;
    h.c.release('last'); // read 2 answers: failed
    await tick();
    expect(h.last().state).toBe('failed');
    h.c.release('first'); // read 1 answers late, and is the only good one
    await tick();
    expect(h.last().state).toBe('ready');
    expect(h.last().markets).toHaveLength(TICKERS.length);
    h.c.state.fail.delete('eventWithMarkets');
    await advance(5_000);
    expect(h.readTimes()).toEqual([0, 5_000, 10_000]); // the retry planned by read 2's failure, 5 s after it
    expect(h.last().state).toBe('ready');
  });
});

describe('exception safety', () => {
  const kept = (h: ReturnType<typeof harness>): number => (h.service as unknown as { events: Map<string, unknown> }).events.size;

  it('a start that throws releases what it registered, keeps nothing and passes the error on; the next subscription works', async () => {
    const h = harness();
    h.hub.faults.onTradesMissed = true; // after the feed and the event listeners were taken
    expect(() => h.subscribe()).toThrow('the hub failed to take a trades-missed listener');
    expect(kept(h)).toBe(0);
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
    // The account watch was taken before the fault, and let go with the rest.
    expect(h.accountStore.s.watches).toBe(1);
    expect(h.accountStore.s.open.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.pushes).toHaveLength(0);
    expect(h.reads()).toBe(0);
    h.hub.faults.onTradesMissed = false;
    h.subscribe();
    await tick();
    expect(kept(h)).toBe(1);
    expect(h.accountStore.s.open.get(EVENT)).toBe(1);
    expect(h.last()).toMatchObject({ state: 'ready' });
    expect(h.last().markets).toHaveLength(TICKERS.length);
    expect(h.reads()).toBe(1);
  });

  it('a release that throws on one market still releases the others and every listener, and frees the key', async () => {
    const h = harness();
    const end = h.subscribe();
    await tick();
    const b = tickerOf('B');
    h.hub.faults.release.add(b);
    expect(() => end()).not.toThrow();
    expect(h.service.releaseFailures).toBe(1);
    expect(kept(h)).toBe(0);
    expect([...h.hub.subs.values()].map((s) => s.spec.ticker)).toEqual([b]); // only the one that would not let go
    expect(h.hub.active().listeners).toBe(0); // B's own trade and market listeners too
    expect(vi.getTimerCount()).toBe(0);
    h.hub.faults.release.clear();
    h.subscribe(false, 8);
    await tick();
    expect(kept(h)).toBe(1);
    expect(h.reads()).toBe(2);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready' });
  });

  it('a listener release that throws still lets the other listeners and the markets go, and frees the key', async () => {
    const h = harness();
    const end = h.subscribe();
    await tick();
    h.hub.faults.releaseFeedListener = true; // the first listener released throws
    expect(() => end()).not.toThrow();
    expect(h.service.releaseFailures).toBe(1);
    expect(kept(h)).toBe(0);
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
    expect(vi.getTimerCount()).toBe(0);
    h.hub.faults.releaseFeedListener = false;
    h.subscribe(false, 8);
    await tick();
    expect(kept(h)).toBe(1);
    expect(h.pushesOf.get(8)?.at(-1)).toMatchObject({ state: 'ready' });
  });

  describe('a logger that throws', () => {
    const failingLog = () => {
      const lines: string[] = [];
      return {
        lines,
        log: (line: string) => {
          lines.push(line);
          throw new Error('the port is closed');
        },
      };
    };

    it('does not cut a release short: every market and listener still goes, and the key is freed', async () => {
      const l = failingLog();
      const h = harness({ log: l.log });
      const end = h.subscribe();
      await tick();
      const b = tickerOf('B');
      h.hub.faults.release.add(b); // the first step to throw, and its log line throws too
      h.hub.faults.releaseFeedListener = true; // a second one
      expect(() => end()).not.toThrow();
      expect(l.lines).toHaveLength(2); // both told, and both lines dropped
      expect(h.service.releaseFailures).toBe(2);
      expect(kept(h)).toBe(0);
      expect([...h.hub.subs.values()].map((s) => s.spec.ticker)).toEqual([b]); // only the one that would not let go
      expect(h.hub.active().listeners).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not escape the push timer when a view cannot be built', async () => {
      const l = failingLog();
      const h = harness({ log: l.log });
      h.subscribe();
      await tick();
      expect(h.last().state).toBe('ready');
      h.hub.hub.marketInfo = () => {
        throw new Error('the hub failed to give market info');
      };
      h.hub.marketChanged(tickerOf('A'), infoWithMarks([])); // a change, so the view is built again
      await tick(); // an exception out of the timer would reject here
      expect(h.service.viewFailures).toBeGreaterThanOrEqual(1);
      expect(l.lines.length).toBeGreaterThanOrEqual(1);
      await advance(5_000); // and the timer goes on
    });

    it('does not stop what a created market that could not be watched still owes: the event is read again', async () => {
      const l = failingLog();
      const h = harness({ log: l.log });
      h.subscribe();
      await tick();
      await advance(10_000);
      const at = Date.now() - NOW;
      h.hub.faults.subscribe.add(tickerOf('Z'));
      expect(() => h.hub.change(EVENT, createdChange(tickerOf('Z')))).not.toThrow();
      expect(l.lines).toHaveLength(1);
      await tick();
      await advance(60_000);
      expect(h.readTimes()).toEqual([0, 5_000, at, at + 5_000]);
    });
  });
});
