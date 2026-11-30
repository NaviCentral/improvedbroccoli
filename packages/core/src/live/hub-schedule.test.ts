import { describe, expect, it, vi } from 'vitest';
import type { MarketSchedule } from './hub';
import { NOW, harness, lifecycle, type Live, useFakeClock } from './hub-test-support';

useFakeClock();

describe('the scheduled open and close (Kalshi sends no message for either)', () => {
  const T = Math.floor(NOW / 1000);
  const schedule = (over: Partial<MarketSchedule> = {}): MarketSchedule => ({ eventTicker: 'E1', status: 'active', openTs: T - 3600, closeTs: T + 300, ...over });
  const statusAfter = async (ms: number, pushes: Live[]) => {
    await vi.advanceTimersByTimeAsync(ms);
    return [...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus;
  };

  it('asks the catalog once per market, and watches its event while the market has subscriptions', async () => {
    const asked: string[] = [];
    const { events, subscribe } = harness({ scheduleOf: async (t) => (asked.push(t), schedule()) });
    const a = subscribe(1);
    const b = subscribe(2, { periodMinutes: 60 }); // a second panel on the same market
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(['M1']);
    expect(events).toEqual([{ eventTicker: 'E1', released: false }]);
    a();
    expect(events[0]!.released).toBe(false); // the other panel still shows it
    b();
    expect(events[0]!.released).toBe(true);
  });

  it('pushes "active" at the open of a market that has not opened yet', async () => {
    const { pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status: 'initialized', openTs: T + 120, closeTs: T + 3600 }) });
    subscribe();
    expect(await statusAfter(250, pushes)).toBeNull(); // nothing to say yet: the page shows the catalog's status
    expect(await statusAfter(119_000, pushes)).toBeNull();
    expect(await statusAfter(1_000, pushes)).toEqual({ status: 'active', result: null });
  });

  it('pushes "closed" at the close of a market that is open, and at once when the catalog\'s close has already passed', async () => {
    const { pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 300 }) });
    subscribe();
    expect(await statusAfter(299_000, pushes)).toBeNull();
    expect(await statusAfter(1_250, pushes)).toEqual({ status: 'closed', result: null });

    const late = harness({ scheduleOf: async () => schedule({ closeTs: T - 10 }) });
    late.subscribe();
    expect(await statusAfter(250, late.pushes)).toEqual({ status: 'closed', result: null });
  });

  it('opens and then closes a market whose open and close have both passed since the catalog saw it', async () => {
    const { pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status: 'initialized', openTs: T - 600, closeTs: T - 60 }) });
    subscribe();
    expect(await statusAfter(250, pushes)).toEqual({ status: 'closed', result: null });
  });

  it('moves the close when Kalshi moves it, later or earlier, and closes at once for a close moved to the past', async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 300 }) });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 600 }));
    expect(await statusAfter(400_000, pushes)).toBeNull(); // past the old close: still open
    expect(await statusAfter(200_250, pushes)).toEqual({ status: 'closed', result: null });

    const earlier = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
    earlier.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    earlier.hub.onData(lifecycle('close_date_updated', { closeTs: Math.floor(Date.now() / 1000) + 60 })); // a minute from now
    expect(await statusAfter(59_000, earlier.pushes)).toBeNull();
    expect(await statusAfter(1_250, earlier.pushes)).toEqual({ status: 'closed', result: null });

    const now = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
    now.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    now.hub.onData(lifecycle('close_date_updated', { closeTs: Math.floor(Date.now() / 1000) - 1 })); // closed early, now
    expect(await statusAfter(250, now.pushes)).toEqual({ status: 'closed', result: null });
  });

  it('does not reopen a market the catalog says is closed for a later close alone: Kalshi\'s "activated" does, and the new close then closes it', async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status: 'closed', closeTs: T - 60 }) });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    const later = Math.floor(Date.now() / 1000) + 600;
    hub.onData(lifecycle('close_date_updated', { closeTs: later }));
    expect(await statusAfter(250, pushes)).toBeNull(); // Kalshi's closed stands
    hub.onData(lifecycle('activated', { isDeactivated: false }));
    expect(await statusAfter(250, pushes)).toEqual({ status: 'active', result: null });
    expect(await statusAfter(600_000, pushes)).toEqual({ status: 'closed', result: null });
  });

  it('lets lifecycle messages win: a paused, determined or settled market is not touched by a timer', async () => {
    for (const [event, result, status] of [['deactivated', null, 'inactive'], ['determined', 'yes', 'determined'], ['settled', null, 'finalized']] as const) {
      const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 300 }) });
      subscribe();
      await vi.advanceTimersByTimeAsync(0);
      hub.onData(lifecycle(event, { result }));
      expect(await statusAfter(400_000, pushes)).toMatchObject({ status });
      hub.onData(lifecycle('close_date_updated', { closeTs: T + 60 })); // a close that has passed: still not closed over it
      expect(await statusAfter(250, pushes)).toMatchObject({ status });
      vi.setSystemTime(NOW);
    }
  });

  it('leaves a status the catalog gives other than "initialized" or "active" alone, whatever the times', async () => {
    for (const status of ['inactive', 'closed']) {
      const { pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status, openTs: T - 600, closeTs: T - 60 }) });
      subscribe();
      expect(await statusAfter(250, pushes)).toBeNull(); // nothing pushed: the page keeps the catalog's word
    }
    for (const status of ['determined', 'finalized', 'settled']) {
      const { pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status, result: 'yes', openTs: T - 600, closeTs: T - 60 }) });
      subscribe();
      expect(await statusAfter(250, pushes)).toEqual({ status, result: 'yes' }); // a settled market is shown as it is, never as closed
    }
  });

  it('does not override Kalshi\'s "activated" with a close that looks past (the close_date_updated may come after it)', async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status: 'closed', closeTs: T - 60 }) });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    hub.onData(lifecycle('activated'));
    expect(await statusAfter(120_000, pushes)).toEqual({ status: 'active', result: null });
    hub.onData(lifecycle('close_date_updated', { closeTs: Math.floor(Date.now() / 1000) + 30 }));
    expect(await statusAfter(30_250, pushes)).toEqual({ status: 'closed', result: null });
  });

  it('waits for a close weeks away without spinning (one timer cannot wait that long), and catches up after a sleep', async () => {
    let offset = 0;
    let reads = 0;
    const { pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 30 * 86_400 }), now: () => (reads++, Date.now() + offset) });
    subscribe(1, { bars: false });
    expect(await statusAfter(120_000, pushes)).toBeNull();
    expect(reads).toBeLessThan(10); // it looked again about once a minute, not in a loop
    offset = 30 * 86_400_000; // the PC slept through the close: its clock moved on, the timers did not
    expect(await statusAfter(60_250, pushes)).toEqual({ status: 'closed', result: null });
  });

  it('leaves no timer behind for a market without subscriptions, nor after stop, and ignores a catalog answer that comes too late', async () => {
    const { hub, events, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
    const stop = subscribe(1, { bars: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(2); // the push timer and the close
    stop();
    expect(vi.getTimerCount()).toBe(1); // only the drop of the held state after the grace
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(events.every((e) => e.released)).toBe(true);

    let answer!: (s: MarketSchedule) => void;
    const slow = harness({ scheduleOf: () => new Promise((r) => (answer = r)) });
    slow.subscribe(1, { bars: false })();
    answer(schedule());
    await vi.advanceTimersByTimeAsync(0);
    expect(slow.events).toEqual([]); // the market's subscriptions had ended: its event is not watched
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(0);

    const s2 = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
    s2.subscribe(1);
    await vi.advanceTimersByTimeAsync(0);
    s2.hub.stop();
    hub.stop();
    slow.hub.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(s2.events.every((e) => e.released)).toBe(true);
  });

  it('carries on with lifecycle messages alone when the catalog does not know the market or cannot answer', async () => {
    const { hub, pushes, events, subscribe } = harness({ scheduleOf: async () => Promise.reject(new Error('down')) });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.scheduleFailures).toBe(1);
    expect(events).toEqual([]);
    hub.onData(lifecycle('activated'));
    hub.onData(lifecycle('close_date_updated', { closeTs: T + 60 }));
    expect(await statusAfter(60_250, pushes)).toEqual({ status: 'closed', result: null });
  });
});

