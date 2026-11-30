import type { EventLiveView, LiveQuote } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { Priority } from '../kalshi/rate-limiter';
import { REFRESH_MS } from './event-live';
import { createdChange, E1, E1_WITH_F, EVENT, infoWithMarks, liveBook, SERIES, tickerOf } from './fixtures';
import { advance, harness, last, NOW, settle, tick, TICKERS, useFakeClock } from './event-live-test-support';

// SYNTHETIC data only. Shared fakes: event-live-test-support.ts. This file: the event view: opening, pricing, order flow, created markets, session, pushes and the end.
useFakeClock();

describe('opening an event', () => {
  it('pushes `reading` at once, then the fresh read, rows in its order', async () => {
    const h = harness();
    h.subscribe();
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]).toMatchObject({ eventTicker: EVENT, state: 'reading', markets: [], readAt: null });
    await tick();
    expect(h.last()).toMatchObject({ state: 'ready', seriesTicker: SERIES, category: 'Economics', readAt: NOW / 1000 });
    expect(h.last().markets.map((m) => m.ticker)).toEqual(TICKERS);
  });

  it('reads the event, its series and both fee-change lists in that order, and hands the read to the hub before any market info', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    expect(h.c.calls.slice(0, 4).map((x) => [x.method, x.priority])).toEqual([
      ['eventWithMarkets', Priority.Interactive],
      ['series', Priority.Interactive],
      ['seriesFeeChanges', Priority.Interactive],
      ['eventFeeChanges', Priority.Interactive],
    ]);
    expect(h.hub.noted.map((n) => n.ticker)).toEqual(TICKERS);
    expect(h.hub.noted.every((n) => n.requestedAtMs === NOW)).toBe(true);
    expect(h.hub.noted[0]?.readable).toEqual(expect.arrayContaining(['strike_type', 'floor_strike', 'cap_strike', 'custom_strike']));
    // Every market of the read is told of it before any market is watched or any info is taken (the first read watches all of them).
    const lastNote = h.hub.log.map((l) => l.startsWith('noteFreshRead')).lastIndexOf(true);
    const firstSubscribe = h.hub.log.findIndex((l) => l.startsWith('subscribe'));
    const firstInfo = h.hub.log.findIndex((l) => l.startsWith('marketInfo'));
    expect(h.hub.log.filter((l) => l.startsWith('noteFreshRead'))).toHaveLength(TICKERS.length);
    expect(firstSubscribe).toBeGreaterThan(lastNote);
    expect(firstInfo).toBeGreaterThan(lastNote);
  });

  it('watches every market at the feed with its book and no bars, under ids of its own, recording only when asked', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const subs = [...h.hub.subs.values()];
    expect(subs.map((s) => s.spec.ticker)).toEqual(TICKERS);
    for (const s of subs) expect(s.spec).toMatchObject({ periodMinutes: 1, book: true, bars: false, record: false });
    expect(subs.every((s) => s.id < 0)).toBe(true);
    expect(new Set(subs.map((s) => s.id)).size).toBe(TICKERS.length);
    const r = harness();
    r.subscribe(true);
    await tick();
    expect([...r.hub.subs.values()].every((s) => s.spec.record === true)).toBe(true);
  });

  it('waits for the client, trying again shortly', async () => {
    const h = harness({ noClient: true });
    h.subscribe();
    await advance(3000);
    expect(h.reads()).toBe(0);
    expect(h.last().state).toBe('reading');
    h.giveClient();
    await advance(1000);
    await tick();
    expect(h.reads()).toBe(1);
    expect(h.last().state).toBe('ready');
  });
});

