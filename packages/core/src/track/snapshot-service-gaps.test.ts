import { describe, expect, it, vi } from 'vitest';
import {
  RELIST_MS,
  RETRY_PASS_MS,
} from './snapshot-service';
import {
  T0,
  SER,
  rowKey,
  listed,
  harness,
  advance,
  eventsHarness,
  useFakeClock,
} from './snapshot-service-test-support';

useFakeClock();

describe('not observed at start', () => {
  it('records the horizons that passed after the series was followed, as closed, and plans the future ones', async () => {
    const close = T0 + 100;
    // horizons 200, 150, 60 fall at T0 - 100, T0 - 50, T0 + 40
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 75 }],
      listings: { [SER]: [listed('E1', close)] },
      horizonsOverride: [200, 150, 60],
    });
    await h.svc.start();
    // the 200 passed before the series was followed: no row; the 150 passed after: one
    expect(h.saved.map((s) => [s.horizonSec, s.observed, s.notObservedReason])).toEqual([[150, false, 'closed']]);
    expect(h.notObservedCalls[0]).toMatchObject({ eventTicker: 'E1', seriesTicker: SER, closeTs: close, takenTs: T0, reason: 'closed' });
    await advance(50);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    h.svc.stop();
  });

  it('records every passed horizon when the series was followed long ago', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [200, 150, 60],
    });
    await h.svc.start();
    expect(h.saved.map((s) => s.horizonSec).sort((a, b) => a - b)).toEqual([150, 200]);
    h.svc.stop();
  });

  it('skips a horizon that already has a row', async () => {
    const close = T0 + 100;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }],
      listings: { [SER]: [listed('E1', close)] },
      horizonsOverride: [200, 150],
      stored: [rowKey('E1', 200, close)],
    });
    await h.svc.start();
    expect(h.saved.map((s) => s.horizonSec)).toEqual([150]);
    h.svc.stop();
  });

  it('never records one for an event open only in a view', async () => {
    const close = T0 + 100;
    const h = harness({
      open: ['EV'],
      infos: { EV: { seriesTicker: 'KXOTHER', markets: [{ openTs: null, closeTs: close }] } },
      horizonsOverride: [200, 150, 60],
    });
    await h.svc.start();
    expect(h.saved).toEqual([]);
    await advance(50);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    h.svc.stop();
  });

  it('does not record a horizon before the markets opened', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }],
      listings: { [SER]: [listed('E1', T0 + 100, T0 - 60)] },
      horizonsOverride: [200, 150, 60],
    });
    await h.svc.start();
    // 200 and 150 fall at T0 - 100 and T0 - 50: only the second is after the open at T0 - 60
    expect(h.saved.map((s) => s.horizonSec)).toEqual([150]);
    h.svc.stop();
  });

  it('records the gaps of a series whose first listing failed once it is listed, and never twice', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 5000 }], horizonsOverride: [3000] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start();
    expect(h.saved).toEqual([]);
    // The listing keeps failing; the next try is the regular tick at T0 + 900. E1's horizon (3000 s before a close at T0 + 2000,
    // so T0 - 1000) passed before improvedbroccoli started.
    h.state.listings[SER] = [listed('E1', T0 + 2000)];
    await advance(900);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[3000, 'closed']]);
    await advance(RELIST_MS / 1000);
    expect(h.saved).toHaveLength(1);
    h.svc.stop();
  });

  it('records a horizon that passed while improvedbroccoli was running as read-failed, not closed, when the first listing came late', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], horizonsOverride: [100] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start();
    // The 100 s horizon of a close at T0 + 950 falls at T0 + 850, while the service runs; its retry window is over (T0 + 860) when
    // the listing works again at the next pass, at T0 + 900 (the failed passes are repeated every 60 seconds).
    await advance(870);
    h.state.listings[SER] = [listed('E1', T0 + 950)];
    await advance(30);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[100, 'read-failed']]);
    expect(h.takes).toEqual([]);
    h.svc.stop();
  });

  it('of two horizons found by a late first listing, the one before the start is recorded as closed and the one still ahead is left to its timer', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 5000 }], horizonsOverride: [3000, 100] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start();
    h.state.listings[SER] = [listed('E1', T0 + 2000)]; // 3000 fell at T0 - 1000, 100 at T0 + 1900
    await advance(1000);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[3000, 'closed']]);
    h.svc.stop();
  });

  it('a horizon that fell 3 seconds before the start, within its retry window, is read, not recorded as closed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 57)] }, horizonsOverride: [60] });
    await h.svc.start(); // the horizon fell at T0 - 3
    await advance(0);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    expect(h.saved.map((s) => [s.observed, s.notObservedReason])).toEqual([[true, null]]);
    h.svc.stop();
  });

  it('a horizon that fell 11 seconds before the start is recorded as closed and not read', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 49)] }, horizonsOverride: [60] });
    await h.svc.start(); // the horizon fell at T0 - 11
    await advance(5);
    expect(h.takes).toEqual([]);
    expect(h.saved.map((s) => s.notObservedReason)).toEqual(['closed']);
    h.svc.stop();
  });

  it('a horizon within its retry window that fell before the series was followed is not read', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1 }], listings: { [SER]: [listed('E1', T0 + 57)] }, horizonsOverride: [60] });
    await h.svc.start(); // the horizon fell at T0 - 3
    await advance(5);
    expect(h.takes).toEqual([]);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  // The edges of the late-listing rule: each pins one comparison.
  it('a horizon that fell exactly 10 seconds before the pass, the end of its retry window, is still read', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 50)] }, horizonsOverride: [60] });
    await h.svc.start(); // the horizon fell at T0 - 10, and a read may start up to and including T0
    await advance(0);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    expect(h.saved.map((s) => [s.observed, s.notObservedReason])).toEqual([[true, null]]);
    h.svc.stop();
  });

  it('a horizon that fell 10.5 seconds before a late pass is not read, and its row says read-failed, not closed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], horizonsOverride: [100] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start();
    // The 100 s horizon of a close at T0 + 200 falls at T0 + 100. The pass that lists it runs 10.5 seconds later: a read could not
    // start, so no job is made for it; a job made anyway would find its window over and write "closed" (the machine was not off).
    h.state.listings[SER] = [listed('E1', T0 + 200)];
    vi.setSystemTime((T0 + 110.5) * 1000);
    h.changeOpen();
    await advance(0);
    expect(h.takes).toEqual([]);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[100, 'read-failed']]);
    h.svc.stop();
  });

  it('a horizon that fell exactly when the series was followed is not read: only a horizon strictly after the follow is', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 3 }], listings: { [SER]: [listed('E1', T0 + 57)] }, horizonsOverride: [60] });
    await h.svc.start(); // the horizon fell at T0 - 3, the same second as the follow
    await advance(5);
    expect(h.takes).toEqual([]);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('a horizon of an event open only in a view, within its retry window when the pass runs, is read', async () => {
    // No followed series at all: the rule about the follow does not apply to a view-only event, so its horizon is not left unread.
    const h = harness({
      open: ['EV'],
      infos: { EV: { seriesTicker: 'KXOTHER', markets: [{ openTs: null, closeTs: T0 + 57 }] } },
      horizonsOverride: [60],
    });
    await h.svc.start(); // the horizon fell at T0 - 3
    await advance(0);
    expect(h.takes.map((t) => [t.eventTicker, t.horizonSec])).toEqual([['EV', 60]]);
    expect(h.saved.map((s) => [s.observed, s.notObservedReason])).toEqual([[true, null]]);
    h.svc.stop();
  });

  it('a missed horizon at the very second the service started is recorded as read-failed: only one before the start is closed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], horizonsOverride: [100] });
    h.state.listings[SER] = new Error('down');
    await h.svc.start(); // the service starts at T0; the horizon of a close at T0 + 100 falls at T0, the same second
    h.state.listings[SER] = [listed('E1', T0 + 100)];
    await advance(RETRY_PASS_MS / 1000 + 1); // the first pass that lists it: its retry window is long over
    expect(h.takes).toEqual([]);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[100, 'read-failed']]);
    h.svc.stop();
  });
});

