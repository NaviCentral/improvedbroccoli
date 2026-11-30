import type { FollowedSeries, TrackSnapshot } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CONCURRENT_READS,
  RELIST_MS,
  RETRY_PASS_MS,
} from './snapshot-service';
import {
  T0,
  SER,
  nowSec,
  rowKey,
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

describe('a failing read', () => {
  function failing(failTimes: number, close: number, horizons: number[]) {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', close)] }, horizonsOverride: horizons });
    let n = 0;
    h.takeSnapshot.mockImplementation(async (eventTicker, seriesTicker, horizonSec, closeTs) => {
      h.takes.push({ eventTicker, horizonSec, at: Date.now() });
      n += 1;
      if (n <= failTimes) throw new Error('read failed');
      return snap(eventTicker, seriesTicker, horizonSec, closeTs);
    });
    return h;
  }

  it('retries every 2 seconds and saves the snapshot once it succeeds', async () => {
    const h = failing(2, T0 + 100, [60]);
    await h.svc.start();
    await advance(60);
    expect(h.takes.map((t) => t.at)).toEqual([(T0 + 40) * 1000, (T0 + 42) * 1000, (T0 + 44) * 1000]);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]?.observed).toBe(true);
    expect(h.notObservedCalls).toEqual([]);
    h.svc.stop();
  });

  it('stops retrying 10 seconds after the horizon and saves read-failed, once', async () => {
    const h = failing(Infinity, T0 + 100, [60]);
    await h.svc.start();
    await advance(60);
    // the horizon, then every 2 seconds up to and including 10 seconds after it
    expect(h.takes.map((t) => t.at / 1000 - (T0 + 40))).toEqual([0, 2, 4, 6, 8, 10]);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]).toMatchObject({ observed: false, notObservedReason: 'read-failed', horizonSec: 60, closeTs: T0 + 100 });
    expect(h.notObservedCalls[0]).toMatchObject({ reason: 'read-failed', takenTs: T0 + 50 });
    h.svc.stop();
  });

  it('never retries at or after the close', async () => {
    // a 5-second horizon: tries at +0, +2 and +4; the next would fall at the close itself
    const close = T0 + 100;
    const h = failing(Infinity, close, [5]);
    await h.svc.start();
    await advance(100);
    expect(h.takes.map((t) => t.at / 1000 - (close - 5))).toEqual([0, 2, 4]);
    expect(h.takes.every((t) => t.at < close * 1000)).toBe(true);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]).toMatchObject({ observed: false, notObservedReason: 'read-failed' });
    h.svc.stop();
  });

  it('retries when the save fails', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    h.save.mockRejectedValueOnce(new Error('disk'));
    await h.svc.start();
    await advance(60);
    expect(h.takes).toHaveLength(2);
    expect(h.saved).toHaveLength(1);
    h.svc.stop();
  });

  it('takes nothing when a row appears before the horizon', async () => {
    const close = T0 + 100;
    const h = failing(Infinity, close, [60]);
    await h.svc.start();
    await advance(9); // T0 + 9: before the horizon
    h.stored.add(rowKey('E1', 60, close));
    await advance(60);
    expect(h.takes).toEqual([]);
    expect(h.save).not.toHaveBeenCalled();
    h.svc.stop();
  });

  it('never puts a ticker or an error text in the log', async () => {
    const h = failing(Infinity, T0 + 100, [60]);
    await h.svc.start();
    await advance(60);
    expect(h.logs.length).toBeGreaterThan(0);
    for (const m of h.logs) {
      expect(m).not.toMatch(/KXSER|E1|read failed/);
    }
    h.svc.stop();
  });
});

