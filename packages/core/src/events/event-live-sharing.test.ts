import { describe, expect, it, vi } from 'vitest';
import { REFRESH_MS } from './event-live';
import { createdChange, E1_WITH_F, EVENT, liveBook, tickerOf } from './fixtures';
import { advance, harness, last, NOW, settle, tick, TICKERS, useFakeClock } from './event-live-test-support';

// SYNTHETIC data only. Shared fakes: event-live-test-support.ts. This file: subscriptions sharing one event: the record flag, the first watch, the trade flow and the open events.
useFakeClock();

describe('two subscriptions to one event', () => {
  it('share one read and one set of market holds, each pushed its own view', async () => {
    const h = harness();
    h.subscribe(false, 7);
    await tick();
    h.subscribe(false, 8);
    expect(h.pushesOf.get(8)).toHaveLength(1);
    expect(h.pushesOf.get(8)?.[0]).toMatchObject({ state: 'ready' }); // the shared state, at once
    expect(h.hub.subs.size).toBe(TICKERS.length);
    await advance(10_000);
    h.books();
    await tick();
    expect(h.reads()).toBe(2); // the opening read and the first-watch one, for both views
    expect(h.hub.noted).toHaveLength(2 * TICKERS.length); // the hub is told once per read, not once per view
    expect(h.hub.subs.size).toBe(TICKERS.length);
    const [a, b] = [h.pushesOf.get(7)?.at(-1), h.pushesOf.get(8)?.at(-1)];
    expect(a?.arbitrage.kind).toBe('value');
    expect(b).toEqual(a);
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    await advance(5000);
    expect(h.reads()).toBe(3); // one read serves both
  });

  it('keep working for the one that is left when the other ends; nothing is released until both have', async () => {
    const h = harness();
    const end7 = h.subscribe(false, 7);
    const end8 = h.subscribe(false, 8);
    await advance(10_000);
    end7();
    const n7 = h.pushesOf.get(7)?.length ?? 0;
    expect(h.hub.subs.size).toBe(TICKERS.length);
    h.hub.live(tickerOf('A'), { book: liveBook([[1000, 1000]], [[1500, 1000]]) });
    await tick();
    expect(h.pushesOf.get(8)?.at(-1)?.markets[0]).toMatchObject({ yesBid: 1000, book: 'live' });
    expect(h.pushesOf.get(7)).toHaveLength(n7);
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    await advance(5000);
    expect(h.reads()).toBe(3);
    end8();
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
    expect(vi.getTimerCount()).toBe(0);
    const reads = h.reads();
    await advance(2 * REFRESH_MS);
    expect(h.reads()).toBe(reads);
  });

  it('release a read still out when the last one ends, and the next subscription starts a state of its own', async () => {
    const h = harness();
    h.c.state.hold = true;
    const end7 = h.subscribe(false, 7);
    const end8 = h.subscribe(false, 8);
    await settle();
    end7();
    end8();
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
    expect(vi.getTimerCount()).toBe(0);
    h.c.state.hold = false;
    h.subscribe(false, 9);
    await tick();
    expect(h.pushesOf.get(9)?.at(-1)).toMatchObject({ state: 'ready' });
    expect(h.hub.subs.size).toBe(TICKERS.length);
    h.c.release(); // the old state's read answers now: nothing of it is used
    await tick();
    expect(h.hub.subs.size).toBe(TICKERS.length);
    expect(h.hub.noted).toHaveLength(TICKERS.length);
  });

  it('record a market while any subscription asked for it, whichever way the flag changes', async () => {
    const h = harness();
    const recorded = () => [...h.hub.subs.values()].map((s) => s.spec.record);
    const end7 = h.subscribe(false, 7);
    await tick();
    expect(recorded()).toEqual(TICKERS.map(() => false));
    const end8 = h.subscribe(true, 8); // joins and asks: every market is watched again with the flag
    expect(recorded()).toEqual(TICKERS.map(() => true));
    expect(h.hub.subs.size).toBe(TICKERS.length);
    const a = tickerOf('A');
    expect(h.hub.log.lastIndexOf(`subscribe ${a}`)).toBeLessThan(h.hub.log.lastIndexOf(`release ${a}`)); // the new hold first: never unwatched between
    end7();
    expect(recorded()).toEqual(TICKERS.map(() => true)); // the one that asked is still here
    const end7b = h.subscribe(false, 7);
    end8(); // the one that asked has gone
    expect(recorded()).toEqual(TICKERS.map(() => false));
    expect(h.hub.subs.size).toBe(TICKERS.length);
    // A market that arrives after the change takes the flag as it stands.
    h.c.state.markets = E1_WITH_F;
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    expect([...h.hub.subs.values()].find((s) => s.spec.ticker === tickerOf('F'))?.spec.record).toBe(false);
    end7b();
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
  });

  it('ignore what an older hub subscription of a market pushes after the market was watched again', async () => {
    const h = harness();
    h.subscribe(false, 7);
    await tick();
    h.subscribe(true, 8); // every market is watched again; the old subscriptions are released
    const a = tickerOf('A');
    h.hub.liveLate(a, { book: liveBook([[1200, 1000]], [[1300, 1000]]) });
    await tick();
    expect(h.pushesOf.get(7)?.at(-1)?.markets[0]).toMatchObject({ book: 'waiting', yesBid: null });
    h.hub.live(a, { book: liveBook([[1100, 1000]], [[1400, 1000]]) });
    await tick();
    expect(h.pushesOf.get(7)?.at(-1)?.markets[0]).toMatchObject({ book: 'live', yesBid: 1100 });
  });
});