describe('a "not observed" row from a job that could not be saved', () => {
  /** A late timer, so the job's work is a "not observed" row. */
  async function lateJob() {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    h.save.mockRejectedValueOnce(new Error('disk'));
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000);
    await advance(40);
    return h;
  }

  it('is saved at the next pass, once', async () => {
    const h = await lateJob();
    expect(h.saved).toEqual([]);
    h.changeOpen();
    await advance(1);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[60, 'closed']]);
    h.changeOpen();
    await advance(1);
    expect(h.saved).toHaveLength(1);
    h.svc.stop();
  });

  it('is dropped when the series is unfollowed before that pass', async () => {
    const h = await lateJob();
    h.state.followed = [];
    h.changeFollowed();
    await advance(1);
    h.changeOpen();
    await advance(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('is not kept across a stop and a restart', async () => {
    const h = await lateJob();
    h.svc.stop();
    // followed after the horizon, so the start's own missed-horizon pass has nothing to record; only a kept row could be saved
    h.state.followed = [{ seriesTicker: SER, followedAt: T0 + 50 }];
    await h.svc.start();
    await advance(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });
});

describe('a failed "not observed" save asks for the 60-second pass', () => {
  it('a job gap that could not be saved is written by the pass 60 seconds later, not at the 15-minute listing', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    h.save.mockRejectedValueOnce(new Error('disk'));
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000);
    await advance(40);
    expect(h.saved).toEqual([]);
    expect(vi.getTimerCount()).toBe(2); // the next listing and the 60-second pass
    await advance(RETRY_PASS_MS / 1000);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[60, 'closed']]);
    h.svc.stop();
  });

  it('a kept gap that fails again in that pass asks for one more, until it is saved', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    h.save.mockRejectedValueOnce(new Error('disk')).mockRejectedValueOnce(new Error('disk'));
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000);
    await advance(40);
    await advance(RETRY_PASS_MS / 1000);
    expect(h.saved).toEqual([]);
    expect(vi.getTimerCount()).toBe(2);
    await advance(RETRY_PASS_MS / 1000);
    expect(h.saved).toHaveLength(1);
    h.svc.stop();
  });

  it('a missed-horizon row that could not be saved is tried again after 60 seconds, not at the 15-minute listing', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 2000 }], listings: { [SER]: [listed('E1', T0 + 2000)] }, horizonsOverride: [3000] });
    h.save.mockRejectedValueOnce(new Error('disk'));
    await h.svc.start();
    expect(h.saved).toEqual([]);
    await advance(RETRY_PASS_MS / 1000);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[3000, 'closed']]);
    h.svc.stop();
  });
});

