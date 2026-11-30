import type { TrackSnapshot } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  RELIST_MS,
  RETRY_PASS_MS,
  type ListedEvent,
} from './snapshot-service';
import {
  T0,
  SER,
  listed,
  snap,
  harness,
  advance,
  failingRead,
  waitingReads,
  eventsHarness,
  useFakeClock,
} from './snapshot-service-test-support';

useFakeClock();

describe('stop', () => {
  it('cancels every timer, the next listing and the change listeners', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [60, 30],
    });
    await h.svc.start();
    expect(h.followedListenerCount()).toBe(1);
    expect(h.openListenerCount()).toBe(1);
    h.svc.stop();
    expect(h.followedListenerCount()).toBe(0);
    expect(h.openListenerCount()).toBe(0);
    await advance(RELIST_MS / 1000 + 100);
    expect(h.takes).toEqual([]);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a read in flight and saves nothing after it', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [60],
    });
    let signal: AbortSignal | undefined;
    h.takeSnapshot.mockImplementation(
      (eventTicker, seriesTicker, horizonSec, closeTs, s) =>
        new Promise<TrackSnapshot>((resolve) => {
          signal = s;
          // a read that ignores the abort and answers anyway
          setTimeout(() => resolve(snap(eventTicker, seriesTicker, horizonSec, closeTs)), 1000);
        }),
    );
    await h.svc.start();
    await advance(40);
    expect(signal?.aborted).toBe(false);
    h.svc.stop();
    expect(signal?.aborted).toBe(true);
    await advance(100);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves no read-failed row for a retry that was waiting when it stopped', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [60],
    });
    h.takeSnapshot.mockRejectedValue(new Error('down'));
    await h.svc.start();
    await advance(41);
    h.svc.stop();
    await advance(100);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('does not save a missed-horizon row after stop', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [200, 150],
    });
    let release: (() => void) | undefined;
    h.save.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
    const starting = h.svc.start();
    await vi.advanceTimersByTimeAsync(0);
    h.svc.stop();
    release?.();
    await starting;
    expect(h.save).toHaveBeenCalledTimes(1); // the write that was already under way; nothing is started afterwards
  });

  it('can be started again after a stop', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [60],
    });
    await h.svc.start();
    h.svc.stop();
    await h.svc.start();
    await advance(41);
    expect(h.takes).toHaveLength(1);
    h.svc.stop();
  });
});

describe('re-checking that the event is still wanted before work', () => {
  it('takes nothing when the series is unfollowed and the change has not been heard yet', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    await h.svc.start();
    h.state.followed = []; // no change event: only the re-check can notice
    await advance(60);
    expect(h.takes).toEqual([]);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('still takes it when the event is open in a view', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    await h.svc.start();
    h.state.followed = [];
    h.state.open = ['E1'];
    await advance(60);
    expect(h.takes).toHaveLength(1);
    h.svc.stop();
  });

  it('does not save a read that was in flight when the series was unfollowed, even before the change is heard', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(1);
    h.state.followed = [];
    reads[0]!.release();
    await advance(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('makes no further try after a failed one when the series was unfollowed during the wait', async () => {
    const h = failingRead(T0 + 100, [60]);
    await h.svc.start();
    await advance(40);
    expect(h.takes).toHaveLength(1);
    h.state.followed = [];
    await advance(30);
    expect(h.takes).toHaveLength(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('writes no "not observed" row for a job once its series is unfollowed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    let answer!: (stored: boolean) => void;
    h.deps.hasSnapshot = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000); // the timer fires past the window, so a not-observed row is the work
    await advance(40);
    h.state.followed = []; // no change event
    answer(false);
    await advance(1);
    expect(h.saved).toEqual([]);
  });

  it('writes no missed-horizon row for a series unfollowed while the pass was waiting', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [200, 150] });
    let answer!: (stored: boolean) => void;
    h.deps.hasSnapshot = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const starting = h.svc.start();
    await advance(0);
    h.state.followed = [];
    answer(false);
    await starting;
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });
});

