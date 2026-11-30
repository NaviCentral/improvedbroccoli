import { describe, expect, it, vi } from 'vitest';
import {
  MAX_TIMER_MS,
  RELIST_MS,
  RETRY_PASS_MS,
  type ListedEvent,
} from './snapshot-service';
import {
  T0,
  SER,
  rowKey,
  listed,
  harness,
  advance,
  failingRead,
  useFakeClock,
} from './snapshot-service-test-support';

useFakeClock();

describe('timers per horizon', () => {
  it('takes one snapshot at each overridden horizon, at its time and not before', async () => {
    const close = T0 + 100;
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', close)] }, horizonsOverride: [60, 30] });
    await h.svc.start();
    await advance(39);
    expect(h.takes).toEqual([]);
    await advance(1);
    expect(h.takes.map((t) => [t.horizonSec, t.at])).toEqual([[60, (T0 + 40) * 1000]]);
    await advance(30);
    expect(h.takes.map((t) => [t.horizonSec, t.at])).toEqual([
      [60, (T0 + 40) * 1000],
      [30, (T0 + 70) * 1000],
    ]);
    expect(h.saved.map((s) => [s.horizonSec, s.observed])).toEqual([
      [60, true],
      [30, true],
    ]);
    // The override replaces the series' frequency, so Kalshi isn't asked for it.
    expect(h.seriesFrequency).not.toHaveBeenCalled();
    h.svc.stop();
  });

  it('takes the horizons from the series frequency when there is no override, and asks for the frequency once per series', async () => {
    // hourly: 30 min, 15 min, 1 min and the 30-second last quote, all before the close
    const close = T0 + 2000;
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', close)] }, frequency: 'hourly' });
    await h.svc.start();
    await advance(200);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([1800]);
    await advance(900);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([1800, 900]);
    await advance(870);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([1800, 900, 60, 30]);
    // a re-listing happened in between (every 15 minutes), and the frequency was still asked for once
    expect(h.listSeriesEvents.mock.calls.length).toBeGreaterThan(1);
    expect(h.seriesFrequency).toHaveBeenCalledTimes(1);
    h.svc.stop();
  });

  it('skips a horizon that falls before the markets open', async () => {
    const close = T0 + 100;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', close, T0 + 50)] },
      horizonsOverride: [60, 30],
    });
    await h.svc.start();
    await advance(200);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([30]);
    h.svc.stop();
  });

  it('skips a horizon that falls before the last of the markets has opened (docs/track-record.md: an event\'s open is its markets\' latest open)', async () => {
    const e: ListedEvent = {
      eventTicker: 'E1',
      seriesTicker: SER,
      markets: [
        { openTs: T0 + 10, closeTs: T0 + 100 },
        { openTs: T0 + 50, closeTs: T0 + 100 },
      ],
    };
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [e] }, horizonsOverride: [60, 30] });
    await h.svc.start();
    await advance(200);
    // 60 falls at T0 + 40, after the first market opened but before the second did
    expect(h.takes.map((t) => t.horizonSec)).toEqual([30]);
    h.svc.stop();
  });

  it('plans from the earliest close among an event\'s markets', async () => {
    const e: ListedEvent = { eventTicker: 'E1', seriesTicker: SER, markets: [{ openTs: null, closeTs: T0 + 200 }, { openTs: null, closeTs: T0 + 100 }] };
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [e] }, horizonsOverride: [30] });
    await h.svc.start();
    await advance(69);
    expect(h.takes).toEqual([]);
    await advance(1);
    expect(h.takes).toHaveLength(1);
    expect(h.takeSnapshot.mock.calls[0]?.[3]).toBe(T0 + 100);
    h.svc.stop();
  });

  it('arms a horizon weeks away in pieces, so no timer is longer than the limit, and still fires on time', async () => {
    const close = T0 + 2 * 86_400;
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', close)] }, horizonsOverride: [30] });
    await h.svc.start();
    expect(Math.max(...h.timerDelays)).toBeLessThanOrEqual(MAX_TIMER_MS);
    await advance(2 * 86_400 - 31);
    expect(h.takes).toEqual([]);
    await advance(1);
    expect(h.takes).toHaveLength(1);
    expect(h.takes[0]?.at).toBe((close - 30) * 1000);
    h.svc.stop();
  });

  it('drops an event whose close has passed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 - 5)] }, horizonsOverride: [60] });
    await h.svc.start();
    await advance(100);
    expect(h.takes).toEqual([]);
    expect(h.save).not.toHaveBeenCalled();
    h.svc.stop();
  });

  it('skips a horizon that already has a row', async () => {
    const close = T0 + 100;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', close)] },
      horizonsOverride: [60, 30],
      stored: [rowKey('E1', 60, close)],
    });
    await h.svc.start();
    await advance(100);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([30]);
    h.svc.stop();
  });
});