describe('pricing the event', () => {
  it('proves it, and flags arbitrage once every book is live', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    expect(h.last().arbitrage).toEqual({ kind: 'withheld', reason: 'price-unusable' });
    h.books();
    await tick();
    expect(h.last().arbitrage).toMatchObject({ kind: 'value', quantity: 100, yes: { kind: 'value', flagged: true } });
    expect(h.last()).toMatchObject({ bidSum: 5000, askSum: 7500 });
  });

  it("follows the hub's unreadable marks: a market whose strike can't be read is unknown, and the flag is withheld", async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.books();
    await tick();
    expect(h.last().arbitrage.kind).toBe('value');
    h.hub.marketChanged(tickerOf('C'), infoWithMarks(['cap_strike']));
    await tick();
    expect(h.row(tickerOf('C'))?.payout).toBe('unknown');
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'market-not-one-dollar' });
    expect(h.last().arbitrage.kind).toBe('withheld');
  });

  it("asks for a fresh read when a market's price steps become unknown, and not for another mark", async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.books();
    await advance(10_000);
    expect(h.reads()).toBe(2); // the opening read, and the one after the markets were first watched
    h.hub.marketChanged(tickerOf('A'), infoWithMarks(['cap_strike']));
    await advance(10_000);
    expect(h.reads()).toBe(2);
    h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
    h.hub.marketChanged(tickerOf('B'), infoWithMarks(['price_ranges', 'cap_strike'])); // one read answers for both
    await advance(5_001);
    expect(h.reads()).toBe(3);
  });

  describe('the read asked for unknown steps asks once per change of the mark', () => {
    /** A good first read, then reads that fail, so a mark is not cleared by an applied read; `reads()` is 4 and the next retry 10 s out. */
    async function failing() {
      const h = harness();
      h.subscribe();
      await tick();
      h.books();
      await advance(10_000);
      expect(h.reads()).toBe(2);
      h.c.state.fail.add('eventWithMarkets');
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
      await advance(5_000);
      expect(h.reads()).toBe(2); // not at once: a read asked for now could not clear the mark
      await advance(1);
      expect(h.reads()).toBe(3); // 5 s on, and it failed
      await advance(5_000);
      expect(h.reads()).toBe(4); // the retry, which failed too: the next is 10 s on
      return h;
    }

    it('does not ask again for a mark that is still there', async () => {
      const h = await failing();
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
      await advance(6_000);
      expect(h.reads()).toBe(4);
      await advance(5_000);
      expect(h.reads()).toBe(5); // only the planned retry
    });

    it('asks again for a mark that went and came back', async () => {
      const h = await failing();
      h.hub.marketChanged(tickerOf('A'), infoWithMarks([]));
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
      await advance(5_100);
      expect(h.reads()).toBe(5); // 5 s after the last read began, not at the retry 10 s out
    });

    it('asks again for a mark after a read applied, which supplied the steps', async () => {
      const h = harness();
      h.subscribe();
      await tick();
      h.books();
      await advance(10_000);
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
      await advance(5_001);
      expect(h.reads()).toBe(3);
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual([]); // the read, asked 5 s on, cleared the mark (the fake hub applies the real cutoff)
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges'])); // the read applied: this is a new mark
      await advance(5_100);
      expect(h.reads()).toBe(4);
    });

    it('asks once more for a mark an earlier read could not clear, and no more after that', async () => {
      const h = harness();
      h.subscribe();
      await tick();
      h.books();
      await advance(10_000);
      expect(h.reads()).toBe(2);
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges'])); // a read is planned 5 s on
      h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: 'flat', feeMultiplierOverride: '1' }); // another comes first, at once
      await advance(1);
      expect(h.reads()).toBe(3);
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual(['price_ranges']); // asked within 5 s of the mark: the hub keeps it
      await advance(5_001);
      expect(h.reads()).toBe(4); // owed, since read 3 could not speak for the mark
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual([]);
      await advance(60_000);
      expect(h.reads()).toBe(4); // nothing more is owed
    });

    it('owes a read after the latest stamp of the mark: two messages 3 s apart leave it past the first read', async () => {
      const h = harness();
      h.subscribe();
      await tick();
      h.books();
      await advance(10_000);
      expect(h.reads()).toBe(2);
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
      await advance(3_000);
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges'])); // the hub stamps it again
      await advance(2_001);
      expect(h.reads()).toBe(3); // 5 s after the first: too soon to clear the second's stamp
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual(['price_ranges']);
      await advance(5_000); // owed 5 s and a millisecond after the second stamp, and no sooner than 5 s after the last read began
      expect(h.reads()).toBe(4);
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual([]);
      await advance(60_000);
      expect(h.reads()).toBe(4);
    });

    it('owes the read after the latest stamp of every market marked, not the earliest', async () => {
      const h = harness();
      h.subscribe();
      await tick();
      h.books();
      await advance(10_000);
      expect(h.reads()).toBe(2);
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
      await advance(2_000);
      h.hub.marketChanged(tickerOf('B'), infoWithMarks(['price_ranges']));
      h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: 'flat', feeMultiplierOverride: '1' }); // a read comes first, at once
      await advance(1);
      expect(h.reads()).toBe(3);
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual(['price_ranges']);
      await advance(4_000); // 6 s after A's stamp, 4 s after B's
      expect(h.reads()).toBe(3);
      await advance(1_500); // past B's 5 s and a millisecond
      expect(h.reads()).toBe(4);
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual([]);
      expect(h.hub.infos.get(tickerOf('B'))?.unreadable).toEqual([]);
      await advance(60_000);
      expect(h.reads()).toBe(4);
    });

    it('owes a read for a mark the hub already held when the market was first watched', async () => {
      const h = harness();
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges'])); // before any watch
      h.subscribe();
      await tick();
      await advance(10_000);
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual([]); // a read made 5 s after the watch cleared it
      expect(h.reads()).toBeGreaterThanOrEqual(3);
      const n = h.reads();
      await advance(60_000);
      expect(h.reads()).toBe(n);
    });

    it('owes nothing more once the read in use was requested exactly 5 s and a millisecond after the mark', async () => {
      const h = harness();
      h.c.state.markets = E1.map(([k, m]) => [k, k === 'A' ? { ...m, price_ranges: [] } : m]); // A's reads never give its steps, so the hub keeps its mark whatever the read
      h.subscribe();
      await tick();
      h.books();
      await advance(10_000);
      expect(h.reads()).toBe(2);
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges']));
      const markedAt = Date.now() - NOW;
      await advance(5_001);
      expect(h.reads()).toBe(3);
      expect(h.readTimes().at(-1)).toBe(markedAt + 5_001); // requested at the instant owed: not before the mark's delay, so nothing is owed again
      expect(h.hub.infos.get(tickerOf('A'))?.unreadable).toEqual(['price_ranges']); // still marked: the field is unreadable, not new
      await advance(60_000);
      expect(h.reads()).toBe(3);
    });

    it('owes nothing for a market whose mark went, though it was stamped a moment ago', async () => {
      const h = harness();
      h.subscribe();
      await tick();
      h.books();
      await advance(10_000);
      expect(h.reads()).toBe(2);
      h.hub.marketChanged(tickerOf('A'), infoWithMarks(['price_ranges'])); // a read is planned 5 s on
      h.hub.marketChanged(tickerOf('A'), infoWithMarks([])); // the mark goes: the stamp stays, the steps are known
      h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: 'flat', feeMultiplierOverride: '1' }); // a read comes first, at once, and the one planned is replaced
      await advance(1);
      expect(h.reads()).toBe(3); // requested well before the stamp's 5 s and a millisecond
      await advance(60_000);
      expect(h.reads()).toBe(3);
    });
  });

  it('applies a live fee update, and reads the event again for it', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.books();
    await advance(10_000);
    expect(h.reads()).toBe(2); // the opening read, and the one after the markets were first watched
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: 'flat', feeMultiplierOverride: '1' });
    await tick();
    expect(h.reads()).toBe(3);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    expect(h.last().arbitrage).toEqual({ kind: 'withheld', reason: 'fee-type-not-supported' });
  });

  it('withholds the flag when a book is not reliable', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.books();
    h.hub.live(tickerOf('A'), { book: liveBook([[1000, 1000]], [[1500, 1000]], { reliable: false }) });
    await tick();
    expect(h.row(tickerOf('A'))).toMatchObject({ book: 'unreliable', yesBid: null, weightOfMoney: null });
    expect(h.last().arbitrage).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });
});