describe('a view event whose lookup fails keeps its timers', () => {
  it('keeps the armed timers when the series is unfollowed and the event has to be looked up, and the lookup fails', async () => {
    const close = T0 + 100;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', close)] },
      open: ['E1'],
      infos: { E1: { seriesTicker: SER, markets: [{ openTs: null, closeTs: close }] } },
      horizonsOverride: [60],
    });
    await h.svc.start();
    expect(h.eventInfo).not.toHaveBeenCalled(); // the followed series lists it
    h.eventInfo.mockRejectedValueOnce(new Error('down'));
    h.state.followed = [];
    h.changeFollowed();
    await advance(1);
    expect(h.eventInfo).toHaveBeenCalledTimes(1);
    await advance(100);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['E1']);
    h.svc.stop();
  });

  it('drops the timers when Kalshi says it does not know the event', async () => {
    const close = T0 + 100;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', close)] },
      open: ['E1'],
      infos: { E1: null },
      horizonsOverride: [60],
    });
    await h.svc.start();
    h.state.followed = [];
    h.changeFollowed();
    await advance(100);
    expect(h.eventInfo).toHaveBeenCalledTimes(1);
    expect(h.takes).toEqual([]);
    h.svc.stop();
  });
});

describe('the passes', () => {
  it('asks for a series frequency once per pass, not once per event', async () => {
    const close = T0 + 2000;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', close), listed('E2', close), listed('E3', close)] },
      frequency: 'daily',
    });
    h.seriesFrequency.mockRejectedValue(new Error('down'));
    await h.svc.start();
    expect(h.seriesFrequency).toHaveBeenCalledTimes(1);
    await advance(RETRY_PASS_MS / 1000);
    expect(h.seriesFrequency).toHaveBeenCalledTimes(2);
    h.svc.stop();
  });

  it('reads the clock again after planning, so a horizon that fell during a slow lookup is not armed as if it were ahead', async () => {
    const close = T0 + 100;
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', close)] }, frequency: 'daily' });
    let answer!: (f: string) => void;
    h.seriesFrequency.mockImplementation(() => new Promise<string>((resolve) => (answer = resolve)));
    const starting = h.svc.start();
    await advance(95); // the 30-second horizon (T0 + 70) falls while the frequency lookup is pending, and its window (T0 + 80) is over
    answer('daily');
    await starting;
    await advance(30);
    expect(h.takes).toEqual([]); // not armed, so not read late
    // the 5-minute horizon fell before the start: closed. The 30-second one fell during the lookup, while the app ran: read-failed, not closed
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[300, 'closed'], [30, 'read-failed']]);
    h.svc.stop();
  });

  it('plans no timers for a series unfollowed while its listing was pending, and lists one followed meanwhile', async () => {
    const h = harness({
      followed: [{ seriesTicker: 'A', followedAt: T0 }],
      listings: { A: [listed('EA', T0 + 100, null, 'A')], B: [listed('EB', T0 + 100, null, 'B')] },
      horizonsOverride: [60],
    });
    let releaseA!: () => void;
    h.listSeriesEvents.mockImplementation(async (series: string) => {
      if (series === 'A') await new Promise<void>((resolve) => (releaseA = resolve));
      const r = h.state.listings[series];
      return { events: r as ListedEvent[], skipped: 0 };
    });
    const starting = h.svc.start();
    await advance(0);
    h.state.followed = [{ seriesTicker: 'B', followedAt: T0 }];
    h.changeFollowed();
    releaseA();
    await starting;
    await advance(1);
    expect(h.listSeriesEvents.mock.calls.map((c) => c[0])).toEqual(['A', 'B']);
    expect(h.timerDelays.filter((ms) => ms === 40_000)).toHaveLength(1); // only EB's horizon was ever armed, never EA's, even for a moment
    await advance(100);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['EB']);
    h.svc.stop();
  });

  it('runs a pass that failed once more after 60 seconds, besides the 15-minute tick, and only once', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], horizonsOverride: [30] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start();
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2); // the tick and the one retry
    expect(RETRY_PASS_MS).toBe(60_000);
    await advance(59);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2); // failed again: one more, 60 seconds later
    await advance(RETRY_PASS_MS / 1000);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(3);
    h.state.listings[SER] = [listed('E1', T0 + 2000)];
    await advance(RETRY_PASS_MS / 1000);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(2); // the tick and E1's horizon: no retry is left behind by a good pass
    h.svc.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('schedules no retry after a pass in which nothing failed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [] }, horizonsOverride: [30] });
    await h.svc.start();
    expect(vi.getTimerCount()).toBe(1);
    h.svc.stop();
  });

  it('retries only what failed: a series that listed well is not listed again by the retry', async () => {
    const h = harness({
      followed: ['A', 'B'].map((s) => ({ seriesTicker: s, followedAt: T0 })),
      listings: { A: [listed('EA', T0 + 2000, null, 'A')], B: [listed('EB', T0 + 2000, null, 'B')] },
      horizonsOverride: [30],
    });
    h.listSeriesEvents.mockRejectedValueOnce(new Error('down')); // A's first listing
    await h.svc.start();
    await advance(RETRY_PASS_MS / 1000);
    expect(h.listSeriesEvents.mock.calls.map((c) => c[0])).toEqual(['A', 'B', 'A']);
    h.svc.stop();
  });

  it('retries a later listing that failed even though an older listing is kept', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 5000)] }, horizonsOverride: [30] });
    await h.svc.start();
    h.state.listings[SER] = new Error('down');
    await advance(RELIST_MS / 1000);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    h.state.listings[SER] = [listed('E1', T0 + 5000)];
    await advance(RETRY_PASS_MS / 1000);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(3);
    h.svc.stop();
  });

  it('an old drain finishing after a stop and a restart does not clear the new one handle', async () => {
    const h = harness({ followed: [{ seriesTicker: 'A', followedAt: T0 }], listings: { A: [], B: [] }, horizonsOverride: [30] });
    const gates: (() => void)[] = [];
    h.listSeriesEvents.mockImplementation(async (series: string) => {
      if (series === 'A') await new Promise<void>((resolve) => gates.push(resolve));
      return { events: [], skipped: 0 };
    });
    const first = h.svc.start();
    await advance(0);
    h.svc.stop();
    const second = h.svc.start();
    await advance(0);
    expect(gates).toHaveLength(2);
    gates[0]!(); // the old pass answers, and its drain ends
    await first;
    await advance(0);
    // a change now must wait for the new drain's pass, not start a second one beside it
    h.state.followed = [
      { seriesTicker: 'A', followedAt: T0 },
      { seriesTicker: 'B', followedAt: T0 },
    ];
    h.changeFollowed();
    await advance(0);
    expect(h.listSeriesEvents.mock.calls.map((c) => c[0])).toEqual(['A', 'A']);
    gates[1]!();
    await second;
    await advance(1);
    expect(h.listSeriesEvents.mock.calls.map((c) => c[0])).toEqual(['A', 'A', 'B']);
    h.svc.stop();
  });
});