describe('a failed switch of the record flag', () => {
  it('leaves the market live on its old subscription, with the flag as it was', async () => {
    const h = harness();
    h.subscribe(false, 7);
    await tick();
    const a = tickerOf('A');
    h.hub.faults.subscribe.add(a); // the hub refuses A's new subscription
    h.subscribe(true, 8);
    const subsOf = (ticker: string) => [...h.hub.subs.values()].filter((s) => s.spec.ticker === ticker);
    expect(subsOf(a).map((s) => s.spec.record)).toEqual([false]); // the old one stays
    expect(subsOf(tickerOf('B')).map((s) => s.spec.record)).toEqual([true]); // the others were switched
    expect(h.hub.log).not.toContain(`release ${a}`);
    h.hub.live(a, { book: liveBook([[1000, 1000]], [[1500, 1000]]) });
    await tick();
    expect(h.pushesOf.get(7)?.at(-1)?.markets[0]).toMatchObject({ yesBid: 1000, book: 'live' }); // its pushes still count
    expect(h.pushesOf.get(8)?.at(-1)?.markets[0]).toMatchObject({ yesBid: 1000, book: 'live' });
    expect(h.hub.subs.size).toBe(TICKERS.length);
  });
});

describe('the first watch', () => {
  it('is followed by one more read, requested 5 s after the watch began, and no more', async () => {
    const h = harness();
    h.subscribe();
    await advance(60_000);
    expect(h.readTimes()).toEqual([0, 5_000]);
  });

  it('counts from when the read that listed the markets answered, not from when it was asked', async () => {
    const h = harness();
    h.c.state.hold = true;
    h.subscribe();
    await advance(3_000);
    h.c.state.hold = false;
    h.c.release();
    await advance(10_000);
    expect(h.readTimes()).toEqual([0, 8_000]);
  });

  it('follows a created market the read lists at once, 5 s after it was watched', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    await advance(10_000);
    const at = Date.now() - NOW;
    h.c.state.markets = E1_WITH_F; // the read lists F straight away, so the created void is lifted by it
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    await tick();
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    expect(h.readTimes()).toEqual([0, 5_000, at]);
    await advance(5_000);
    expect(h.readTimes()).toEqual([0, 5_000, at, at + 5_000]);
  });
});