describe('the order-flow columns', () => {
  it('count net taker flow over the last 15 minutes, and say how long the window covers', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const t = tickerOf('B');
    // At 250 ms: a YES taker dated two minutes before it arrived, a NO taker dated by its arrival, and one with no side.
    h.hub.trade(t, { count: 300, takerSide: 'yes', tsMs: Date.now() - 120_000 });
    h.hub.trade(t, { count: 100, takerSide: 'no' });
    h.hub.trade(t, { count: 50, takerSide: null });
    await advance(1000);
    expect(h.row(t)?.netTakerFlow).toBe(200);
    expect(h.last().flowWindowSec).toBe(0);
    // The view is looked at again at least every second: by 13 minutes and 10 seconds the YES trade (by its own time) has left.
    await advance(790_000 - (Date.now() - NOW));
    expect(h.row(t)?.netTakerFlow).toBe(-100);
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(789);
    expect(h.last().flowWindowSec).toBeLessThanOrEqual(790);
    await advance(115_000);
    expect(h.row(t)?.netTakerFlow).toBe(0);
    expect(h.last().flowWindowSec).toBe(900);
  });

  it('weigh the money in the best 5 levels of a live book', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const t = tickerOf('D');
    h.hub.live(t, { book: liveBook([[1000, 300], [900, 100], [800, 100], [700, 100], [600, 100], [500, 5000]], [[1500, 200]]) });
    await tick();
    expect(h.row(t)?.weightOfMoney).toBeCloseTo(700 / 900, 12);
    h.hub.live(t, { book: null });
    await tick();
    expect(h.row(t)?.weightOfMoney).toBeNull();
  });
});