describe('start leaves nothing half built', () => {
  it('undoes the first subscription when the second throws, resolves, and can be started again', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    const real = h.deps.onOpenEventsChange;
    h.deps.onOpenEventsChange = () => {
      throw new Error('no subscription');
    };
    await expect(h.svc.start()).resolves.toBeUndefined();
    expect(h.followedListenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.listSeriesEvents).not.toHaveBeenCalled();
    expect(h.logs).toEqual(['start failed']);
    h.svc.stop(); // a no-op
    h.deps.onOpenEventsChange = real;
    await h.svc.start();
    await advance(41);
    expect(h.takes).toHaveLength(1);
    expect(h.followedListenerCount()).toBe(1);
    h.svc.stop();
    expect(h.followedListenerCount()).toBe(0);
  });

  it('is left stopped when reading the followed set throws', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    const real = h.deps.followed;
    h.deps.followed = () => {
      throw new Error('no store');
    };
    await expect(h.svc.start()).resolves.toBeUndefined();
    expect(h.followedListenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    h.deps.followed = real;
    await h.svc.start();
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    h.svc.stop();
  });
});

describe('a partial listing', () => {
  const two = (): ListedEvent[] => [listed('E1', T0 + 2000), listed('E2', T0 + 2000)];

  it('cancels the timers of an event a complete listing no longer has', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: two() }, horizonsOverride: [30] });
    await h.svc.start();
    h.state.listings[SER] = [listed('E1', T0 + 2000)];
    await advance(RELIST_MS / 1000);
    await advance(2000 - RELIST_MS / 1000);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['E1']);
    h.svc.stop();
  });

  it('keeps the timers of an event a partial listing is missing, and logs a fixed phrase with the count', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: two() }, horizonsOverride: [30] });
    await h.svc.start();
    h.state.listings[SER] = [listed('E1', T0 + 2000)];
    h.state.skipped[SER] = 3;
    await advance(RELIST_MS / 1000);
    expect(h.logs).toContain('series listing partial: 3 skipped');
    for (const m of h.logs) expect(m).not.toMatch(/KXSER|E1|E2/);
    await advance(2000 - RELIST_MS / 1000);
    expect(h.takes.map((t) => t.eventTicker).sort()).toEqual(['E1', 'E2']);
    h.svc.stop();
  });

  it('keeps nothing for a series that is no longer followed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: two() }, horizonsOverride: [30] });
    h.state.skipped[SER] = 1;
    await h.svc.start();
    h.state.followed = [];
    h.changeFollowed();
    await advance(2000);
    expect(h.takes).toEqual([]);
    h.svc.stop();
  });

  it('does not count a partial listing as a failure, so no retry pass is scheduled', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [] }, horizonsOverride: [30] });
    h.state.skipped[SER] = 2;
    await h.svc.start();
    expect(vi.getTimerCount()).toBe(1);
    h.svc.stop();
  });
});

