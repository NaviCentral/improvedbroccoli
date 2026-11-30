import { describe, expect, it, vi } from 'vitest';
import { LiveHub, type LiveMarketInfo, type MarketSchedule } from './hub';
import { NOW, harness, lifecycle, type Live, useFakeClock } from './hub-test-support';

useFakeClock();

describe('open and close times from lifecycle messages give way to a fresh read', () => {
  const T = Math.floor(NOW / 1000);
  const schedule = (over: Partial<MarketSchedule> = {}): MarketSchedule => ({ eventTicker: 'E1', status: 'active', openTs: T - 3600, closeTs: T + 3600, ...over });
  const times = (hub: LiveHub) => {
    const i = hub.marketInfo('M1');
    return i && { openTs: i.openTs, closeTs: i.closeTs };
  };

  it("drops the times of a message from before a fresh read's request, keeps those after it, and tells the listeners", () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: 100, closeTs: 200 }));
    clock += 10_000;
    const asked = clock;
    clock += 1_000;
    hub.onData(lifecycle('close_date_updated', { closeTs: 300 })); // while the read is in flight
    const seen: LiveMarketInfo[] = [];
    hub.onMarketChange('M1', (i) => seen.push(i));
    hub.noteFreshRead('M1', [], asked);
    expect(times(hub)).toEqual({ openTs: null, closeTs: 300 }); // the open was old; the later close may not be in the reply
    expect(seen).toHaveLength(1);
    hub.noteFreshRead('M1', [], clock + 5_001);
    expect(times(hub)).toEqual({ openTs: null, closeTs: null });
    hub.noteFreshRead('M1', [], clock + 10_000); // nothing left: no news
    expect(seen).toHaveLength(2);
  });

  it('keeps a time a message that left it out did not change, with its age', () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: 100, closeTs: 200 }));
    clock += 10_000;
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: null, closeTs: 250 })); // no open this time: the held one stays, as old as it was
    clock += 10_000;
    hub.noteFreshRead('M1', [], clock - 7_000); // cutoff between the two messages
    expect(times(hub)).toEqual({ openTs: null, closeTs: 250 });
  });

  it("lets the catalog's close show after a fresh read dropped a message's and gave none of its own (the old behaviour, kept when no time is passed)", async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 60 }) });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 3600 })); // later than the catalog's
    await vi.advanceTimersByTimeAsync(10_000);
    hub.noteFreshRead('M1', [], Date.now());
    expect(times(hub)).toEqual({ openTs: null, closeTs: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus).toEqual({ status: 'closed', result: null });
  });

  it("holds the fresh read's own close in place of the message's it dropped: a close moved later and confirmed is not derived closed at the old catalog time", async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 60 }) });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 3600 })); // later than the catalog's
    await vi.advanceTimersByTimeAsync(10_000);
    hub.noteFreshRead('M1', [], Date.now(), { openTs: T - 3600, closeTs: T + 3600 });
    expect(times(hub)).toEqual({ openTs: T - 3600, closeTs: T + 3600 }); // the open was never a message's, and is held all the same
    await vi.advanceTimersByTimeAsync(120_000); // well past the catalog's close
    expect([...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus?.status).not.toBe('closed');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect([...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus).toEqual({ status: 'closed', result: null });
  });

  it("follows a fresh read that moved the close earlier than the message said", async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 3600 }));
    await vi.advanceTimersByTimeAsync(10_000);
    hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T + 30 });
    expect(times(hub)).toEqual({ openTs: null, closeTs: T + 30 });
    await vi.advanceTimersByTimeAsync(25_000);
    expect([...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus).toEqual({ status: 'closed', result: null });
  });

  it("stamps the read's time at its cutoff: a later message wins over it, and a later read replaces it", () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: 100, closeTs: 200 }));
    clock += 10_000;
    hub.noteFreshRead('M1', [], clock, { openTs: 150, closeTs: 250 });
    expect(times(hub)).toEqual({ openTs: 150, closeTs: 250 });
    clock += 1_000;
    hub.onData(lifecycle('close_date_updated', { closeTs: 300 })); // after the read's cutoff
    hub.noteFreshRead('M1', [], clock - 3_000, { openTs: 160, closeTs: 260 }); // an older request: its cutoff is before the first read's stamp and the message's
    expect(times(hub)).toEqual({ openTs: 150, closeTs: 300 });
    clock += 20_000;
    hub.noteFreshRead('M1', [], clock, { openTs: 170, closeTs: 270 }); // a later read
    expect(times(hub)).toEqual({ openTs: 170, closeTs: 270 });
  });

  it("stamps the read's time at its cutoff, not at its request time or at now: a read asked 2 s later, whose cutoff falls between the first read's cutoff and its request, replaces it", () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: 100, closeTs: 200 }));
    clock += 10_000;
    const asked = clock;
    hub.noteFreshRead('M1', [], asked, { openTs: 150, closeTs: 250 }); // held, stamped at asked - 5 s
    expect(times(hub)).toEqual({ openTs: 150, closeTs: 250 });
    clock += 2_000;
    hub.noteFreshRead('M1', [], asked + 2_000, { openTs: 160, closeTs: 260 }); // cutoff asked - 3 s: later than the stamp, earlier than the first request
    expect(times(hub)).toEqual({ openTs: 160, closeTs: 260 });
  });

  it("clears a time a message held when the fresh read, asked more than 5 s later, gives it as null, and the schedule falls back to the catalog's", async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ openTs: null, closeTs: T + 60 }) });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: T - 100, closeTs: T + 3600 })); // later than the catalog's
    await vi.advanceTimersByTimeAsync(10_000);
    hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: null }); // the read has no times: the held ones are older than its cutoff
    expect(times(hub)).toEqual({ openTs: null, closeTs: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus).toEqual({ status: 'closed', result: null });
  });

  describe("a fresh read's times for a market no message gave one", () => {
    const lastStatus = (pushes: Live[]) => [...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus;

    it("holds the read's times and schedules by them, not by the catalog's older copy", async () => {
      const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
      subscribe(1, { bars: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(times(hub)).toBeUndefined();
      hub.noteFreshRead('M1', [], Date.now(), { openTs: T - 100, closeTs: T + 30 }); // the close was moved earlier since the catalog was read
      expect(times(hub)).toEqual({ openTs: T - 100, closeTs: T + 30 });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(lastStatus(pushes)).toBeNull(); // not yet
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lastStatus(pushes)).toEqual({ status: 'closed', result: null }); // at the read's time, an hour before the catalog's

      const later = harness({ scheduleOf: async () => schedule({ closeTs: T + 60 }) });
      later.subscribe(1, { bars: false });
      await vi.advanceTimersByTimeAsync(0);
      later.hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T + 3600 }); // moved later: the catalog's minute is no longer the close
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lastStatus(later.pushes)?.status).not.toBe('closed');
    });

    it('tells nothing, and holds nothing, for a market nobody shows or a read whose times are the ones held', () => {
      const { hub, subscribe } = harness();
      hub.noteFreshRead('M1', [], Date.now(), { openTs: 100, closeTs: 200 }); // not shown: nothing is kept that would never be cleaned up
      expect(times(hub)).toBeUndefined();
      subscribe(1, { bars: false });
      const seen: LiveMarketInfo[] = [];
      hub.onMarketChange('M1', (i) => seen.push(i));
      hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: null }); // a read with no times says nothing
      expect(times(hub)).toBeUndefined();
      hub.noteFreshRead('M1', [], Date.now(), { openTs: 100, closeTs: 200 });
      expect(seen).toHaveLength(1);
      vi.advanceTimersByTime(10_000);
      hub.noteFreshRead('M1', [], Date.now(), { openTs: 100, closeTs: 200 }); // the same again: no news
      expect(seen).toHaveLength(1);
    });

    it('lets a message that came after the cutoff of a read win, and the schedule follows it', async () => {
      const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
      subscribe(1, { bars: false });
      await vi.advanceTimersByTimeAsync(0);
      hub.onData(lifecycle('close_date_updated', { closeTs: T + 3000 }));
      hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T + 30 }); // asked as the message came: the reply may not carry it
      expect(times(hub)).toEqual({ openTs: null, closeTs: T + 3000 });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lastStatus(pushes)).toBeNull();
    });

    it('closes the market at once when a read moves the close into the past, over a status Kalshi set too, as a message does', async () => {
      const open = async () => {
        const h = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
        h.subscribe(1, { bars: false });
        await vi.advanceTimersByTimeAsync(0);
        return h;
      };
      const a = await open();
      a.hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T - 1 });
      await vi.advanceTimersByTimeAsync(250);
      expect(lastStatus(a.pushes)).toEqual({ status: 'closed', result: null });
      await vi.advanceTimersByTimeAsync(10_000);
      a.hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T + 7200 }); // moved later again: Kalshi never said closed
      await vi.advanceTimersByTimeAsync(250);
      expect(lastStatus(a.pushes)).toEqual({ status: 'active', result: null });

      const b = await open(); // the same with a message's close held first
      b.hub.onData(lifecycle('close_date_updated', { closeTs: T + 3600 }));
      await vi.advanceTimersByTimeAsync(10_000);
      b.hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T - 1 });
      await vi.advanceTimersByTimeAsync(250);
      expect(lastStatus(b.pushes)).toEqual({ status: 'closed', result: null });

      const own = await open();
      own.hub.onData(lifecycle('activated', { isDeactivated: false })); // Kalshi's own word
      await vi.advanceTimersByTimeAsync(250);
      own.hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T - 1 });
      await vi.advanceTimersByTimeAsync(250);
      expect(lastStatus(own.pushes)).toEqual({ status: 'closed', result: null }); // after a missed message the read is the only thing that sees the close
      expect(times(own.hub)).toEqual({ openTs: null, closeTs: T - 1 });
      await vi.advanceTimersByTimeAsync(10_000);
      own.hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T + 7200 }); // moved later again: the `closed` was the hub's, so it goes back
      await vi.advanceTimersByTimeAsync(250);
      expect(lastStatus(own.pushes)).toEqual({ status: 'active', result: null });
    });

    it('a read never overwrites a status Kalshi set that is past `active`, whichever way the close moves', async () => {
      const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
      subscribe(1, { bars: false });
      await vi.advanceTimersByTimeAsync(0);
      hub.onData(lifecycle('determined', { result: 'yes' })); // Kalshi's own word
      await vi.advanceTimersByTimeAsync(250);
      hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T - 1 });
      await vi.advanceTimersByTimeAsync(250);
      expect(lastStatus(pushes)).toEqual({ status: 'determined', result: 'yes' });
      await vi.advanceTimersByTimeAsync(10_000);
      hub.noteFreshRead('M1', [], Date.now(), { openTs: null, closeTs: T + 7200 });
      await vi.advanceTimersByTimeAsync(250);
      expect(lastStatus(pushes)).toEqual({ status: 'determined', result: 'yes' });
    });

    it("holds a read's times for a market whose last page left (within the grace) and drops them, with its marks and arrival stamps, when the grace ends", async () => {
      const { hub, subscribe } = harness({ scheduleOf: async () => schedule() });
      const leave = subscribe(1, { bars: false });
      await vi.advanceTimersByTimeAsync(0);
      leave(); // the last page: the market lingers
      const asked = Date.now() + 10_000; // asked 10 s ahead: its cutoff is 5 s ahead
      hub.noteFreshRead('M1', [], asked, { openTs: T - 50, closeTs: T + 500 });
      expect(times(hub)).toEqual({ openTs: T - 50, closeTs: T + 500 }); // lingering counts as shown
      hub.onData(lifecycle('metadata_updated', { strikes: { strikeType: null, floorStrike: null, capStrike: null, customStrike: null }, unreadable: ['floor_strike'] }));
      expect(hub.marketInfo('M1')?.unreadable).toEqual(['floor_strike']);
      await vi.advanceTimersByTimeAsync(31_000); // the grace ends
      expect(hub.marketInfo('M1')).toBeUndefined();
      subscribe(2, { bars: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(hub.marketInfo('M1')).toBeUndefined(); // nothing came back with the page
      hub.noteFreshRead('M1', [], asked - 3_000, { openTs: null, closeTs: T + 900 }); // its cutoff is older than the dropped stamp: it would be kept out if the stamp were still held
      expect(times(hub)).toEqual({ openTs: null, closeTs: T + 900 });
      expect(hub.marketInfo('M1')?.unreadable).toEqual([]);
    });
  });

  it('drops no message time at the lookup of a first subscription, though the message came more than 5 s before it was asked (only a refresh speaks for its answer)', async () => {
    let asked: { refresh?: boolean }[] = [];
    const { hub, subscribe } = harness({ scheduleOf: async (_t, o) => (asked.push(o), schedule({ openTs: T - 3600, closeTs: T + 3600 })) });
    subscribe(1, { bars: false })(); // a page that goes away: the market lingers, and its messages are kept
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: T - 20, closeTs: T + 900 }));
    await vi.advanceTimersByTimeAsync(10_000); // the lookup below is asked well over 5 s after the message
    asked = [];
    subscribe(2, { bars: false }); // back inside the grace: a first lookup of the schedule, not a refresh
    await vi.advanceTimersByTimeAsync(0);
    expect(asked[0]).toEqual({ refresh: false });
    expect(times(hub)).toEqual({ openTs: T - 20, closeTs: T + 900 });
  });

  it('drops an old message time when the catalog is read again (a reconnect or wake), and keeps one that came after it was asked for', async () => {
    let answer!: (s: MarketSchedule) => void;
    let reads = 0;
    const { hub, subscribe } = harness({ scheduleOf: () => (reads++ === 0 ? Promise.resolve(schedule()) : new Promise((r) => (answer = r))) });
    subscribe(1, { bars: false });
    await vi.advanceTimersByTimeAsync(0);
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 600 }));
    hub.onData(lifecycle('created', { eventTicker: 'E1', openTs: T - 10, closeTs: T + 600 }));
    await vi.advanceTimersByTimeAsync(20_000);
    hub.refreshAll(); // asked for now
    await vi.advanceTimersByTimeAsync(1_000);
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 900 })); // while the read is out
    answer(schedule({ openTs: T - 3600, closeTs: T + 3600 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(times(hub)).toEqual({ openTs: null, closeTs: T + 900 });
  });

  it('drops them all when the re-read is asked for after them, and the catalog answers the schedule', async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
    subscribe(1, { bars: false });
    await vi.advanceTimersByTimeAsync(0);
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 30 })); // an old message: the market would close in 30 s
    await vi.advanceTimersByTimeAsync(3_000);
    hub.refreshAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(times(hub)).toMatchObject({ closeTs: T + 30 }); // asked within 5 s of the message: it may not be in the reply
    await vi.advanceTimersByTimeAsync(5_000);
    hub.refreshAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(times(hub)).toMatchObject({ closeTs: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus ?? null).toBeNull(); // not closed: the catalog says an hour
  });
});