describe('stale answers', () => {
  it('a read that started first but answers after a newer one changes nothing', async () => {
    const h = harness();
    h.c.state.hold = true;
    h.subscribe();
    await settle(); // the opening read is out, asked before F existed
    h.c.state.markets = E1_WITH_F;
    await advance(1000);
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    await advance(4000); // the re-read waits out the 5 s since the last one began
    expect(h.reads()).toBe(2);
    h.c.release('last');
    await tick();
    expect(h.last().markets.map((m) => m.ticker)).toEqual(E1_WITH_F.map(([k]) => tickerOf(k)));
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    const noted = h.hub.noted.length;
    h.c.release('first');
    await tick();
    expect(h.last().markets.map((m) => m.ticker)).toEqual(E1_WITH_F.map(([k]) => tickerOf(k)));
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    expect(h.hub.noted.length).toBe(noted); // not handed to the hub either
    expect(h.hub.log).not.toContain(`release ${tickerOf('F')}`);
  });
});

describe('a market created in the event', () => {
  it('is watched at once and voids the proof at once; the event is read again, and the proof stands once a read lists it', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    await advance(10_000);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    h.c.state.markets = E1_WITH_F;
    h.c.state.hold = true;
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    expect(h.hub.log[h.hub.log.length - 1]).toBe(`subscribe ${tickerOf('F')}`);
    await tick();
    expect(h.reads()).toBe(3);
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'created-not-listed' });
    h.c.release();
    await tick();
    expect(h.last().markets.map((m) => m.ticker)).toContain(tickerOf('F'));
    expect(h.last().coverage).toEqual({ kind: 'proven' });
  });

  it('stays void while no read lists it; a read that may predate it is followed by one more, 5 s on', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    await advance(10_000);
    const at = Date.now() - NOW;
    h.hub.change(EVENT, createdChange(tickerOf('Z')));
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000, at]);
    await advance(60_000);
    expect(h.readTimes()).toEqual([0, 5_000, at, at + 5_000]);
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'created-not-listed' });
  });
});