describe('a "not observed" row that could not be saved: what keeps it and what does not', () => {
  it('is not kept when its save fails after a stop', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    let fail!: (e: Error) => void;
    h.save.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000); // a late timer, so the job's work is a gap
    await advance(40);
    h.svc.stop();
    fail(new Error('disk'));
    await advance(1);
    // followed after the horizon, so the start's own missed-horizon pass has nothing to record; only a kept row could be saved
    h.state.followed = [{ seriesTicker: SER, followedAt: T0 + 50 }];
    await h.svc.start();
    await advance(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('is not kept when it was skipped because its series was unfollowed: following it again does not write it', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    let answer!: (stored: boolean) => void;
    let first = true;
    h.deps.hasSnapshot = vi.fn(() => {
      if (!first) return Promise.resolve(false);
      first = false;
      return new Promise<boolean>((resolve) => (answer = resolve));
    });
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000);
    await advance(40);
    h.state.followed = []; // no change is heard
    answer(false);
    await advance(1);
    h.state.followed = [{ seriesTicker: SER, followedAt: T0 }];
    h.changeFollowed();
    await advance(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('is not asked about again once it is saved', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    h.save.mockRejectedValueOnce(new Error('disk'));
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000);
    await advance(40);
    h.changeOpen();
    await advance(1);
    expect(h.saved).toHaveLength(1);
    const asked = vi.mocked(h.deps.hasSnapshot).mock.calls.length;
    h.changeOpen();
    await advance(1);
    expect(vi.mocked(h.deps.hasSnapshot).mock.calls.length).toBe(asked);
    h.svc.stop();
  });

  it('a horizon within its retry window that has a row waiting to be saved is not given a second job: the row is saved, nothing is read again', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60); // the horizon falls at T0 + 40, its window ends at T0 + 50
    h.takeSnapshot.mockImplementation(async (eventTicker, _seriesTicker, horizonSec) => {
      h.takes.push({ eventTicker, horizonSec, at: Date.now() });
      throw new Error('read failed');
    });
    h.save.mockRejectedValueOnce(new Error('disk')); // the job's "read-failed" row, written at T0 + 50, can't be saved
    await h.svc.start();
    await advance(50);
    await advance(0);
    expect(h.saved).toEqual([]);
    const reads = h.takes.length;
    h.changeOpen(); // a pass at T0 + 50: the horizon is still within its window, but its gap is already waiting
    await advance(0);
    expect(h.takes).toHaveLength(reads);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[60, 'read-failed']]);
    h.svc.stop();
  });

  it('a 60-second pass that cannot be armed is logged and does not fail the job', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60);
    h.save.mockRejectedValueOnce(new Error('disk'));
    const realSetTimer = h.deps.setTimer;
    h.deps.setTimer = (fn, ms) => {
      if (ms === RETRY_PASS_MS) throw new Error('no timer');
      return realSetTimer(fn, ms);
    };
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000);
    await advance(40);
    expect(h.logs).toContain('retry pass not scheduled');
    h.svc.stop();
  });
});