describe('a job that is cancelled or stopped in the middle of its work', () => {
  it('a read in flight when its series is unfollowed is not saved', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(1);
    h.state.followed = [];
    h.changeFollowed();
    await advance(1);
    reads[0]!.release();
    await advance(1);
    expect(h.saved).toEqual([]);
  });

  it('a not-observed row that is waiting to be saved is dropped when its series is unfollowed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    let answer!: (stored: boolean) => void;
    h.deps.hasSnapshot = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000); // the timer fires at T0 + 60, past the window, so a not-observed row is the work
    await advance(40);
    expect(h.deps.hasSnapshot).toHaveBeenCalledTimes(1);
    h.state.followed = [];
    h.changeFollowed();
    await advance(1);
    answer(false);
    await advance(1);
    expect(h.saved).toEqual([]);
  });

  it.each([
    ['its series is unfollowed', (h: ReturnType<typeof harness>) => {
      h.state.followed = [];
      h.changeFollowed();
    }],
    ['the service is stopped', (h: ReturnType<typeof harness>) => h.svc.stop()],
  ])('a retry that is waiting makes no further try when %s', async (_name, cancel) => {
    const h = failingRead(T0 + 100, [60]);
    await h.svc.start();
    await advance(40);
    expect(h.takes).toHaveLength(1);
    cancel(h);
    await advance(30);
    expect(h.takes).toHaveLength(1);
    expect(h.saved).toEqual([]);
    expect(h.notObservedCalls).toEqual([]);
  });

  it('a read that fails after the service stopped is not logged, tried again or recorded', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    h.svc.stop();
    reads[0]!.fail();
    await advance(30);
    expect(h.logs).toEqual([]);
    expect(reads).toHaveLength(1);
    expect(h.saved).toEqual([]);
    expect(h.notObservedCalls).toEqual([]);
  });

  it('a series unfollowed and followed again before the horizon is still taken once', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    await h.svc.start();
    await advance(10);
    h.state.followed = [];
    h.changeFollowed();
    await advance(1);
    h.state.followed = [{ seriesTicker: SER, followedAt: T0 + 11 }];
    h.changeFollowed();
    await advance(100);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    h.svc.stop();
  });

  it('a change while a read is in flight does not cancel it', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    h.changeOpen();
    h.changeFollowed();
    await advance(1);
    reads[0]!.release();
    await advance(1);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    h.svc.stop();
  });

  it('a read in flight at the close is kept when the next look at the events no longer plans the event', async () => {
    const close = T0 + 100;
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', close)] }, horizonsOverride: [5] });
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(95); // the read starts at T0 + 95 and is still waiting
    await advance(6); // T0 + 101: past the close
    h.changeOpen();
    await advance(1);
    reads[0]!.release();
    await advance(1);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    h.svc.stop();
  });
});

describe('a read that throws because it came too late', () => {
  it('counts as a failed attempt, is tried again inside the window, and saves the snapshot once a try succeeds', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    let n = 0;
    h.takeSnapshot.mockImplementation(async (eventTicker, seriesTicker, horizonSec, closeTs) => {
      h.takes.push({ eventTicker, horizonSec, at: Date.now() });
      n += 1;
      if (n === 1) throw new Error('the read came too late');
      return snap(eventTicker, seriesTicker, horizonSec, closeTs);
    });
    await h.svc.start();
    await advance(60);
    expect(h.takes.map((t) => t.at / 1000 - (T0 + 40))).toEqual([0, 2]);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    expect(h.logs).toEqual(['snapshot attempt failed']);
    h.svc.stop();
  });

  it('is not tried again when the retry would fall outside the window, and the row says the read failed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    // The read itself takes 9 seconds and then reports that it is too late: the next try would be 11 seconds after the horizon.
    h.takeSnapshot.mockImplementation(async (eventTicker, _seriesTicker, horizonSec) => {
      h.takes.push({ eventTicker, horizonSec, at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 9000));
      throw new Error('the read came too late');
    });
    await h.svc.start();
    await advance(60);
    expect(h.takes).toHaveLength(1);
    expect(h.saved.map((s) => s.notObservedReason)).toEqual(['read-failed']);
    h.svc.stop();
  });
});