describe('a created market that could not be watched', () => {
  it('still has the event read again once more, 5 s on, in case the read in use predates it', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    await advance(10_000);
    const at = Date.now() - NOW;
    h.hub.faults.subscribe.add(tickerOf('Z'));
    h.hub.change(EVENT, createdChange(tickerOf('Z')));
    await tick();
    await advance(60_000);
    expect(h.readTimes()).toEqual([0, 5_000, at, at + 5_000]);
  });
});

describe('a session change', () => {
  it('voids the proof while the feed is down, and until a read made 5 s after it came back, which is made', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    h.hub.setFeed('reconnecting');
    await tick();
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'session-changed' });
    await advance(20_000);
    expect(h.reads()).toBe(2); // the opening read, and the one after the markets were first watched
    h.hub.setFeed('live');
    // A read made now (for a fee update that clears nothing) may describe the event as it was before the feed came back.
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    await tick();
    expect(h.reads()).toBe(3);
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'session-changed' });
    await advance(4500);
    expect(h.reads()).toBe(3);
    await advance(501); // 5 s and a millisecond
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000, 20_500, 25_501]);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
  });

  it('a feed that is down when the view opens: proven only once it is up and a read follows', async () => {
    const h = harness({ feed: 'connecting' });
    h.subscribe();
    await tick();
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'session-changed' });
    h.hub.setFeed('live');
    await advance(5000);
    await tick();
    // The read at 5 s (for the first watch) is too early to speak for the session, so one follows, 5 s after it began.
    expect(h.readTimes()).toEqual([0, 5_000]);
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'session-changed' });
    await advance(5_000);
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000, 10_000]);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
  });
});

describe('a feed that comes back', () => {
  it('is followed by a read 5 s on when nothing else asks for one, and the proof stands after it', async () => {
    const h = harness();
    h.subscribe();
    await advance(20_000);
    h.hub.setFeed('reconnecting');
    await advance(1_000);
    h.hub.setFeed('live');
    await advance(10_000);
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000, 26_001]);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
  });
});

describe('a gap in the lifecycle channel', () => {
  it('voids the proof until a read made 5 s after it, which is asked for, and does not restart the trade flow', async () => {
    const h = harness();
    h.subscribe();
    await advance(20_000); // reads at 0 and 5 s
    const t = tickerOf('B');
    h.hub.trade(t, { count: 300, takerSide: 'yes' });
    await tick();
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    expect(h.row(t)?.netTakerFlow).toBe(300);
    const gapAt = Date.now() - NOW;
    h.hub.missLifecycle();
    await tick();
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'session-changed' });
    expect(h.reads()).toBe(2); // a read made now could be 5 s old: it waits
    await advance(4_500);
    expect(h.reads()).toBe(2);
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'session-changed' });
    await advance(501); // 5 s and a millisecond, as for the price steps
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000, gapAt + 5_001]);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
    expect(h.row(t)?.netTakerFlow).toBe(300); // no trade was lost: the count stands
    expect(h.last().flowWindowSec).toBeGreaterThanOrEqual(25);
  });

  it('is not heard after the view ends', async () => {
    const h = harness();
    const end = h.subscribe();
    await tick();
    end();
    expect(h.hub.active().listeners).toBe(0);
    h.hub.missLifecycle();
    await advance(10_000);
    expect(h.reads()).toBe(1);
  });
});