describe('a pass that no longer lists an event', () => {
  // Horizon 105 before a close at T0 + 1900: the read starts at T0 + 1795 and the 15-minute listings fall at +900 and +1800.
  const CLOSE = T0 + 1900;
  const startedThenEventGone = async (h: ReturnType<typeof harness>) => {
    await h.svc.start();
    await advance(900);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    h.state.listings[SER] = []; // a complete listing from now on, without the event
    await advance(895); // T0 + 1795
  };

  it('does not cancel a read in flight: it finishes and is saved', async () => {
    const h = eventsHarness(['E1'], CLOSE, 105);
    const reads = waitingReads(h);
    await startedThenEventGone(h);
    expect(reads).toHaveLength(1);
    await advance(6); // the listing at +1800 no longer has the event
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(3);
    reads[0]!.release();
    await advance(1);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    h.svc.stop();
  });

  it('does not cancel a job waiting to retry: the retry is made and saved', async () => {
    const h = eventsHarness(['E1'], CLOSE, 105);
    let n = 0;
    h.takeSnapshot.mockImplementation(async (eventTicker, seriesTicker, horizonSec, closeTs) => {
      h.takes.push({ eventTicker, horizonSec, at: Date.now() });
      n += 1;
      if (n <= 3) throw new Error('read failed'); // tries at +1795, +1797 and +1799; the listing falls at +1800
      return snap(eventTicker, seriesTicker, horizonSec, closeTs);
    });
    await startedThenEventGone(h);
    await advance(10);
    expect(h.takes.map((t) => t.at / 1000 - (T0 + 1795))).toEqual([0, 2, 4, 6]);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    h.svc.stop();
  });

  it('does not cancel a job queued for a read place: it is served when a place frees', async () => {
    const h = eventsHarness(['E1', 'E2', 'E3', 'E4', 'E5'], CLOSE, 105);
    const reads = waitingReads(h);
    await startedThenEventGone(h);
    expect(reads).toHaveLength(4);
    await advance(6);
    reads[0]!.release();
    await advance(0);
    expect(reads).toHaveLength(5); // the fifth job still had its place in the queue
    for (const r of reads) r.release();
    await advance(1);
    expect(h.saved.filter((s) => s.observed)).toHaveLength(5);
    h.svc.stop();
  });

  describe('whose horizon passed before its timer ran (the machine slept)', () => {
    /** The clock runs `skew()` seconds ahead of the timers, as after a sleep. */
    function sleeper() {
      const h = harness({
        followed: [{ seriesTicker: SER, followedAt: T0 }],
        listings: { [SER]: [listed('E1', T0 + 2000), listed('E2', T0 + 3000)] },
        horizonsOverride: [60],
      });
      let skewSec = 0;
      h.deps.nowMs = () => Date.now() + skewSec * 1000;
      return { h, skew: (s: number) => (skewSec = s) };
    }

    it('records its gap as closed instead of cancelling it silently, and cancels a future job with no row', async () => {
      const { h, skew } = sleeper();
      await h.svc.start(); // E1's horizon is T0 + 1940, E2's is T0 + 2940
      h.state.listings[SER] = []; // a complete listing without either
      skew(1060);
      await advance(900); // the listing runs at T0 + 1960 by the clock: E1's window (to T0 + 1950) is over, E2's horizon is far off
      expect(h.takes).toEqual([]);
      expect(h.saved.map((s) => [s.eventTicker, s.horizonSec, s.notObservedReason, s.takenTs, s.closeTs])).toEqual([['E1', 60, 'closed', T0 + 1960, T0 + 2000]]);
      await advance(3000);
      expect(h.takes).toEqual([]);
      expect(h.saved).toHaveLength(1);
      h.svc.stop();
    });

    it('leaves a job whose window is still open to its own timer', async () => {
      const { h, skew } = sleeper();
      await h.svc.start();
      h.state.listings[SER] = [];
      skew(1045); // T0 + 1945: past the horizon by 5 seconds, inside the window
      await advance(900);
      expect(h.saved).toEqual([]);
      h.state.listings[SER] = [listed('E1', T0 + 2000), listed('E2', T0 + 3000)];
      skew(5); // by the time the timer is due the clock is only 5 seconds past the horizon
      await advance(1040);
      expect(h.takes.map((t) => t.eventTicker)).toEqual(['E1']);
      expect(h.saved.map((s) => [s.eventTicker, s.observed])).toEqual([['E1', true]]);
      h.svc.stop();
    });

    it('records the gap of an event that has closed since, too', async () => {
      const { h, skew } = sleeper();
      await h.svc.start();
      h.state.listings[SER] = [];
      skew(1200); // T0 + 2100: E1 (close T0 + 2000) is over
      await advance(900);
      expect(h.saved.map((s) => [s.eventTicker, s.notObservedReason])).toEqual([['E1', 'closed']]);
      h.svc.stop();
    });
  });
});