describe('the cap on concurrent reads', () => {
  /** A harness with `count` events that all have a horizon at T0 + 40, whose reads wait until the test answers them. */
  function burst(count: number) {
    const events = Array.from({ length: count }, (_, i) => listed(`E${i + 1}`, T0 + 100));
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: events }, horizonsOverride: [60] });
    const reads: { eventTicker: string; release: () => void; fail: () => void }[] = [];
    let active = 0;
    let maxActive = 0;
    h.takeSnapshot.mockImplementation(
      (eventTicker, seriesTicker, horizonSec, closeTs) =>
        new Promise<TrackSnapshot>((resolve, reject) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          const startedSec = nowSec();
          reads.push({
            eventTicker,
            release: () => {
              active -= 1;
              resolve(snap(eventTicker, seriesTicker, horizonSec, closeTs, startedSec));
            },
            fail: () => {
              active -= 1;
              reject(new Error('read failed'));
            },
          });
        }),
    );
    return { h, reads, maxActive: () => maxActive };
  }

  it('runs at most four at once, lets the rest wait their turn, and takes all of a burst of 20', async () => {
    expect(MAX_CONCURRENT_READS).toBe(4);
    const { h, reads, maxActive } = burst(20);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    // Answer the reads as they come, one at a time: each frees a place for the next waiting job.
    let answered = 0;
    while (answered < reads.length) {
      reads[answered]!.release();
      answered += 1;
      await advance(0);
    }
    expect(reads).toHaveLength(20);
    expect(maxActive()).toBe(4);
    expect(h.saved).toHaveLength(20);
    expect(h.saved.every((s) => s.observed)).toBe(true);
    expect(new Set(h.saved.map((s) => s.eventTicker)).size).toBe(20);
    expect(vi.getTimerCount()).toBe(1); // only the next listing: no waiting job left a timer behind
    h.svc.stop();
  });

  it('gives a job that waited out its window "read-failed", since the service was running, and leaves the reads in flight alone', async () => {
    const { h, reads } = burst(20);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    await advance(11); // past the window: T0 + 51
    expect(reads).toHaveLength(4);
    expect(h.saved).toHaveLength(16);
    expect(h.saved.every((s) => !s.observed && s.notObservedReason === 'read-failed')).toBe(true);
    expect(h.notObservedCalls.every((c) => c.takenTs === T0 + 50)).toBe(true);
    for (const r of reads) r.release();
    await advance(1);
    expect(h.saved.filter((s) => s.observed)).toHaveLength(4);
    expect(reads).toHaveLength(4);
    h.svc.stop();
  });

  it('gives a job that waited out its window after a failed try "read-failed"', async () => {
    const { h, reads } = burst(5);
    await h.svc.start();
    await advance(40);
    expect(reads.map((r) => r.eventTicker)).toEqual(['E1', 'E2', 'E3', 'E4']);
    reads[0]!.fail(); // E1 fails and waits 2 seconds; E5 takes its place
    await advance(0);
    expect(reads.map((r) => r.eventTicker)).toEqual(['E1', 'E2', 'E3', 'E4', 'E5']);
    await advance(12); // E1's retry at +2 finds every place taken, and waits until the window is over
    expect(reads).toHaveLength(5);
    expect(h.notObservedCalls.map((c) => [c.eventTicker, c.reason])).toEqual([['E1', 'read-failed']]);
    h.svc.stop();
  });

  it('lets stop end every waiting job without a row or a timer', async () => {
    const { h, reads } = burst(6);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    h.svc.stop();
    await advance(100);
    expect(reads).toHaveLength(4);
    expect(h.saved).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('frees the places of reads that were aborted by a stop, so a restart is not starved', async () => {
    const { h, reads } = burst(6);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    h.svc.stop(); // the 4 reads ignore the abort and never answer
    await h.svc.start();
    await advance(0);
    expect(reads).toHaveLength(8); // the restart's first four got places although the old reads never finished, and no waiting read was left in the queue
  });
});