describe('reading again', () => {
  it('every 30 minutes, so the rows never go old', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    await advance(REFRESH_MS + 5_000);
    expect(h.reads()).toBe(3);
    await advance(REFRESH_MS + 60_000);
    // From the request of the last good read: the one after the first watch, at 5 s.
    expect(h.readTimes()).toEqual([0, 5_000, 5_000 + REFRESH_MS, 5_000 + 2 * REFRESH_MS]);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
  });

  it('a first read that fails shows `failed`, and is tried again after 5 s, doubling to 60 s, until one succeeds', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.subscribe();
    await tick();
    expect(h.last()).toMatchObject({ state: 'failed', markets: [] });
    expect(h.last().coverage).toEqual({ kind: 'not-proven', reason: 'no-fresh-event-read' });
    await advance(195_000);
    expect(h.readTimes()).toEqual([0, 5_000, 15_000, 35_000, 75_000, 135_000, 195_000]);
    expect(h.last().state).toBe('failed');
    h.c.state.fail.delete('eventWithMarkets');
    await advance(60_000);
    await tick();
    expect(h.last().state).toBe('ready');
    expect(h.last().markets).toHaveLength(TICKERS.length);
  });

  it('a read whose series fails shows its rows, knows no fee or proof, and is tried again after the pause', async () => {
    const h = harness();
    h.c.state.fail.add('series');
    h.subscribe();
    await tick();
    expect(h.last()).toMatchObject({ state: 'ready', coverage: { kind: 'not-proven', reason: 'event-or-series-unknown' } });
    expect(h.last().markets).toHaveLength(TICKERS.length);
    h.c.state.fail.delete('series');
    await advance(5_000);
    await tick();
    expect(h.readTimes()).toEqual([0, 5_000]);
    expect(h.last().coverage).toEqual({ kind: 'proven' });
  });

  it('a re-read that fails keeps the last good data, and is tried again', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    await advance(5_000);
    h.c.state.fail.add('eventWithMarkets');
    await advance(REFRESH_MS + 5_000);
    expect(h.readTimes()).toEqual([0, 5_000, 5_000 + REFRESH_MS, 10_000 + REFRESH_MS]);
    expect(h.last()).toMatchObject({ state: 'ready', readAt: NOW / 1000 + 5 });
    expect(h.last().markets).toHaveLength(TICKERS.length);
  });
});

describe('the past results', () => {
  it('are read once per series, at background priority, shared with the snapshots, and again with the next applied read after a failure', async () => {
    const h = harness();
    const end = h.subscribe();
    await tick();
    expect(h.c.calls.filter((x) => x.method === 'markets').map((x) => x.priority)).toEqual([Priority.Background]);
    expect([(await h.service.pastResultsFor(SERIES).result)?.seriesTicker, h.c.count('markets')]).toEqual([SERIES, 1]); // the snapshots' ask shares it
    end();
    h.subscribe();
    await tick();
    expect(h.c.count('markets')).toBe(1);

    const f = harness();
    f.c.state.fail.add('markets');
    f.subscribe();
    await tick();
    expect(f.last().coverage).toEqual({ kind: 'not-proven', reason: 'past-results' });
    f.c.state.fail.delete('markets');
    await advance(5_000); // the event's next read applies, with no new view of the series
    expect(f.c.count('markets')).toBe(2);
    expect(f.last().coverage).toEqual({ kind: 'proven' });
    await advance(REFRESH_MS + 5_000); // another applied read of the event, which would ask again if the results were not held
    expect(f.c.count('eventWithMarkets')).toBeGreaterThanOrEqual(3);
    expect(f.c.count('markets')).toBe(2); // held now: no more asks
  });
});