describe('derived statuses give way to Kalshi\'s', () => {
  const T = Math.floor(NOW / 1000);
  const schedule = (over: Partial<MarketSchedule> = {}): MarketSchedule => ({ eventTicker: 'E1', status: 'active', openTs: T - 3600, closeTs: T + 300, ...over });
  const statusAfter = async (ms: number, pushes: Live[]) => {
    await vi.advanceTimersByTimeAsync(ms);
    return [...pushes].reverse().find((p) => 'marketStatus' in p)?.marketStatus;
  };
  /** Every status pushed, in order. */
  const statusesPushed = (pushes: Live[]) => pushes.filter((p) => 'marketStatus' in p).map((p) => p.marketStatus?.status ?? null);

  it('lets a lifecycle status that arrives while the lookup is in flight beat the late catalog answer', async () => {
    let answer!: (s: MarketSchedule) => void;
    const { hub, pushes, subscribe } = harness({ scheduleOf: () => new Promise((r) => (answer = r)) });
    subscribe();
    hub.onData(lifecycle('deactivated'));
    answer(schedule({ closeTs: T - 10 })); // the catalog's copy: open, and past its close
    expect(await statusAfter(250, pushes)).toEqual({ status: 'inactive', result: null });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(statusesPushed(pushes).at(-1)).toBe('inactive');
  });

  it('keeps a market\'s status for a page that comes back inside the grace, and asks the catalog again', async () => {
    const asked: unknown[] = [];
    const { pushes, subscribe } = harness({ scheduleOf: async (_t, o) => (asked.push(o.refresh), schedule({ closeTs: T - 10 })) });
    const first = subscribe(1);
    expect(await statusAfter(250, pushes)).toEqual({ status: 'closed', result: null });
    first();
    await vi.advanceTimersByTimeAsync(10_000);
    pushes.length = 0;
    subscribe(2);
    expect(await statusAfter(250, pushes)).toEqual({ status: 'closed', result: null }); // in its first push
    expect(asked.length).toBeGreaterThanOrEqual(2);
  });

  it('does nothing when it is stopped while a lookup is in flight, and leaves no timer', async () => {
    let answer!: (s: MarketSchedule) => void;
    const { hub, events, subscribe } = harness({ scheduleOf: () => new Promise((r) => (answer = r)) });
    subscribe(1, { bars: false });
    hub.stop();
    answer(schedule());
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    const failing = harness({ scheduleOf: () => Promise.reject(new Error('down')) });
    failing.subscribe(1, { bars: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0); // the retry
    failing.hub.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads a change that is already due again from Kalshi first, and derives from that answer: a market that settled while improvedbroccoli was closed never shows as closed', async () => {
    const asked: (boolean | undefined)[] = [];
    const { pushes, subscribe } = harness({
      scheduleOf: async (_t, o) => (asked.push(o.refresh), o.refresh ? schedule({ status: 'determined', result: 'yes', closeTs: T - 10 }) : schedule({ status: 'active', closeTs: T - 10 })),
    });
    subscribe();
    expect(await statusAfter(250, pushes)).toEqual({ status: 'determined', result: 'yes' });
    expect(asked).toEqual([false, true]);
    expect(statusesPushed(pushes)).not.toContain('closed');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(statusesPushed(pushes)).not.toContain('closed');
  });

  it('re-reads a market the catalog still has as not yet open when its open has passed, and does not re-read one that is not due', async () => {
    const asked: (boolean | undefined)[] = [];
    const { pushes, subscribe } = harness({
      scheduleOf: async (_t, o) => (asked.push(o.refresh), o.refresh ? schedule({ status: 'active', openTs: T - 5 }) : schedule({ status: 'initialized', openTs: T - 5, closeTs: T + 3600 })),
    });
    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    expect(asked).toEqual([false, true]);
    expect(await statusAfter(250, pushes)).toBeNull(); // Kalshi's own answer says active: nothing for the hub to derive

    const calm: (boolean | undefined)[] = [];
    const quiet = harness({ scheduleOf: async (_t, o) => (calm.push(o.refresh), schedule({ status: 'initialized', openTs: T + 600 })) });
    quiet.subscribe();
    await vi.advanceTimersByTimeAsync(250);
    expect(calm).toEqual([false]);
  });

  it('shows a catalog status of settled over a status it derived, and derives nothing more', async () => {
    let settled = false;
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => (settled ? schedule({ status: 'finalized', result: 'no', closeTs: T + 60 }) : schedule({ closeTs: T + 60 })) });
    subscribe();
    expect(await statusAfter(60_250, pushes)).toEqual({ status: 'closed', result: null });
    settled = true;
    hub.refreshAll();
    expect(await statusAfter(250, pushes)).toEqual({ status: 'finalized', result: 'no' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(statusesPushed(pushes).at(-1)).toBe('finalized');
  });

  it('shows a catalog status of settled over an older status Kalshi sent, as after a wake that missed the settlement', async () => {
    let settled = false;
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => (settled ? schedule({ status: 'finalized', result: 'yes', closeTs: T + 60 }) : schedule({ closeTs: T + 60 })) });
    subscribe();
    hub.onData(lifecycle('activated'));
    expect(await statusAfter(250, pushes)).toEqual({ status: 'active', result: null });
    settled = true;
    hub.refreshAll();
    expect(await statusAfter(250, pushes)).toEqual({ status: 'finalized', result: 'yes' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(statusesPushed(pushes).at(-1)).toBe('finalized');
  });

  it('drops the answer of a lookup that a newer one has overtaken', async () => {
    const answers: ((s: MarketSchedule) => void)[] = [];
    const { hub, pushes, subscribe } = harness({ scheduleOf: () => new Promise<MarketSchedule>((r) => answers.push(r)) });
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    hub.refreshAll(); // a newer lookup, while the first is still out
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(2);
    answers[1]!(schedule({ status: 'active', closeTs: T + 3600 }));
    await vi.advanceTimersByTimeAsync(250);
    answers[0]!(schedule({ status: 'finalized', result: 'no' })); // the old answer, late
    expect(await statusAfter(250, pushes)).toBeNull(); // not applied: it would have shown a settled market
  });

  it('keeps a later stage Kalshi sent over an earlier one in the catalog', async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status: 'determined', result: 'no' }) });
    hub.onData(lifecycle('settled'));
    subscribe();
    hub.onData(lifecycle('settled'));
    expect(await statusAfter(250, pushes)).toEqual({ status: 'finalized', result: null });
    expect(statusesPushed(pushes)).not.toContain('determined');
  });

  it('undoes a derived close when the close is moved later, and closes again at the new close', async () => {
    const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 60 }) });
    subscribe();
    expect(await statusAfter(60_250, pushes)).toEqual({ status: 'closed', result: null });
    hub.onData(lifecycle('close_date_updated', { closeTs: Math.floor(Date.now() / 1000) + 600 }));
    expect(await statusAfter(250, pushes)).toEqual({ status: 'active', result: null });
    expect(await statusAfter(598_000, pushes)).toEqual({ status: 'active', result: null });
    expect(await statusAfter(2_000, pushes)).toEqual({ status: 'closed', result: null });
  });

  it('reads every shown market\'s schedule again from Kalshi on a new session, dropping what it derived, but not what Kalshi said', async () => {
    const asked: { t: string; refresh: boolean | undefined }[] = [];
    let closeTs = T + 60;
    const { hub, pushes, subscribe } = harness({ scheduleOf: async (t, o) => (asked.push({ t, refresh: o.refresh }), schedule({ closeTs })) });
    subscribe(1, { ticker: 'M1' });
    subscribe(2, { ticker: 'M2' });
    expect(await statusAfter(60_250, pushes)).toEqual({ status: 'closed', result: null });
    hub.onData(lifecycle('deactivated', { ticker: 'M2' }));
    await vi.advanceTimersByTimeAsync(250);
    asked.length = 0;
    closeTs = T + 3600; // Kalshi moved the close while improvedbroccoli was not listening
    pushes.length = 0;
    hub.refreshAll();
    await vi.advanceTimersByTimeAsync(250);
    expect(asked).toEqual([{ t: 'M1', refresh: true }, { t: 'M2', refresh: true }]);
    expect(pushes.find((p) => p.ticker === 'M1' && 'marketStatus' in p)?.marketStatus).toBeNull(); // the derived closed is gone, and not derived again
    expect(pushes.filter((p) => p.ticker === 'M2' && 'marketStatus' in p).every((p) => p.marketStatus?.status === 'inactive')).toBe(true); // Kalshi's, sent 250 ms before the read's request: inside the cache window, so the read may not reflect it
  });

  describe('a re-read and the statuses Kalshi sent', () => {
    it("corrects a status that arrived before the read's cutoff: a reactivation missed during a drop", async () => {
      const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) }); // the catalog says active throughout
      subscribe();
      hub.onData(lifecycle('deactivated'));
      expect(await statusAfter(250, pushes)).toEqual({ status: 'inactive', result: null });
      await vi.advanceTimersByTimeAsync(10_000); // the link drops; Kalshi reactivates the market and replays nothing
      hub.refreshAll();
      expect(await statusAfter(250, pushes)).toEqual({ status: 'active', result: null });
    });

    it("re-reads the shown markets' schedules on a missed lifecycle message too, and corrects the status", async () => {
      const asked: (boolean | undefined)[] = [];
      const { hub, pushes, subscribe } = harness({ scheduleOf: async (_t, o) => (asked.push(o.refresh), schedule({ closeTs: T + 3600 })) });
      subscribe();
      await vi.advanceTimersByTimeAsync(0);
      hub.onData(lifecycle('deactivated'));
      expect(await statusAfter(10_000, pushes)).toEqual({ status: 'inactive', result: null });
      asked.length = 0;
      hub.lifecycleMissed();
      expect(await statusAfter(250, pushes)).toEqual({ status: 'active', result: null });
      expect(asked).toEqual([true]);
    });

    it('keeps a status that arrived after the cutoff, since the read may not reflect it', async () => {
      const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ closeTs: T + 3600 }) });
      subscribe();
      await vi.advanceTimersByTimeAsync(10_000);
      hub.onData(lifecycle('deactivated'));
      await vi.advanceTimersByTimeAsync(4_000); // the request below is made 4 s later: inside the 5 s a read may lag
      hub.refreshAll();
      await vi.advanceTimersByTimeAsync(250);
      expect(await statusAfter(250, pushes)).toEqual({ status: 'inactive', result: null });
    });

    it("does not move a known outcome back to the read's earlier stage", async () => {
      const { hub, pushes, subscribe } = harness({ scheduleOf: async () => schedule({ status: 'active', closeTs: T + 3600 }) });
      subscribe();
      hub.onData(lifecycle('settled'));
      await vi.advanceTimersByTimeAsync(10_000);
      hub.refreshAll();
      expect(await statusAfter(250, pushes)).toEqual({ status: 'finalized', result: null });
    });
  });

  describe('a lifecycle message never moves a status back from a known outcome', () => {
    it('ignores a deactivated or activated after finalized', async () => {
      const { hub, pushes, subscribe } = harness();
      subscribe();
      hub.onData(lifecycle('settled'));
      expect(await statusAfter(250, pushes)).toEqual({ status: 'finalized', result: null });
      hub.onData(lifecycle('deactivated'));
      hub.onData(lifecycle('activated'));
      expect(await statusAfter(250, pushes)).toEqual({ status: 'finalized', result: null });
      expect(statusesPushed(pushes)).not.toContain('inactive');
    });

    it('ignores a determined after settled, but lets a determined be followed by a settled and a deactivated by anything', async () => {
      const { hub, pushes, subscribe } = harness();
      subscribe();
      hub.onData(lifecycle('settled'));
      hub.onData(lifecycle('determined', { result: 'yes' }));
      expect(await statusAfter(250, pushes)).toEqual({ status: 'finalized', result: null });

      const other = harness();
      other.subscribe();
      other.hub.onData(lifecycle('deactivated'));
      other.hub.onData(lifecycle('determined', { result: 'yes' }));
      expect(await statusAfter(250, other.pushes)).toEqual({ status: 'determined', result: 'yes' });
      other.hub.onData(lifecycle('activated')); // after an outcome
      expect(await statusAfter(250, other.pushes)).toEqual({ status: 'determined', result: 'yes' });
      other.hub.onData(lifecycle('settled'));
      expect(await statusAfter(250, other.pushes)).toEqual({ status: 'finalized', result: 'yes' });
    });
  });

  it('does not let a late answer to an older lookup overwrite the new session\'s', async () => {
    const answers: ((s: MarketSchedule) => void)[] = [];
    const { hub, pushes, subscribe } = harness({ scheduleOf: () => new Promise((r) => answers.push(r)) });
    subscribe();
    hub.refreshAll(); // a second lookup while the first is still out
    answers[1]!(schedule({ status: 'determined', result: 'yes' }));
    await vi.advanceTimersByTimeAsync(0);
    answers[0]!(schedule({ closeTs: T - 10 })); // the old, stale answer
    expect(await statusAfter(250, pushes)).toEqual({ status: 'determined', result: 'yes' });
  });

  describe('a lookup that fails or finds nothing is tried again', () => {
    it('after 5 s, 30 s, then every minute, counting the failures, and stops once it has an answer', async () => {
      const times: number[] = [];
      const script = ['fail', 'empty', 'fail', 'fail', 'ok'];
      const { hub, events, subscribe } = harness({
        scheduleOf: async () => {
          times.push(Date.now() - NOW);
          const step = script[times.length - 1];
          if (step === 'fail') throw new Error('down');
          return step === 'ok' ? schedule({ closeTs: T + 86_400 }) : undefined;
        },
      });
      subscribe(1, { bars: false });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(times).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(times).toEqual([0, 5_000]);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(times).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(times).toEqual([0, 5_000, 35_000]);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(times).toEqual([0, 5_000, 35_000, 95_000, 155_000]);
      expect(hub.scheduleFailures).toBe(3); // the empty answer is not a failure
      expect(events).toEqual([{ eventTicker: 'E1', released: false }]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(times).toHaveLength(5); // it has its answer: no more asking
    });

    it('while the market has subscriptions only: not after the last one ends, nor after stop', async () => {
      let asked = 0;
      const { hub, subscribe } = harness({
        scheduleOf: async () => {
          asked += 1;
          return undefined;
        },
      });
      const off = subscribe(1, { bars: false });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(asked).toBe(2);
      off();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(asked).toBe(2);

      subscribe(2, { bars: false });
      await vi.advanceTimersByTimeAsync(0);
      const before = asked;
      hub.stop();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(asked).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