describe('re-planning', () => {
  it('starts timers for a series followed later, without rows for anything already past', async () => {
    const close = T0 + 100;
    const h = harness({ listings: { [SER]: [listed('E1', close)] }, horizonsOverride: [200, 60] });
    await h.svc.start();
    expect(h.listSeriesEvents).not.toHaveBeenCalled();
    h.state.followed = [{ seriesTicker: SER, followedAt: T0 + 10 }];
    h.changeFollowed();
    await advance(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    expect(h.saved).toEqual([]);
    await advance(40);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    h.svc.stop();
  });

  it('cancels a series\' timers when it is unfollowed', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [60, 30],
    });
    await h.svc.start();
    await advance(10);
    h.state.followed = [];
    h.changeFollowed();
    await advance(200);
    expect(h.takes).toEqual([]);
    h.svc.stop();
  });

  it('keeps an unfollowed series\' event that is also open in a view', async () => {
    const close = T0 + 100;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', close), listed('E2', close)] },
      infos: { E1: { seriesTicker: SER, markets: [{ openTs: null, closeTs: close }] } },
      horizonsOverride: [60],
    });
    await h.svc.start();
    h.state.open = ['E1'];
    h.changeOpen();
    await advance(1);
    h.state.followed = [];
    h.changeFollowed();
    await advance(100);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['E1']);
    h.svc.stop();
  });

  it('starts timers for an event that is opened in a view, and cancels them when it closes', async () => {
    const close = T0 + 100;
    const h = harness({ infos: { EV: { seriesTicker: 'KXOTHER', markets: [{ openTs: null, closeTs: close }] } }, horizonsOverride: [60, 30] });
    await h.svc.start();
    h.state.open = ['EV'];
    h.changeOpen();
    await advance(41);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    h.state.open = [];
    h.changeOpen();
    await advance(100);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    h.svc.stop();
  });

  it('keeps one timer per horizon through repeated changes', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      infos: { E1: { seriesTicker: SER, markets: [{ openTs: null, closeTs: T0 + 100 }] } },
      horizonsOverride: [60],
    });
    await h.svc.start();
    for (let i = 0; i < 3; i += 1) {
      h.state.open = i % 2 === 0 ? ['E1'] : [];
      h.changeOpen();
      h.changeFollowed();
      await advance(1);
    }
    await advance(100);
    expect(h.takes).toHaveLength(1);
    expect(h.saved).toHaveLength(1);
    h.svc.stop();
  });

  it('lists only the newly followed series on a change, not all of them', async () => {
    const h = harness({
      followed: [{ seriesTicker: 'A', followedAt: T0 }],
      listings: { A: [listed('EA', T0 + 100, null, 'A')], B: [listed('EB', T0 + 100, null, 'B')] },
      horizonsOverride: [60],
    });
    await h.svc.start();
    expect(h.listSeriesEvents.mock.calls.map((c) => c[0])).toEqual(['A']);
    h.state.followed = [
      { seriesTicker: 'A', followedAt: T0 },
      { seriesTicker: 'B', followedAt: T0 },
    ];
    h.changeFollowed();
    await advance(1);
    expect(h.listSeriesEvents.mock.calls.map((c) => c[0])).toEqual(['A', 'B']);
    h.svc.stop();
  });

  it('lists the series one at a time', async () => {
    const h = harness({
      followed: ['A', 'B', 'C', 'D'].map((s) => ({ seriesTicker: s, followedAt: T0 })),
      listings: {},
      horizonsOverride: [60],
    });
    await h.svc.start();
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(4);
    expect(h.maxActiveListings()).toBe(1);
    h.svc.stop();
  });
});