describe('pushes', () => {
  it('sends a push that failed again at a later tick, though the view has not changed since', async () => {
    const h = harness();
    const got: EventLiveView[] = [];
    let failing = false;
    h.service.subscribe(9, { eventTicker: EVENT, record: false }, (m) => {
      if (m.type !== 'event-live') return;
      if (failing) throw new Error('the channel failed');
      got.push(m.view);
    });
    await tick();
    h.books();
    await advance(901_000); // the flow window has stopped growing: the view only changes when something does
    failing = true;
    h.hub.live(tickerOf('A'), { book: liveBook([[1100, 1000]], [[1500, 1000]]) });
    await advance(2_000);
    expect(h.service.pushFailures).toBeGreaterThanOrEqual(1);
    failing = false;
    await advance(3_000);
    expect(got.at(-1)?.markets.find((m) => m.ticker === tickerOf('A'))?.yesBid).toBe(1100);
  });

  it('does not watch the markets again for each subscription that ends when all end at once', async () => {
    const h = harness();
    h.subscribe(true, 7);
    h.subscribe(false, 8);
    await tick();
    const subscribed = () => h.hub.log.filter((l) => l.startsWith('subscribe')).length;
    const before = subscribed();
    h.service.stop();
    expect(subscribed()).toBe(before); // closing 7 first would have dropped the record flag and watched every market again
    expect(h.hub.active().subs).toBe(0);
  });

  it('watches the markets again for a changed record flag after an ending that threw part-way through closing all', async () => {
    const h = harness();
    h.subscribe(true, 7);
    h.subscribe(false, 8);
    const end9 = h.subscribe(false, 9);
    await tick();
    const shared = (h.service as unknown as { events: Map<string, { leave: (sub: unknown) => void }> }).events.get(EVENT)!;
    const leave = shared.leave.bind(shared);
    let throwOnce = true;
    shared.leave = (sub) => {
      leave(sub);
      if (throwOnce) {
        throwOnce = false;
        throw new Error('a leave failed');
      }
    };
    expect(() => h.service.stop()).toThrow(); // the first subscription (the one recording) left, then the ending stopped
    const subscribed = () => h.hub.log.filter((l) => l.startsWith('subscribe')).length;
    const before = subscribed();
    end9(); // two left of three: the record flag changed, so every market is watched again
    expect(subscribed()).toBe(before + TICKERS.length);
  });

  it('go at most once an interval, carry the latest state, and only when the view changed', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.books();
    await advance(901_000); // the flow window has stopped growing
    const n = h.pushes.length;
    for (let i = 0; i < 10; i++) h.hub.live(tickerOf('A'), { book: liveBook([[1000 + i * 10, 1000]], [[1500, 1000]]) });
    await tick();
    expect(h.pushes.length).toBe(n + 1);
    expect(h.row(tickerOf('A'))?.yesBid).toBe(1090);
    h.hub.live(tickerOf('A'), { book: liveBook([[1090, 1000]], [[1500, 1000]]) }); // the same as held
    await advance(5000);
    expect(h.pushes.length).toBe(n + 1);
  });
});

describe('the end', () => {
  it('after unsubscribing nothing pushes, reads or subscribes, even for a read that answers late; every hold and timer is released', async () => {
    const h = harness();
    const end = h.subscribe();
    await tick();
    h.books();
    await advance(10_000);
    h.c.state.hold = true;
    h.c.state.markets = E1_WITH_F;
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    await tick();
    expect(h.c.held()).toBe(1);
    end();
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
    expect(vi.getTimerCount()).toBe(0);
    const pushes = h.pushes.length;
    const log = h.hub.log.length;
    const reads = h.reads();
    h.c.release();
    await advance(2 * REFRESH_MS);
    expect(h.pushes.length).toBe(pushes);
    expect(h.hub.log.length).toBe(log);
    expect(h.reads()).toBe(reads);
  });

  it('a failed read retries no more after the end', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    const end = h.subscribe();
    await tick();
    end();
    expect(vi.getTimerCount()).toBe(0); // the retry planned after the failure is cancelled, not just ignored when it fires
    await advance(10 * 60_000);
    expect(h.reads()).toBe(1);
  });

  it('stop ends every subscription, and a subscription after it pushes nothing', async () => {
    const h = harness();
    h.subscribe();
    h.service.subscribe(8, { eventTicker: EVENT, record: false }, () => undefined);
    await tick();
    h.service.stop();
    expect(h.hub.active()).toEqual({ subs: 0, listeners: 0 });
    expect(vi.getTimerCount()).toBe(0);
    const n = h.pushes.length;
    h.subscribe();
    await advance(1000);
    expect(h.pushes.length).toBe(n);
  });
});