describe('what a stop and a restart leave behind', () => {
  it('a read place freed by an abort is not freed again when the read settles, so a later burst stays at four', async () => {
    const h = eventsHarness(['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7'], T0 + 100, 60);
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    h.svc.stop(); // the abort frees the four places
    for (const r of reads) r.release(); // the reads settle afterwards, and their jobs let go of the place once more
    await advance(0);
    await h.svc.start(); // the horizon is now: a burst of seven
    await advance(0);
    expect(reads).toHaveLength(8); // four more, not seven
    h.svc.stop();
  });

  it('a change that arrives while an old pass is finishing, after a stop and a restart, is handled by the new run', async () => {
    const h = harness({ followed: [{ seriesTicker: 'A', followedAt: T0 }], listings: { A: [], B: [] }, horizonsOverride: [30] });
    const gates: (() => void)[] = [];
    h.listSeriesEvents.mockImplementation(async (series: string) => {
      if (series === 'A') await new Promise<void>((resolve) => gates.push(resolve));
      return { events: [], skipped: 0 };
    });
    const first = h.svc.start();
    await advance(0);
    h.svc.stop();
    const second = h.svc.start();
    await advance(0);
    expect(gates).toHaveLength(2);
    // The change comes while the new run's pass waits; the old pass then ends and must not take the request for itself.
    h.state.followed = [
      { seriesTicker: 'A', followedAt: T0 },
      { seriesTicker: 'B', followedAt: T0 },
    ];
    h.changeFollowed();
    gates[0]!();
    await first;
    await advance(0);
    gates[1]!();
    await second;
    await advance(1);
    expect(h.listSeriesEvents.mock.calls.map((c) => c[0])).toEqual(['A', 'A', 'B']);
    h.svc.stop();
  });

  it('a restart with the 60-second pass pending: the old pass timer is cleared and the new run arms its own', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], horizonsOverride: [30] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start();
    expect(vi.getTimerCount()).toBe(2); // the next listing and the 60-second pass
    await advance(30);
    h.svc.stop();
    expect(vi.getTimerCount()).toBe(0);
    await h.svc.start(); // fails again
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(2); // a pass of its own, not blocked by the old one
    await advance(30); // the old pass would fall due now
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    await advance(30);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(3);
    h.svc.stop();
  });
});