describe('the 15-minute listing', () => {
  it('lists again every 15 minutes and plans events that have appeared, without duplicating the old ones', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 3000)] },
      horizonsOverride: [30],
    });
    await h.svc.start();
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    expect(RELIST_MS).toBe(15 * 60_000);
    await advance(899);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    h.state.listings[SER] = [listed('E1', T0 + 3000), listed('E2', T0 + 1500)];
    await advance(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    await advance(RELIST_MS / 1000);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(3);
    await advance(3000);
    expect(h.takes.map((t) => t.eventTicker).sort()).toEqual(['E1', 'E2']);
    h.svc.stop();
  });

  it('survives a failed first listing, and plans at the next tick', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], horizonsOverride: [30] });
    h.state.listings[SER] = new Error('down');
    await expect(h.svc.start()).resolves.toBeUndefined();
    expect(h.logs).toContain('series listing failed');
    h.state.listings[SER] = [listed('E1', T0 + 1000)];
    await advance(RELIST_MS / 1000);
    await advance(1000);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['E1']);
    h.svc.stop();
  });

  it('keeps the timers it has when a later listing fails', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + 2000)] },
      horizonsOverride: [30],
    });
    await h.svc.start();
    h.state.listings[SER] = new Error('down');
    await advance(RELIST_MS / 1000 + 1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(2);
    await advance(2000 - RELIST_MS / 1000);
    expect(h.takes.map((t) => t.eventTicker)).toEqual(['E1']);
    h.svc.stop();
  });

  it('survives a failed lookup of a view-only event, and a frequency that can\'t be read', async () => {
    const close = T0 + 2000;
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', close)] },
      open: ['EV'],
      frequency: 'daily',
    });
    h.eventInfo.mockRejectedValueOnce(new Error('down'));
    h.seriesFrequency.mockRejectedValueOnce(new Error('down'));
    await expect(h.svc.start()).resolves.toBeUndefined();
    expect(h.takes).toEqual([]);
    await advance(RETRY_PASS_MS / 1000);
    expect(h.seriesFrequency).toHaveBeenCalledTimes(2); // the failure wasn't remembered: the pass that failed was run again
    expect(h.eventInfo).toHaveBeenCalledTimes(2);
    await advance(RELIST_MS / 1000);
    expect(h.seriesFrequency).toHaveBeenCalledTimes(2); // and the answer is kept now
    h.svc.stop();
  });
});

describe('a timer that fires late (the machine slept)', () => {
  it('a horizon more than 10 seconds past when the timer fires is not read: the row says closed, and it was never tried', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    await h.svc.start(); // the horizon falls at T0 + 40
    vi.setSystemTime((T0 + 10.5) * 1000); // the clock jumps, so the timer fires at T0 + 50.5
    await advance(40);
    expect(h.takes).toEqual([]);
    expect(h.saved.map((s) => [s.notObservedReason, s.takenTs])).toEqual([['closed', T0 + 50]]);
  });

  it('a horizon exactly 10 seconds past when the timer fires is still read', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    await h.svc.start();
    vi.setSystemTime((T0 + 10) * 1000);
    await advance(40);
    expect(h.takes).toHaveLength(1);
    expect(h.saved.map((s) => s.observed)).toEqual([true]);
    h.svc.stop();
  });

  it('a retry that wakes after the window is over is not made: the row says the read failed', async () => {
    const h = failingRead(T0 + 100, [60]);
    await h.svc.start();
    await advance(40); // the first try, at the horizon, fails and waits 2 seconds
    expect(h.takes).toHaveLength(1);
    vi.setSystemTime(Date.now() + 9000); // the retry now wakes at T0 + 51, after the window (T0 + 50)
    await advance(2);
    expect(h.takes).toHaveLength(1);
    expect(h.saved.map((s) => s.notObservedReason)).toEqual(['read-failed']);
  });

  it('never tries at the close itself', async () => {
    const close = T0 + 100;
    const h = failingRead(close, [4]); // tries at +0 and +2; the next would fall at the close
    await h.svc.start();
    await advance(100);
    expect(h.takes.map((t) => t.at / 1000 - (close - 4))).toEqual([0, 2]);
    expect(h.saved.map((s) => s.notObservedReason)).toEqual(['read-failed']);
  });
});