describe('a store check that fails', () => {
  it('counts as "not stored": the read goes ahead and is saved, and the log holds only a fixed phrase', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    h.deps.hasSnapshot = vi.fn(async () => {
      throw new Error('db down E1');
    });
    await h.svc.start();
    await advance(41);
    expect(h.takes).toHaveLength(1);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    expect(h.logs).toEqual(['store check failed']);
    h.svc.stop();
  });

  it('does not turn a failed "not observed" save into success: the row is kept and written once the store answers', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    const real = h.deps.hasSnapshot;
    h.deps.hasSnapshot = vi.fn(async () => {
      throw new Error('db down');
    });
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000); // a late timer, so the job's work is a gap
    await advance(40);
    expect(h.saved).toEqual([]);
    h.deps.hasSnapshot = real;
    await advance(RETRY_PASS_MS / 1000);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[60, 'closed']]);
    h.svc.stop();
  });
});

describe('a job that is cancelled during its store check does not queue for a read place', () => {
  /** Five events due at once: four reads fill the places, and the fifth job's store check waits for the test. */
  async function fifthWaitsAtTheStoreCheck() {
    const h = eventsHarness(['E1', 'E2', 'E3', 'E4', 'E5'], T0 + 100, 60);
    const reads = waitingReads(h);
    const real = h.deps.hasSnapshot;
    let first = true;
    let answer!: (stored: boolean) => void;
    h.deps.hasSnapshot = vi.fn((key: string) => {
      if (key === rowKey('E5', 60, T0 + 100) && first) {
        first = false;
        return new Promise<boolean>((resolve) => (answer = resolve));
      }
      return real(key);
    });
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(1); // only the next listing
    return { h, reads, answer: (stored: boolean) => answer(stored) };
  }

  it('when its event is no longer wanted', async () => {
    const { h, reads, answer } = await fifthWaitsAtTheStoreCheck();
    h.state.followed = []; // no change is heard: only the re-check can notice
    answer(false);
    await advance(0);
    expect(vi.getTimerCount()).toBe(1); // a place in the queue would hold a timer until the window ended
    expect(reads).toHaveLength(4);
    h.svc.stop();
  });

  it('when the service was stopped (and started again, with every place taken)', async () => {
    const { h, reads, answer } = await fifthWaitsAtTheStoreCheck();
    h.svc.stop();
    await h.svc.start();
    await advance(0);
    expect(reads).toHaveLength(8); // the new run's first four; its fifth waits for a place, with a timer
    expect(vi.getTimerCount()).toBe(2); // the next listing and that wait
    answer(false);
    await advance(0);
    expect(vi.getTimerCount()).toBe(2); // the old job ended without queueing beside it
    h.svc.stop();
  });
});