describe('a partial listing and the missed horizons', () => {
  it('keeps the series pending, so a later complete listing still records the rows of an event the first one skipped', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 5000 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [3000],
    });
    h.state.skipped[SER] = 1; // E2 was left out of the first listing
    await h.svc.start();
    expect(h.saved.map((s) => [s.eventTicker, s.horizonSec, s.notObservedReason])).toEqual([['E1', 3000, 'closed']]);
    h.state.skipped[SER] = 0;
    h.state.listings[SER] = [listed('E1', T0 + 100), listed('E2', T0 + 2000)]; // E2's 3000 fell at T0 - 1000, before the start
    await advance(900);
    expect(h.saved.map((s) => [s.eventTicker, s.horizonSec, s.notObservedReason])).toEqual([
      ['E1', 3000, 'closed'],
      ['E2', 3000, 'closed'],
    ]);
    h.svc.stop();
  });
});

describe('a dependency that throws counts as "still wanted"', () => {
  it('a followed list that cannot be read does not stop the read', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    await h.svc.start();
    h.deps.followed = () => {
      throw new Error('no store');
    };
    await advance(41);
    expect(h.takes).toHaveLength(1);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    h.svc.stop();
  });

  it('a list of open events that cannot be read does not stop the read of an event open in a view', async () => {
    const h = harness({
      open: ['EV'],
      infos: { EV: { seriesTicker: SER, markets: [{ openTs: null, closeTs: T0 + 100 }] } },
      horizonsOverride: [60],
    });
    await h.svc.start();
    h.deps.openEvents = () => {
      throw new Error('no list');
    };
    await advance(41);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['EV']);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    h.svc.stop();
  });
});

describe('a view event whose lookup fails', () => {
  const view = () =>
    harness({ open: ['EV'], infos: { EV: { seriesTicker: SER, markets: [{ openTs: null, closeTs: T0 + 2000 }] } }, horizonsOverride: [60] });

  it('a lookup that failed alone asks for the 60-second pass, and is asked again then', async () => {
    const h = view();
    h.eventInfo.mockRejectedValueOnce(new Error('down'));
    await h.svc.start();
    expect(h.eventInfo).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2); // the next listing and the retry
    await advance(59);
    expect(h.eventInfo).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(h.eventInfo).toHaveBeenCalledTimes(2);
    h.svc.stop();
  });

  it('a lookup that failed in a full pass, though an older answer is kept, is asked again at the next change', async () => {
    const h = view();
    await h.svc.start();
    expect(h.eventInfo).toHaveBeenCalledTimes(1);
    h.eventInfo.mockRejectedValueOnce(new Error('down'));
    await advance(900); // the 15-minute listing asks again, and fails
    expect(h.eventInfo).toHaveBeenCalledTimes(2);
    h.changeOpen(); // a change is not a full pass, but what failed is asked again
    await advance(1);
    expect(h.eventInfo).toHaveBeenCalledTimes(3);
    h.svc.stop();
  });
});