describe('the timers left behind', () => {
  it('leaves none when the service stops, and none for a series that is unfollowed', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    await h.svc.start();
    expect(vi.getTimerCount()).toBe(2); // the clock for the next listing, and the horizon
    h.state.followed = [];
    h.changeFollowed();
    await advance(1);
    expect(vi.getTimerCount()).toBe(1);
    h.svc.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a timer never goes past what setTimeout can hold, and a horizon exactly that far away needs one timer', async () => {
    expect(MAX_TIMER_MS).toBeLessThanOrEqual(2 ** 31 - 1);
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('E1', T0 + MAX_TIMER_MS / 1000 + 30)] },
      horizonsOverride: [30],
    });
    await h.svc.start();
    expect(h.timerDelays).toContain(MAX_TIMER_MS);
    expect(h.timerDelays).not.toContain(0);
    await advance(MAX_TIMER_MS / 1000);
    expect(h.takes).toHaveLength(1);
    h.svc.stop();
  });
});

describe('the edges of the planning', () => {
  it('an event that closes this very second is dropped, and one that closes a second later is not', async () => {
    const closing = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0)] }, horizonsOverride: [60] });
    await closing.svc.start();
    expect(closing.saved).toEqual([]);
    closing.svc.stop();
    const later = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 1)] }, horizonsOverride: [60] });
    await later.svc.start();
    expect(later.saved.map((s) => s.notObservedReason)).toEqual(['closed']);
    later.svc.stop();
  });

  it('a horizon that falls this very second is taken, one that fell a second ago is taken too (its window is open), and one that fell 11 s ago is recorded as missed', async () => {
    const now = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 60)] }, horizonsOverride: [60] });
    await now.svc.start();
    await advance(1);
    expect(now.takes.map((t) => t.horizonSec)).toEqual([60]);
    expect(now.notObservedCalls).toEqual([]);
    now.svc.stop();
    vi.setSystemTime(T0 * 1000);
    const ago = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 59)] }, horizonsOverride: [60] });
    await ago.svc.start();
    await advance(5);
    expect(ago.takes.map((t) => t.horizonSec)).toEqual([60]);
    expect(ago.notObservedCalls).toEqual([]);
    ago.svc.stop();
    vi.setSystemTime(T0 * 1000);
    const long = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 49)] }, horizonsOverride: [60] });
    await long.svc.start();
    await advance(5);
    expect(long.takes).toEqual([]);
    expect(long.saved.map((s) => s.notObservedReason)).toEqual(['closed']);
    long.svc.stop();
  });

  it('a horizon at the second the series was followed is not recorded as missed, and one a second after is', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 50 }],
      listings: { [SER]: [listed('E1', T0 + 100)] },
      horizonsOverride: [150, 149], // they fell at T0 - 50 and T0 - 49
    });
    await h.svc.start();
    expect(h.saved.map((s) => s.horizonSec)).toEqual([149]);
    h.svc.stop();
  });

  it('an event with no close plans nothing, and a timer that is armed is kept when a later listing has no close for it', async () => {
    const none: ListedEvent = { eventTicker: 'E1', seriesTicker: SER, markets: [{ openTs: null, closeTs: null }] };
    const empty = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [none] }, horizonsOverride: [60] });
    await empty.svc.start();
    await advance(5000);
    expect(empty.takes).toEqual([]);
    expect(empty.saved).toEqual([]);
    empty.svc.stop();
    vi.setSystemTime(T0 * 1000);

    const close = T0 + 2000;
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', close)] }, horizonsOverride: [60] });
    await h.svc.start();
    h.state.listings[SER] = [none]; // the next listing (T0 + 900) shows no close for it
    await advance(RELIST_MS / 1000);
    await advance(2000 - 60 - RELIST_MS / 1000);
    expect(h.takes.map((t) => t.horizonSec)).toEqual([60]);
    h.svc.stop();
  });

  it('a series whose frequency could not be read at first gets its missed rows once it can', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 864_000 }], listings: { [SER]: [listed('E1', T0 + 1800)] }, frequency: 'daily' });
    h.seriesFrequency.mockRejectedValueOnce(new Error('down'));
    await h.svc.start();
    expect(h.saved).toEqual([]);
    await advance(RELIST_MS / 1000);
    // daily: a day and an hour before the close have passed; 5 minutes and 30 seconds have not
    expect(h.saved.map((s) => s.horizonSec).sort((a, b) => a - b)).toEqual([3600, 86_400]);
    h.svc.stop();
  });

  it('a missed row that could not be saved is tried again at the next listing, and not asked about again once saved', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 2000 }], listings: { [SER]: [listed('E1', T0 + 2000)] }, horizonsOverride: [3000] });
    h.save.mockRejectedValueOnce(new Error('disk'));
    await h.svc.start();
    expect(h.saved).toEqual([]);
    await advance(RELIST_MS / 1000);
    expect(h.saved.map((s) => [s.horizonSec, s.notObservedReason])).toEqual([[3000, 'closed']]);
    const asked = vi.mocked(h.deps.hasSnapshot).mock.calls.length;
    await advance(RELIST_MS / 1000);
    expect(vi.mocked(h.deps.hasSnapshot).mock.calls.length).toBe(asked);
    expect(h.saved).toHaveLength(1);
    h.svc.stop();
  });

  it('a horizon whose read is still being tried is not recorded as missed by a later look', async () => {
    const unplanned: ListedEvent = { eventTicker: 'E2', seriesTicker: SER, markets: [{ openTs: null, closeTs: null }] };
    const h = failingRead(T0 + 100, [60], { followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 100), unplanned] } });
    await h.svc.start(); // E2 can't be planned, so the series' missed horizons stay pending
    await advance(41); // E1's first try, at T0 + 40, failed; its retry is waiting
    h.changeOpen();
    await advance(1);
    expect(h.takes.length).toBeGreaterThanOrEqual(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });

  it('looks up an event open in a view once, not when a followed series lists it, and again after the view closed and opened', async () => {
    const close = T0 + 100;
    const info = { EV: { seriesTicker: 'KXOTHER', markets: [{ openTs: null, closeTs: close }] } };
    const listedToo = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 }],
      listings: { [SER]: [listed('EV', close)] },
      open: ['EV'],
      infos: info,
      horizonsOverride: [60],
    });
    await listedToo.svc.start();
    expect(listedToo.eventInfo).not.toHaveBeenCalled();
    listedToo.svc.stop();

    const h = harness({ open: ['EV'], infos: info, horizonsOverride: [60] });
    await h.svc.start();
    h.changeOpen();
    h.changeOpen();
    await advance(1);
    expect(h.eventInfo).toHaveBeenCalledTimes(1);
    h.state.open = [];
    h.changeOpen();
    await advance(1);
    h.state.open = ['EV'];
    h.changeOpen();
    await advance(1);
    expect(h.eventInfo).toHaveBeenCalledTimes(2);
    h.svc.stop();
  });

  it('starting a service that is running does nothing', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [60] });
    await h.svc.start();
    await h.svc.start();
    expect(h.followedListenerCount()).toBe(1);
    expect(h.listSeriesEvents).toHaveBeenCalledTimes(1);
    h.svc.stop();
  });
});