describe('a snapshot that a dependency returns outside its window', () => {
  /** The first read returns the snapshot with `bad` applied; the next ones return a good one. */
  function firstOneBad(horizonSec: number, bad: Partial<TrackSnapshot>) {
    const h = eventsHarness(['E1'], T0 + 100, horizonSec);
    let n = 0;
    h.takeSnapshot.mockImplementation(async (eventTicker, seriesTicker, hz, closeTs) => {
      h.takes.push({ eventTicker, horizonSec: hz, at: Date.now() });
      n += 1;
      return n === 1 ? { ...snap(eventTicker, seriesTicker, hz, closeTs), ...bad } : snap(eventTicker, seriesTicker, hz, closeTs);
    });
    return h;
  }

  it('refuses one taken more than 10 seconds after the horizon, as a failed attempt that is tried again', async () => {
    const h = firstOneBad(60, { takenTs: T0 + 51 }); // the horizon is T0 + 40
    await h.svc.start();
    await advance(60);
    expect(h.takes).toHaveLength(2);
    expect(h.saved.map((s) => s.takenTs)).toEqual([T0 + 42]);
    expect(h.logs).toEqual(['snapshot attempt failed']);
    h.svc.stop();
  });

  it('accepts one taken exactly 10 seconds after the horizon', async () => {
    const h = firstOneBad(60, { takenTs: T0 + 50 });
    await h.svc.start();
    await advance(60);
    expect(h.takes).toHaveLength(1);
    expect(h.saved.map((s) => s.takenTs)).toEqual([T0 + 50]);
    h.svc.stop();
  });

  it('refuses one taken at its own close, and accepts one taken a second before it', async () => {
    const atClose = firstOneBad(5, { takenTs: T0 + 100 }); // the horizon is T0 + 95
    await atClose.svc.start();
    await advance(100);
    expect(atClose.takes).toHaveLength(2);
    expect(atClose.saved.map((s) => s.takenTs)).toEqual([T0 + 97]);
    atClose.svc.stop();
    vi.setSystemTime(T0 * 1000);
    const before = firstOneBad(5, { takenTs: T0 + 99 });
    await before.svc.start();
    await advance(100);
    expect(before.takes).toHaveLength(1);
    expect(before.saved.map((s) => s.takenTs)).toEqual([T0 + 99]);
    before.svc.stop();
  });

  it('refuses one taken at the close the snapshot itself reports, or at the close planned for the job', async () => {
    const earlier = firstOneBad(5, { closeTs: T0 + 97, takenTs: T0 + 97 });
    await earlier.svc.start();
    await advance(100);
    expect(earlier.takes).toHaveLength(2);
    expect(earlier.saved.map((s) => s.takenTs)).toEqual([T0 + 97]);
    earlier.svc.stop();
    vi.setSystemTime(T0 * 1000);
    const later = firstOneBad(5, { closeTs: T0 + 200, takenTs: T0 + 100 });
    await later.svc.start();
    await advance(100);
    expect(later.takes).toHaveLength(2);
    expect(later.saved.map((s) => s.takenTs)).toEqual([T0 + 97]);
    later.svc.stop();
  });
});

describe('a throw leaves no half-built state', () => {
  it('a followed list with a broken entry leaves the start undone, and it can be started again', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    const real = h.deps.followed;
    h.deps.followed = () => [null as unknown as FollowedSeries];
    await expect(h.svc.start()).resolves.toBeUndefined();
    expect(h.followedListenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.logs).toEqual(['start failed']);
    h.deps.followed = real;
    await h.svc.start();
    await advance(41);
    expect(h.takes).toHaveLength(1);
    h.svc.stop();
  });

  it('a timer that cannot be armed for the 60-second pass does not leave the drain marked as running', async () => {
    const h = eventsHarness([], T0 + 100, 60);
    h.state.listings[SER] = new Error('down');
    const realSetTimer = h.deps.setTimer;
    let failOnce = true;
    h.deps.setTimer = (fn, ms) => {
      if (ms === RETRY_PASS_MS && failOnce) {
        failOnce = false;
        throw new Error('no timer');
      }
      return realSetTimer(fn, ms);
    };
    await expect(h.svc.start()).resolves.toBeUndefined();
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    h.state.listings[SER] = [listed('E1', T0 + 2000)];
    h.changeOpen(); // a request now must start a pass of its own
    await advance(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    h.svc.stop();
  });
});

