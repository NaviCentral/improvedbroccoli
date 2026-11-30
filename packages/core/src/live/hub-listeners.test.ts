import { describe, expect, it, vi } from 'vitest';
import type { EventHub } from '../events/event-live';
import { type EventChange, type LiveMarketInfo, type LiveTrade } from './hub';
import { OPEN, harness, lifecycle, strikes, trade, useFakeClock } from './hub-test-support';

useFakeClock();

describe("an event's listeners and a market's trades", () => {
  it('tells an event\'s listeners of a new market in it and of its fee updates, and watches the event while they listen', () => {
    const { hub, events } = harness();
    const got: EventChange[] = [];
    const other: EventChange[] = [];
    const off = hub.onEventChange('E1', (c) => got.push(c));
    hub.onEventChange('E2', (c) => other.push(c));
    expect(events.map((e) => e.eventTicker)).toEqual(['E1', 'E2']);
    hub.onData(lifecycle('created', { ticker: 'NEW', eventTicker: 'E1', openTs: 100, closeTs: 200, priceLevelStructure: 'linear_cent', priceRanges: [{ start: 0, end: 10000, step: 100 }], strikes }));
    hub.onData({ kind: 'fee-update', sid: 3, seq: null, eventTicker: 'E1', feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5' });
    hub.onData({ kind: 'fee-update', sid: 3, seq: null, eventTicker: 'E1', feeTypeOverride: null, feeMultiplierOverride: null });
    expect(got).toEqual([
      { kind: 'market-created', ticker: 'NEW', openTs: 100, closeTs: 200, priceLevelStructure: 'linear_cent', priceRanges: [{ start: 0, end: 10000, step: 100 }], strikes, unreadable: [] },
      { kind: 'fee-update', feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5' },
      { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null },
    ]);
    expect(other).toEqual([]);
    off();
    expect(events[0]!.released).toBe(true);
    hub.onData({ kind: 'fee-update', sid: 3, seq: null, eventTicker: 'E1', feeTypeOverride: 'flat', feeMultiplierOverride: '1' });
    expect(got).toHaveLength(3);
  });

  it('keeps telling the others when one listener throws, and counts it', () => {
    const { hub } = harness();
    const got: string[] = [];
    hub.onEventChange('E1', () => {
      throw new Error('boom');
    });
    hub.onEventChange('E1', (c) => got.push(c.kind));
    hub.onData({ kind: 'fee-update', sid: 3, seq: null, eventTicker: 'E1', feeTypeOverride: 'flat', feeMultiplierOverride: '1' });
    expect(got).toEqual(['fee-update']);
    expect(hub.pushFailures).toBe(1);
  });

  it('keeps what lifecycle messages say of a shown market\'s times, tick bands and strikes, and tells its listeners', async () => {
    const { hub, subscribe } = harness();
    const seen: LiveMarketInfo[] = [];
    hub.onMarketChange('M1', (i) => seen.push(i));
    const stop = subscribe();
    expect(hub.marketInfo('M1')).toBeUndefined();
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: 100, closeTs: 200, priceLevelStructure: 'linear_cent', priceRanges: [{ start: 0, end: 10000, step: 100 }], strikes }));
    hub.onData(lifecycle('close_date_updated', { closeTs: 300 }));
    hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'tapered_deci_cent', priceRanges: [{ start: 0, end: 1000, step: 10 }, { start: 1000, end: 10000, step: 100 }] }));
    hub.onData(lifecycle('metadata_updated', { strikes: { strikeType: null, floorStrike: '95250', capStrike: null, customStrike: null } })); // only the floor moved
    expect(hub.marketInfo('M1')).toEqual({
      openTs: 100,
      closeTs: 300,
      priceLevelStructure: 'tapered_deci_cent',
      priceRanges: [{ start: 0, end: 1000, step: 10 }, { start: 1000, end: 10000, step: 100 }],
      strikes: { strikeType: 'between', floorStrike: '95250', capStrike: '95249.99', customStrike: null },
      unreadable: [],
    });
    expect(seen).toHaveLength(4);
    hub.onData(lifecycle('determined', { result: 'no' })); // a status, nothing about the market's terms
    expect(seen).toHaveLength(4);
    hub.onData(lifecycle('created', { ticker: 'UNSHOWN', closeTs: 5 }));
    expect(hub.marketInfo('UNSHOWN')).toBeUndefined(); // only for markets on show
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.marketInfo('M1')).toBeUndefined(); // dropped with the rest after the grace
  });

  it('hands out a copy of what it holds, which a caller can change without changing the hub', () => {
    const { hub, subscribe } = harness();
    subscribe();
    hub.onData(lifecycle('created', { eventTicker: 'E1', priceRanges: [{ start: 0, end: 10000, step: 100 }], strikes }));
    const copy = hub.marketInfo('M1')!;
    copy.priceRanges![0]!.step = 1;
    copy.strikes.floorStrike = 'changed';
    copy.unreadable.push('x');
    copy.closeTs = 5;
    expect(hub.marketInfo('M1')).toMatchObject({ closeTs: null, priceRanges: [{ start: 0, end: 10000, step: 100 }], strikes, unreadable: [] });
  });

  it('does not tell a listener that was removed while the others were being told', () => {
    const { hub } = harness();
    const got: string[] = [];
    let offB = () => {};
    hub.onEventChange('E1', () => {
      got.push('a');
      offB();
    });
    offB = hub.onEventChange('E1', () => got.push('b'));
    hub.onData({ kind: 'fee-update', sid: 3, seq: null, eventTicker: 'E1', feeTypeOverride: 'flat', feeMultiplierOverride: '1' });
    expect(got).toEqual(['a']);
  });

  describe("a market's trades (onTrade, for the grid's net taker flow)", () => {
    it('is the hub the event service is built on', () => {
      const { hub } = harness();
      const asEventHub: EventHub = hub; // fails to compile if the hub stops satisfying the service's view of it
      expect(asEventHub).toBe(hub);
    });

    it("hands every trade of a shown market to its listeners, with its side and times, and none of another market's", () => {
      const { hub, subscribe } = harness();
      subscribe(1, { ticker: 'M1', bars: false, book: true, record: false });
      subscribe(2, { ticker: 'M2', bars: false });
      const got: LiveTrade[] = [];
      const other: LiveTrade[] = [];
      hub.onTrade('M1', (t) => got.push(t));
      hub.onTrade('M2', (t) => other.push(t));
      hub.onData(trade({ yesPrice: 4500, count: 300, takerSide: 'yes', ts: OPEN + 5, tsMs: (OPEN + 5) * 1000 + 250 }));
      hub.onData(trade({ yesPrice: 4400, count: 100, takerSide: 'no', ts: null, tsMs: null }));
      hub.onData(trade({ yesPrice: 4300, count: 50, takerSide: null }));
      expect(got).toEqual([
        { ticker: 'M1', yesPrice: 4500, count: 300, takerSide: 'yes', ts: OPEN + 5, tsMs: (OPEN + 5) * 1000 + 250 },
        { ticker: 'M1', yesPrice: 4400, count: 100, takerSide: 'no', ts: null, tsMs: null }, // no time from Kalshi: said as none, not made up
        { ticker: 'M1', yesPrice: 4300, count: 50, takerSide: null, ts: OPEN + 5, tsMs: null },
      ]);
      expect(other).toEqual([]);
    });

    it('hands nothing for a market without a subscription, and nothing more once released', () => {
      const { hub, subscribe } = harness();
      const got: LiveTrade[] = [];
      const off = hub.onTrade('M1', (t) => got.push(t));
      hub.onData(trade()); // nobody shows M1: the hub keeps nothing of it, trades included
      expect(got).toEqual([]);
      subscribe(1, { bars: false, book: true });
      hub.onData(trade());
      expect(got).toHaveLength(1);
      off();
      hub.onData(trade());
      expect(got).toHaveLength(1);
      off(); // a second call does nothing
    });

    it("keeps handing trades on through the feed's grace after the last subscription, and stops when it ends", async () => {
      const { hub, subscribe } = harness();
      const got: LiveTrade[] = [];
      hub.onTrade('M1', (t) => got.push(t));
      const stop = subscribe(1, { bars: false, book: true });
      stop();
      await vi.advanceTimersByTimeAsync(29_000);
      hub.onData(trade({ count: 1 })); // still delivered by the feed, and handed on
      await vi.advanceTimersByTimeAsync(2_000); // the grace is over
      hub.onData(trade({ count: 2 }));
      expect(got.map((t) => t.count)).toEqual([1]);
      subscribe(2, { bars: false, book: true }); // shown again: handed on again, to the listener that stayed
      hub.onData(trade({ count: 3 }));
      expect(got.map((t) => t.count)).toEqual([1, 3]);
    });

    it('keeps telling the others, and building the bar, when one listener throws, and counts it', async () => {
      const { hub, pushes, subscribe } = harness();
      subscribe(1); // a chart: it wants the forming bar
      const got: number[] = [];
      hub.onTrade('M1', () => {
        throw new Error('boom');
      });
      hub.onTrade('M1', (t) => got.push(t.count));
      expect(() => hub.onData(trade({ count: 700 }))).not.toThrow();
      expect(got).toEqual([700]);
      expect(hub.pushFailures).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(pushes.at(-1)!.bar).toMatchObject({ volume: 700 });
    });

    it('hands each listener its own copy, and skips one removed while the others were being told', () => {
      const { hub, subscribe } = harness();
      subscribe(1, { bars: false });
      const got: LiveTrade[] = [];
      let offB = () => {};
      hub.onTrade('M1', (t) => {
        t.count = 0; // a listener that changes what it was given
        offB();
      });
      offB = hub.onTrade('M1', (t) => got.push(t));
      const offC = hub.onTrade('M1', (t) => got.push(t));
      hub.onData(trade({ count: 100 }));
      expect(got.map((t) => t.count)).toEqual([100]); // B was removed by A; C was given its own copy
      offC();
    });

    it('tells its listeners whenever the feed reports missed trades, until released, and keeps telling the rest when one throws', () => {
      const { hub } = harness();
      const got: string[] = [];
      hub.onTradesMissed(() => {
        throw new Error('boom');
      });
      const offA = hub.onTradesMissed(() => got.push('a'));
      hub.onTradesMissed(() => got.push('b'));
      expect(() => hub.refreshBars()).not.toThrow(); // the call the feed's missed-trades signal makes
      expect(got).toEqual(['a', 'b']);
      expect(hub.pushFailures).toBe(1);
      offA();
      offA(); // a second call does nothing
      hub.refreshBars();
      expect(got).toEqual(['a', 'b', 'b']);
    });

    it('tells its lifecycle-missed listeners when told of a gap, keeps telling the rest when one throws, and none once released or stopped', () => {
      const { hub } = harness();
      const got: string[] = [];
      hub.onLifecycleMissed(() => {
        throw new Error('boom');
      });
      const offA = hub.onLifecycleMissed(() => got.push('a'));
      hub.onLifecycleMissed(() => got.push('b'));
      hub.onTradesMissed(() => got.push('trades'));
      expect(() => hub.lifecycleMissed()).not.toThrow();
      expect(got).toEqual(['a', 'b']); // the trade listeners are not told: no trade was lost
      expect(hub.pushFailures).toBe(1);
      offA();
      hub.lifecycleMissed();
      expect(got).toEqual(['a', 'b', 'b']);
      hub.stop();
      hub.onLifecycleMissed(() => got.push('late'));
      expect(() => hub.lifecycleMissed()).not.toThrow();
      expect(got).toEqual(['a', 'b', 'b']);
    });

    it('skips a missed-trades listener that was released while the others were being told, and tells none once stopped', () => {
      const { hub } = harness();
      const got: string[] = [];
      let offB = () => {};
      hub.onTradesMissed(() => {
        got.push('a');
        offB();
      });
      offB = hub.onTradesMissed(() => got.push('b'));
      hub.onTradesMissed(() => got.push('c'));
      hub.refreshBars();
      expect(got).toEqual(['a', 'c']);
      hub.stop();
      const late = hub.onTradesMissed(() => got.push('late'));
      hub.refreshBars();
      expect(got).toEqual(['a', 'c']);
      expect(() => late()).not.toThrow();
    });

    it('also tells its missed-trades listeners when a new session is up (refreshAll), once each, and none once stopped', () => {
      const { hub } = harness();
      const got: string[] = [];
      hub.onTradesMissed(() => got.push('a'));
      hub.onTradesMissed(() => got.push('b'));
      hub.refreshAll(); // a reconnect or a wake replays nothing, so whatever trades were missed in between are a gap too
      expect(got).toEqual(['a', 'b']);
      hub.stop();
      // stop() drops the listeners, so check what is left: a listener added now is refused, and a call now tells it nothing
      hub.onTradesMissed(() => got.push('late'));
      expect(() => hub.refreshAll()).not.toThrow();
      expect(got).toEqual(['a', 'b']);
    });

    it('takes no listener once stopped, and tells none', () => {
      const { hub, subscribe } = harness();
      subscribe(1, { bars: false });
      const got: LiveTrade[] = [];
      hub.onTrade('M1', (t) => got.push(t));
      hub.stop();
      const late = hub.onTrade('M1', (t) => got.push(t));
      hub.onData(trade());
      expect(got).toEqual([]);
      expect(() => late()).not.toThrow();
    });
  });
});