describe('a listed event that has closed, or closes this second, when a pass runs', () => {
  /** E1 closes at T0 + 2000 with its horizon at T0 + 1940. `skew(s)` puts the clock `s` seconds ahead of the timers, as after a sleep. */
  function sleeper() {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', T0 + 2000)] }, horizonsOverride: [60] });
    let skewSec = 0;
    h.deps.nowMs = () => Date.now() + skewSec * 1000;
    return { h, skew: (s: number) => (skewSec = s) };
  }

  it.each([
    ['closes this very second', 1100],
    ['closed a minute ago', 1160],
  ])('the pass records the gap of a job whose event %s, and drops the job', async (_name, seconds) => {
    const { h, skew } = sleeper();
    await h.svc.start();
    expect(vi.getTimerCount()).toBe(2); // the next listing and E1's horizon
    skew(seconds);
    await advance(900); // the listing falls: by the clock it is T0 + 2000 or later
    expect(h.saved.map((s) => [s.eventTicker, s.horizonSec, s.notObservedReason])).toEqual([['E1', 60, 'closed']]);
    expect(vi.getTimerCount()).toBe(1); // the job's timer is gone
    h.svc.stop();
  });

  it('a pass leaves a job that is still planned to its own timer, even when its window is over', async () => {
    const { h, skew } = sleeper();
    await h.svc.start();
    skew(1060); // by the clock it is T0 + 1960: past the window (to T0 + 1950), before the close
    await advance(900);
    expect(h.saved).toEqual([]); // its own timer will say so
    expect(vi.getTimerCount()).toBe(2);
    h.svc.stop();
  });

  it('a pass keeps a job that no longer has an event and whose horizon is this very second', async () => {
    const { h, skew } = sleeper();
    await h.svc.start();
    h.state.listings[SER] = [];
    skew(1040); // by the clock it is T0 + 1940 at the listing, which no longer has the event
    await advance(900);
    expect(h.saved).toEqual([]);
    expect(vi.getTimerCount()).toBe(2); // its timer is due and the window is open: it reads as usual
    h.svc.stop();
  });
});