describe('a job that is stopped or no longer wanted does not ask the store', () => {
  it('a retry that wakes after a stop ends without a store check', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    h.takeSnapshot.mockRejectedValue(new Error('read failed'));
    await h.svc.start();
    await advance(40); // the first try fails; the next is due in 2 seconds
    expect(h.takeSnapshot).toHaveBeenCalledTimes(1);
    const asked = vi.mocked(h.deps.hasSnapshot).mock.calls.length;
    h.svc.stop();
    await advance(5);
    expect(vi.mocked(h.deps.hasSnapshot).mock.calls.length).toBe(asked);
    expect(h.takeSnapshot).toHaveBeenCalledTimes(1);
  });

  it('a timer that fires for a series that is no longer followed ends without a store check', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    await h.svc.start();
    h.state.followed = []; // no change is heard
    await advance(41);
    expect(vi.mocked(h.deps.hasSnapshot)).not.toHaveBeenCalled();
    expect(h.takes).toEqual([]);
    h.svc.stop();
  });

  it('a store check that fails after a stop is not logged', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    let fail!: (e: Error) => void;
    h.deps.hasSnapshot = vi.fn(() => new Promise<boolean>((_, reject) => (fail = reject)));
    await h.svc.start();
    await advance(40);
    h.svc.stop();
    fail(new Error('db down'));
    await advance(1);
    expect(h.logs).toEqual([]);
    expect(h.takes).toEqual([]);
  });
});

describe('the queue for a read place', () => {
  const six = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6'];
  const order = (h: ReturnType<typeof harness>): unknown[] => h.takeSnapshot.mock.calls.map((c) => c[0]);

  it('serves the waiting reads in the order they came', async () => {
    const h = eventsHarness(six, T0 + 100, 60);
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    expect(order(h)).toEqual(['E1', 'E2', 'E3', 'E4']);
    reads[0]!.release();
    await advance(0);
    expect(order(h)).toEqual(['E1', 'E2', 'E3', 'E4', 'E5']);
    reads[1]!.release();
    await advance(0);
    expect(order(h)).toEqual(['E1', 'E2', 'E3', 'E4', 'E5', 'E6']);
    h.svc.stop();
  });

  it('a waiting read still gets a place that frees exactly 10 seconds after its horizon', async () => {
    const h = eventsHarness(['E1', 'E2', 'E3', 'E4', 'E5'], T0 + 100, 60);
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(50); // T0 + 50: the last millisecond a read may start
    expect(order(h)).toEqual(['E1', 'E2', 'E3', 'E4']);
    reads[0]!.release();
    await advance(0);
    expect(order(h)).toEqual(['E1', 'E2', 'E3', 'E4', 'E5']);
    expect(h.notObservedCalls).toEqual([]);
    h.svc.stop();
  });

  it('a waiting read near its close gives up at the close, not 10 seconds after its horizon', async () => {
    const h = eventsHarness(['E1', 'E2', 'E3', 'E4', 'E5'], T0 + 100, 5); // the horizon is T0 + 95, five seconds before the close
    waitingReads(h);
    await h.svc.start();
    await advance(95);
    expect(order(h)).toEqual(['E1', 'E2', 'E3', 'E4']);
    await advance(5); // T0 + 100: the close
    expect(h.notObservedCalls.map((c) => [c.eventTicker, c.reason, c.takenTs])).toEqual([['E5', 'read-failed', T0 + 100]]);
    h.svc.stop();
  });

  it('a read that gave up its place in the queue is not served later, and does not take a place', async () => {
    const early = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6'].map((t) => listed(t, T0 + 100));
    const later = ['F1', 'F2', 'F3', 'F4'].map((t) => listed(t, T0 + 200));
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [...early, ...later] }, horizonsOverride: [60] });
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    await advance(11); // E5 and E6 give up at T0 + 50
    expect(h.notObservedCalls.map((c) => c.eventTicker)).toEqual(['E5', 'E6']);
    for (const r of reads) r.release(); // each freed place must go to nobody
    await advance(0);
    expect(reads).toHaveLength(4);
    await advance(89); // T0 + 140: the horizon of F1 to F4
    expect(reads).toHaveLength(8); // all four of them got a place
    h.svc.stop();
  });

  it('a waiting job that is cancelled leaves the queue, so no later release is spent on it', async () => {
    const waiting = ['W1', 'W2'].map((t) => listed(t, T0 + 105)); // their horizon is T0 + 45, after the holders'
    const holders = ['H1', 'H2', 'H3', 'H4'].map((t) => listed(t, T0 + 100)); // T0 + 40
    const later = ['G1', 'G2', 'G3', 'G4'].map((t) => listed(t, T0 + 200)); // T0 + 140
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [...waiting, ...holders, ...later] }, horizonsOverride: [60] });
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(45);
    expect(order(h)).toEqual(['H1', 'H2', 'H3', 'H4']); // W1 and W2 wait, and come first when the jobs are cancelled
    h.svc.stop();
    // The holders' horizon passed 5 seconds ago, within its window, so a start would read them again: they count as stored here.
    for (const t of ['H1', 'H2', 'H3', 'H4']) h.stored.add(rowKey(t, 60, T0 + 100));
    await h.svc.start(); // the horizon of W1 and W2 is this very second
    await advance(0);
    expect(order(h)).toEqual(['H1', 'H2', 'H3', 'H4', 'W1', 'W2']);
    for (const r of reads) r.release();
    await advance(0);
    await advance(95); // T0 + 140
    expect(order(h).slice(6)).toEqual(['G1', 'G2', 'G3', 'G4']); // none of the four places went to a job that had been cancelled
    h.svc.stop();
  });

  it('a place that frees after the window, when the clock jumped, is not used for a read', async () => {
    const h = eventsHarness(['E1', 'E2', 'E3', 'E4', 'E5'], T0 + 100, 60);
    const reads = waitingReads(h);
    let skewSec = 0;
    h.deps.nowMs = () => Date.now() + skewSec * 1000;
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    skewSec = 20; // the machine slept: the clock is past the window (T0 + 50), the timers have not caught up
    reads[0]!.release();
    await advance(0);
    expect(order(h)).toEqual(['E1', 'E2', 'E3', 'E4']);
    expect(h.notObservedCalls.map((c) => [c.eventTicker, c.reason])).toEqual([['E5', 'read-failed']]);
    expect(h.logs).toEqual([]); // not a failed attempt: nothing was tried
    h.svc.stop();
  });

  it('a job waiting for a place whose series was unfollowed does not read when the place frees', async () => {
    const h = eventsHarness(['E1', 'E2', 'E3', 'E4', 'E5'], T0 + 100, 60);
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(4);
    h.state.followed = []; // no change is heard
    reads[0]!.release();
    await advance(0);
    expect(reads).toHaveLength(4);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });
});