describe('the 60-second pass is armed once, and a full request is not forgotten', () => {
  it('a second failed pass before the first retry runs does not arm a second one', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], horizonsOverride: [30] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start();
    expect(vi.getTimerCount()).toBe(2);
    await advance(10);
    h.changeOpen(); // a pass of its own, which fails as well
    await advance(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(2); // the next listing and the one retry
    h.svc.stop();
  });

  it('a pass asked for in full stays full when a later request is not', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [] }, horizonsOverride: [30] });
    let gate!: () => void;
    let first = true;
    h.listSeriesEvents.mockImplementation(async () => {
      if (first) {
        first = false;
        await new Promise<void>((resolve) => (gate = resolve));
      }
      return { events: [], skipped: 0 };
    });
    const starting = h.svc.start();
    await advance(0);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    await advance(900); // the 15-minute listing asks for a full pass while the first pass still waits
    h.changeOpen(); // and a request that is not full comes after it
    gate();
    await starting;
    await advance(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2); // the series was listed again: the pass was a full one
    h.svc.stop();
  });

  it('a pass that throws is run once more after 60 seconds', async () => {
    const h = eventsHarness(['E1'], T0 + 2000, 60);
    const real = h.deps.followed;
    let calls = 0;
    h.deps.followed = () => {
      calls += 1;
      if (calls === 2) throw new Error('no store'); // the first call is the start's, the second the pass's own
      return real();
    };
    await h.svc.start();
    expect(h.logs).toEqual(['planning failed']);
    expect(h.listSeriesEvents).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(2);
    await advance(59);
    expect(h.listSeriesEvents).not.toHaveBeenCalled();
    await advance(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    h.svc.stop();
  });
});

describe('start undoes every subscription, whichever cannot be undone', () => {
  it('a subscription that cannot be undone does not stop the undoing of the others', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    const realOn = h.deps.onFollowedChange;
    h.deps.onFollowedChange = (cb) => {
      const off = realOn(cb);
      return () => {
        off();
        throw new Error('cannot undo');
      };
    };
    h.deps.setTimer = () => {
      throw new Error('no timer'); // the last step of the start fails, after both subscriptions
    };
    await expect(h.svc.start()).resolves.toBeUndefined();
    expect(h.followedListenerCount()).toBe(0);
    expect(h.openListenerCount()).toBe(0);
    expect(h.logs).toEqual(['start failed']);
  });
});

describe('a pass that cannot arm its 60-second retry does not drop a request that arrived during it', () => {
  it('goes on to the pass that was asked for, and logs the fixed phrase', async () => {
    const h = eventsHarness(['E1'], T0 + 2000, 1960); // the horizon falls at T0 + 40
    let gate!: () => void;
    const held = new Promise<void>((resolve) => (gate = resolve));
    let calls = 0;
    h.listSeriesEvents.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await held;
        throw new Error('down'); // the first pass fails, so it asks for the 60-second pass
      }
      return { events: [listed('E1', T0 + 2000)], skipped: 0 };
    });
    const realSetTimer = h.deps.setTimer;
    h.deps.setTimer = (fn, ms) => {
      if (ms === RETRY_PASS_MS) throw new Error('no timer');
      return realSetTimer(fn, ms);
    };
    const started = h.svc.start();
    await advance(0);
    expect(calls).toBe(1);
    h.changeFollowed(); // arrives while the first pass is still listing
    gate();
    await started;
    await advance(0);
    expect(calls).toBe(2); // the pass that was asked for ran, without waiting for the next request or the 15-minute listing
    expect(h.logs).toContain('retry pass not scheduled');
    // The second pass planned the horizon, so the job is armed and the service is not stuck.
    await advance(40);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['E1']);
    h.svc.stop();
  });
});