describe('missed horizons and a series unfollowed while the pass waits', () => {
  it('a missed row is not saved when the service is stopped while the store is asked', async () => {
    const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 - 1000 }], listings: { [SER]: [listed('E1', T0 + 100)] }, horizonsOverride: [200] });
    let answer!: (stored: boolean) => void;
    h.deps.hasSnapshot = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const starting = h.svc.start();
    await advance(0);
    h.svc.stop();
    answer(false);
    await starting;
    await advance(1);
    expect(h.saved).toEqual([]);
  });

  it('a series unfollowed while the pass waits is not pending any more: following it again records nothing missed', async () => {
    const h = harness({
      followed: [{ seriesTicker: SER, followedAt: T0 - 2000 }],
      listings: { [SER]: [listed('E1', T0 + 2000)] },
      horizonsOverride: [3000], // its horizon fell at T0 - 1000, after the series was followed
    });
    let open!: () => void;
    let first = true;
    h.listSeriesEvents.mockImplementation(async () => {
      if (first) {
        first = false;
        await new Promise<void>((resolve) => (open = resolve));
      }
      return { events: h.state.listings[SER] as ListedEvent[], skipped: 0 };
    });
    const starting = h.svc.start();
    await advance(0);
    h.state.followed = []; // unfollowed while the listing is pending
    open();
    await starting;
    expect(h.saved).toEqual([]);
    h.state.followed = [{ seriesTicker: SER, followedAt: T0 - 2000 }];
    h.changeFollowed();
    await advance(1);
    expect(h.saved).toEqual([]);
    h.svc.stop();
  });
});