describe('a kept gap keeps its own reason when a missed-horizon row wants the same key', () => {
  it('writes the job\'s "read-failed" row, not "closed", when the series is still waiting for its missed rows', async () => {
    // A partial listing keeps the series pending for its missed rows, and the event stays planned (it closes at T0 + 2000).
    const h = eventsHarness(['E1'], T0 + 2000, 1960); // the horizon falls at T0 + 40, its window ends at T0 + 50
    h.state.skipped[SER] = 1;
    h.takeSnapshot.mockRejectedValue(new Error('read failed'));
    h.save.mockRejectedValueOnce(new Error('disk')); // the job's own "read-failed" row can't be saved
    await h.svc.start();
    await advance(40);
    await advance(15); // every try has failed and the window is over
    expect(h.saved).toEqual([]);
    await advance(RETRY_PASS_MS / 1000); // the 60-second pass: the missed loop and the kept row both want the key
    expect(h.saved.map((s) => [s.eventTicker, s.horizonSec, s.notObservedReason])).toEqual([['E1', 1960, 'read-failed']]);
    h.svc.stop();
  });

  it('keeps the job\'s "closed" row when the missed loop would have written "read-failed" for the same key', async () => {
    // The reasons must differ for the test to tell the writers apart: a late timer's row is "closed", while the missed loop gives
    // "read-failed" to a horizon that passed after the start.
    const h = eventsHarness(['E1'], T0 + 2000, 1960); // the horizon falls at T0 + 40
    h.state.skipped[SER] = 1; // partial: the series stays pending for its missed rows
    h.save.mockRejectedValueOnce(new Error('disk')); // the late timer's "closed" row can't be saved
    await h.svc.start();
    vi.setSystemTime((T0 + 20) * 1000); // the timer fires at T0 + 60, 20 seconds after the horizon, never tried
    await advance(40);
    expect(h.takes).toEqual([]);
    expect(h.saved).toEqual([]);
    await advance(RETRY_PASS_MS / 1000 + 1); // the 60-second pass: the missed loop and the kept row both want the key
    expect(h.saved.map((s) => [s.eventTicker, s.horizonSec, s.notObservedReason])).toEqual([['E1', 1960, 'closed']]);
    h.svc.stop();
  });
});

describe('what the log carries, and a logger that throws', () => {
  // Tickers that no fixed phrase contains, so a line holding one is found by a plain search.
  const SECRET_EVENT = 'KXSECRETEV-26NOV22';
  const SECRET_SERIES = 'KXSECRETSER';

  it('says "event lookup failed" and nothing else when the lookup of an event open in a view throws, with no ticker or error text', async () => {
    const h = harness({ followed: [], open: [SECRET_EVENT] });
    h.eventInfo.mockRejectedValueOnce(new Error(`the lookup of ${SECRET_EVENT} failed: down`));
    await h.svc.start();
    expect(h.eventInfo).toHaveBeenCalledTimes(1);
    expect(h.logs).toEqual(['event lookup failed']);
    expect(h.logs.some((l) => l.includes(SECRET_EVENT) || l.includes('down'))).toBe(false);
    h.svc.stop();
  });

  it('says "not-observed row failed" and nothing else when a missed horizon\'s row cannot be saved, with no ticker or error text', async () => {
    const h = harness({
      followed: [{ seriesTicker: SECRET_SERIES, followedAt: T0 - 1000 }],
      listings: { [SECRET_SERIES]: [listed(SECRET_EVENT, T0 + 100, null, SECRET_SERIES)] },
      horizonsOverride: [150], // falls at T0 - 50, after the follow: a "closed" row
    });
    h.save.mockRejectedValueOnce(new Error(`disk full for ${SECRET_EVENT} of ${SECRET_SERIES}`));
    await h.svc.start();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.logs).toEqual(['not-observed row failed']);
    expect(h.logs.some((l) => l.includes(SECRET_EVENT) || l.includes(SECRET_SERIES) || l.includes('disk'))).toBe(false);
    h.svc.stop();
  });

  it('keeps reading and saving when the logger throws on every call', async () => {
    const h = eventsHarness(['E1'], T0 + 100, 60); // the horizon falls at T0 + 40, its retry window ends at T0 + 50
    const logger = vi.fn((_message: string): void => {
      throw new Error('the logger is down');
    });
    h.deps.log = logger;
    h.takeSnapshot.mockRejectedValueOnce(new Error('read failed')); // the first try fails and is logged: the throw must not end the job
    await h.svc.start();
    await advance(40);
    expect(logger).toHaveBeenCalledWith('snapshot attempt failed');
    expect(h.saved).toEqual([]);
    await advance(5); // the retry, 2 seconds after the failure, reads and saves
    expect(h.takeSnapshot).toHaveBeenCalledTimes(2);
    expect(h.saved.map((s) => [s.eventTicker, s.horizonSec, s.observed])).toEqual([['E1', 60, true]]);
    h.svc.stop();
  });
});