describe('a job whose read is still open is left alone by a pass after its window', () => {
  // Horizon 1960 before a close at T0 + 2000: the read starts at T0 + 40, its window is over at T0 + 50, and the full listing at
  // T0 + 900 no longer has the event.
  async function readHeldPastWindow() {
    const h = eventsHarness(['E1'], T0 + 2000, 1960);
    const reads = waitingReads(h);
    await h.svc.start();
    await advance(40);
    expect(reads).toHaveLength(1);
    h.state.listings[SER] = []; // a complete listing, without the event
    await advance(RELIST_MS / 1000); // the pass runs with the window long over
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    return { h, reads };
  }

  it('does not abort the read or write "closed", and the snapshot is saved when the read ends', async () => {
    const { h, reads } = await readHeldPastWindow();
    expect((h.takeSnapshot.mock.calls[0]![4] as AbortSignal).aborted).toBe(false);
    expect(h.saved).toEqual([]);
    reads[0]!.release();
    await advance(1);
    expect(h.saved.map((s) => [s.observed, s.notObservedReason])).toEqual([[true, null]]);
    h.svc.stop();
  });

  it('writes the job\'s own "read-failed" row when the read then fails, and never "closed"', async () => {
    const { h, reads } = await readHeldPastWindow();
    expect((h.takeSnapshot.mock.calls[0]![4] as AbortSignal).aborted).toBe(false);
    expect(h.saved).toEqual([]);
    reads[0]!.fail();
    await advance(1);
    expect(h.saved.map((s) => [s.observed, s.notObservedReason])).toEqual([[false, 'read-failed']]);
    h.svc.stop();
  });
});