describe('net taker flow starts again', () => {
  it('after a gap in the trade stream', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const t = tickerOf('B');
    await advance(100_000);
    h.hub.trade(t, { count: 300, takerSide: 'yes' });
    await advance(1000);
    expect(h.row(t)?.netTakerFlow).toBe(300);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(100);
    h.hub.missTrades();
    await tick();
    expect(h.row(t)?.netTakerFlow).toBe(0);
    expect(h.last().flowWindowSec).toBe(0);
    h.hub.trade(t, { count: 100, takerSide: 'no' });
    await advance(61_000);
    expect(h.row(t)?.netTakerFlow).toBe(-100);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(60);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(61);
  });

  it('when the feed comes back to live after it was not', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const t = tickerOf('B');
    await advance(50_000);
    h.hub.trade(t, { count: 300, takerSide: 'yes' });
    await tick();
    expect(h.row(t)?.netTakerFlow).toBe(300);
    h.hub.setFeed('reconnecting');
    await advance(20_000);
    expect(h.row(t)?.netTakerFlow).toBe(300); // going down loses nothing yet; the count is wrong only once the feed is back
    h.hub.setFeed('live');
    await tick();
    expect(h.row(t)?.netTakerFlow).toBe(0);
    expect(h.last().flowWindowSec).toBe(0);
  });

  it('shows a window of 0 through an outage after the feed was live, and counts again from the return', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const t = tickerOf('B');
    await advance(50_000);
    h.hub.trade(t, { count: 300, takerSide: 'yes' });
    await tick();
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(50);
    h.hub.setFeed('reconnecting');
    await tick();
    expect(h.last().flowWindowSec).toBe(0);
    await advance(180_000); // a long outage: the window does not grow with it
    expect(h.last().flowWindowSec).toBe(0);
    expect(h.row(t)?.netTakerFlow).toBe(300); // no missed-trades signal came first, so nothing cleared the count
    h.hub.setFeed('live');
    await tick();
    expect(h.last().flowWindowSec).toBe(0);
    await advance(10_000);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(10);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(11);
  });

  it('shows a window of 0 and a count of 0 through an outage in the real feed\'s order: missed trades first, then the state', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const t = tickerOf('B');
    await advance(50_000);
    h.hub.trade(t, { count: 300, takerSide: 'yes' });
    await tick();
    expect(h.row(t)?.netTakerFlow).toBe(300);
    // The feed's onClosed signals missed trades while it is still live, and only then reports the outage.
    h.hub.missTrades();
    h.hub.setFeed('reconnecting');
    await tick();
    expect(h.last().flowWindowSec).toBe(0);
    expect(h.row(t)?.netTakerFlow).toBe(0);
    await advance(180_000);
    expect(h.last().flowWindowSec).toBe(0);
    expect(h.row(t)?.netTakerFlow).toBe(0);
    h.hub.setFeed('live');
    await tick();
    await advance(10_000);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(10);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(11);
  });

  it('counts from the first live moment when the feed is not live as the view opens', async () => {
    const h = harness({ feed: 'connecting' });
    h.subscribe();
    await advance(30_000);
    h.hub.setFeed('live');
    await tick();
    expect(h.last().flowWindowSec).toBe(0);
  });

  it('starts only once the feed is live, and shows 0 until then', async () => {
    const h = harness({ feed: 'connecting' });
    h.subscribe();
    await advance(1_000); // the first read applies; the feed has never been live, so no trade could have arrived
    expect(h.last().state).toBe('ready');
    await advance(29_000);
    expect(h.last().flowWindowSec).toBe(0);
    h.hub.setFeed('live');
    await tick();
    expect(h.last().flowWindowSec).toBe(0);
    await advance(10_000);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(10);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(11);
  });

  it('clears a market watched before the first read when that read applies', async () => {
    const h = harness();
    h.c.state.hold = true;
    h.c.state.markets = E1_WITH_F;
    h.subscribe();
    const f = tickerOf('F');
    await advance(1_000);
    h.hub.change(EVENT, createdChange(f)); // watched at once, while the first read is still out
    await advance(1_000);
    h.hub.trade(f, { count: 300, takerSide: 'yes' }); // before the read applies: its markets were not watched for it yet
    await advance(1_000);
    h.c.state.hold = false;
    h.c.release('first');
    await advance(1_000);
    expect(h.row(f)?.netTakerFlow).toBe(0);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(1);
    h.hub.trade(f, { count: 100, takerSide: 'yes' });
    await tick();
    expect(h.row(f)?.netTakerFlow).toBe(100);
  });

  it('starts when the first read that listed the markets answered, not when the view opened, also after a failed read and a retry', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.subscribe();
    await advance(4_000); // nothing is watched yet, so nothing is counted
    expect(h.last()).toMatchObject({ state: 'failed', flowWindowSec: 0 });
    h.c.state.fail.delete('eventWithMarkets');
    await advance(1_000); // the retry, at 5 s, answers: the markets are watched now
    await tick();
    expect(h.last()).toMatchObject({ state: 'ready', flowWindowSec: 0 });
    await advance(3_000);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(2);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(3);
  });

  it('does not restart at the read after the first watch, or at a later one', async () => {
    const h = harness();
    h.subscribe();
    await advance(20_000); // reads at 0 and 5 s
    expect(h.readTimes()).toEqual([0, 5_000]);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(19);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(20);
  });
});

describe('the open events (for the snapshot service)', () => {
  it('lists an event while any subscription holds it, and tells the listener when it is created and when it is released', async () => {
    const h = harness();
    const told = vi.fn();
    h.service.onOpenEventsChange(told);
    expect(h.service.openEvents()).toEqual([]);
    const off1 = h.subscribe(false, 1);
    expect(h.service.openEvents()).toEqual([EVENT]);
    expect(told).toHaveBeenCalledTimes(1);
    // A second view of the same event shares the state: nothing is created, so nothing is told.
    const off2 = h.subscribe(false, 2);
    expect(told).toHaveBeenCalledTimes(1);
    off1();
    expect(h.service.openEvents()).toEqual([EVENT]);
    expect(told).toHaveBeenCalledTimes(1);
    off2();
    expect(h.service.openEvents()).toEqual([]);
    expect(told).toHaveBeenCalledTimes(2);
    await settle();
  });

  it('stops telling a listener that unsubscribed, and a listener that throws stops nothing', async () => {
    const lines: string[] = [];
    const h = harness({ log: (l) => lines.push(l) });
    const gone = vi.fn();
    const off = h.service.onOpenEventsChange(gone);
    off();
    const after = vi.fn();
    h.service.onOpenEventsChange(() => {
      throw new Error('a listener bug');
    });
    h.service.onOpenEventsChange(after);
    const release = h.subscribe();
    release();
    expect(gone).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(2);
    expect(h.service.openEvents()).toEqual([]);
    expect(lines.some((l) => l.includes('open events failed'))).toBe(true);
    // the message names no ticker and carries no error text
    expect(lines.join('\n')).not.toContain('bug');
    await settle();
  });
});