describe('a created market, watched once', () => {
  it("is subscribed once, with the subscription's record flag, and stays so when a read lists it", async () => {
    const h = harness();
    h.subscribe(true);
    await tick();
    await advance(10_000);
    h.c.state.markets = E1_WITH_F;
    h.hub.change(EVENT, createdChange(tickerOf('F')));
    const f = tickerOf('F');
    expect([...h.hub.subs.values()].filter((s) => s.spec.ticker === f)).toHaveLength(1);
    expect([...h.hub.subs.values()].find((s) => s.spec.ticker === f)?.spec.record).toBe(true);
    await tick();
    expect(h.last().markets.map((m) => m.ticker)).toContain(f); // a read has listed it
    await advance(10_000);
    expect(h.hub.log.filter((l) => l === `subscribe ${f}`)).toHaveLength(1);
    expect([...h.hub.subs.values()].filter((s) => s.spec.ticker === f)).toHaveLength(1);
  });
});

describe('what the hub pushes for a market', () => {
  it('is ignored from a hold that was released, even after the market is watched again', async () => {
    const h = harness();
    h.c.state.markets = E1_WITH_F;
    h.subscribe();
    await advance(6_000);
    const f = tickerOf('F');
    h.c.state.markets = E1; // F is gone from the read
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    await advance(6_000);
    expect(h.hub.log).toContain(`release ${f}`);
    h.c.state.markets = E1_WITH_F; // and is back
    h.hub.change(EVENT, { kind: 'fee-update', feeTypeOverride: null, feeMultiplierOverride: null });
    await advance(6_000);
    expect(h.row(f)).toMatchObject({ book: 'waiting', yesBid: null });
    h.hub.liveLate(f, { book: liveBook([[1000, 1000]], [[1500, 1000]]) }); // through the first, released, subscription
    await tick();
    expect(h.row(f)).toMatchObject({ book: 'waiting', yesBid: null });
    h.hub.live(f, { book: liveBook([[1000, 1000]], [[1500, 1000]]) });
    await tick();
    expect(h.row(f)).toMatchObject({ book: 'live', yesBid: 1000 });
  });

  it('adds up, a push that carries only a quote or only a status leaving the book as it was', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const a = tickerOf('A');
    h.hub.live(a, { book: liveBook([[1000, 1000]], [[1500, 1000]]) });
    const quote: LiveQuote = { last: 1200, yesBid: 1000, yesAsk: 1500, volume: 321, openInterest: 654, ts: 1 };
    h.hub.live(a, { quote });
    await tick();
    expect(h.row(a)).toMatchObject({ yesBid: 1000, yesAsk: 1500, book: 'live', last: 1200, volume: 321, openInterest: 654 });
    h.hub.live(a, { marketStatus: { status: 'inactive', result: null } });
    await tick();
    expect(h.row(a)).toMatchObject({ status: 'inactive', yesBid: 1000, last: 1200, volume: 321 });
  });
});

describe('a market that is not active on both the feed and the read', () => {
  const withStatus = (status: string): typeof E1 => E1.map(([k, m]): (typeof E1)[number] => [k, k === 'C' ? { ...m, status } : m]);

  it('is not priced when the read says it is closed, though the feed says active; the grid shows the live status', async () => {
    const h = harness();
    h.c.state.markets = withStatus('closed');
    h.subscribe();
    await tick();
    h.books();
    h.hub.live(tickerOf('C'), { marketStatus: { status: 'active', result: null } });
    await tick();
    expect(h.row(tickerOf('C'))).toMatchObject({ status: 'active', yesBid: 1000 });
    expect(h.last().arbitrage).toEqual({ kind: 'withheld', reason: 'price-unusable' });
    expect(h.last()).toMatchObject({ bidSum: null, askSum: null });
  });

  it('is not priced when the feed says it is not active, though the read says active', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.books();
    await tick();
    expect(h.last().arbitrage.kind).toBe('value');
    h.hub.live(tickerOf('C'), { marketStatus: { status: 'inactive', result: null } });
    await tick();
    expect(h.row(tickerOf('C'))?.status).toBe('inactive');
    expect(h.last().arbitrage).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });
});
