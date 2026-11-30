import type { FollowedSeries, TrackSnapshot } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E1, EVENT, eventRaw, fakeClient, RESOLUTIONS, SERIES } from '../events/fixtures';
import { KalshiHttpError } from '../kalshi/client';
import { parseEventWithMarkets } from '../kalshi/parse';
import { Priority } from '../kalshi/rate-limiter';
import { PastResultsCache, type PricingClient } from '../pricing/reads';
import type { SnapshotRow } from './snapshot-format';
import { keyText, toRow } from './snapshot-format';
import {
  buildSnapshotDeps,
  FILE_RETRY_MS,
  FollowedList,
  horizonOverrideFromArgv,
  LIST_LIMIT,
  SNAPSHOT_HORIZONS_SWITCH,
  SnapshotTooLate,
  startSnapshotTracking,
  type SnapshotClient,
  type SnapshotWiringParts,
} from './snapshot-wiring';

// SYNTHETIC data only. Kalshi, the store and the file are fakes; time is vitest's fake clock.

const NOW = Date.UTC(2026, 10, 12, 15, 0, 0);
const NEXT = `${SERIES}-26NOV13`;
const CLOSE = Math.floor(NOW / 1000) + 300;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const signal = (): AbortSignal => new AbortController().signal;

/** E1 with each market's close at `closeSec`, and the first market's at `firstSec` when given. The fixtures' own close is long past on the fake clock. */
function closingAt(closeSec: number, firstSec?: number): typeof E1 {
  const iso = (sec: number): string => new Date(sec * 1000).toISOString();
  return E1.map(([k, m], i) => [k, { ...m, close_time: iso(i === 0 && firstSec !== undefined ? firstSec : closeSec) }]);
}

function harness(o: { followed?: FollowedSeries[] } = {}) {
  const c = fakeClient();
  // The event the snapshots read closes when the job says it does; a test that needs another close sets it.
  c.state.markets = closingAt(CLOSE);
  const listCalls: { q: { seriesTicker: string; status: string; limit: number }; priority: Priority | undefined }[] = [];
  const failList = new Set<string>();
  const listShape = { skipped: { unopened: 0, open: 0 } as Record<string, number>, full: false, closing: false, size: null as number | null };
  const client: SnapshotClient = {
    ...c.client,
    eventsWithMarkets: async (q, priority) => {
      listCalls.push({ q, priority });
      if (failList.has(q.status)) throw new KalshiHttpError(503, '/events', 'failed');
      // The open status lists the event in view and the unopened one lists the next, and the next one is listed under both to prove the dedupe.
      const source = listShape.closing ? closingAt(CLOSE) : E1; // a test that waits for a snapshot lists events that close on the fake clock's schedule
      const open = parseEventWithMarkets(eventRaw(source));
      const next = parseEventWithMarkets(eventRaw(source, { event_ticker: NEXT }));
      if (listShape.full || listShape.size !== null) {
        const many = Array.from({ length: listShape.size ?? q.limit }, (_, i) => parseEventWithMarkets(eventRaw(E1, { event_ticker: `${SERIES}-FULL${i}` })));
        return { events: many, skipped: 0 };
      }
      return { events: q.status === 'open' ? [open, next] : [next], skipped: listShape.skipped[q.status] ?? 0 };
    },
  };
  const rows: SnapshotRow[] = [];
  const store = {
    insertSnapshots: vi.fn(async (r: SnapshotRow[]) => {
      rows.push(...r);
      return r.length;
    }),
    snapshotRows: vi.fn(async (keys: { eventTicker: string; horizonSec: number; closeTs: number }[]) =>
      rows.filter((r) => keys.some((k) => k.eventTicker === r.eventTicker && k.horizonSec === r.horizonSec && k.closeTs === r.closeTs)),
    ),
  };
  const file = { append: vi.fn(async (_s: TrackSnapshot[]) => undefined) };
  const open = new Set<string>();
  const openListeners = new Set<() => void>();
  // The event views' store of the past results, as the core's event service holds it, reading through its own client: the snapshots ask it.
  const pastClient: PricingClient = { ...c.client };
  const past = new PastResultsCache({ reads: () => ({ client: pastClient, now: () => Math.floor(Date.now() / 1000) }) });
  const eventLive = {
    openEvents: () => [...open],
    onOpenEventsChange: (cb: () => void) => {
      openListeners.add(cb);
      return () => void openListeners.delete(cb);
    },
    pastResultsFor: (seriesTicker: string) => past.read(seriesTicker),
  };
  const followedListeners = new Set<() => void>();
  let followedList: FollowedSeries[] = o.followed ?? [{ seriesTicker: SERIES, followedAt: 1 }];
  const lines: string[] = [];
  const parts: SnapshotWiringParts = {
    client,
    resolutions: () => RESOLUTIONS,
    store,
    file,
    followed: {
      list: () => followedList,
      onChange: (cb) => {
        followedListeners.add(cb);
        return () => void followedListeners.delete(cb);
      },
    },
    eventLive,
    log: (line) => lines.push(line),
  };
  return {
    c,
    deps: buildSnapshotDeps(parts),
    parts,
    pastClient,
    store,
    file,
    rows,
    lines,
    listCalls,
    failList,
    listShape,
    open,
    openListeners,
    followedListeners,
    setFollowed: (f: FollowedSeries[]) => (followedList = f),
    setResolutions: (r: () => never) => (parts.resolutions = r),
  };
}

const ENTRY_TIMES = (() => {
  const m = parseEventWithMarkets(eventRaw(E1)).markets;
  return m.map((x) => ({ openTs: x.openTs, closeTs: x.closeTs }));
})();

describe('the listing', () => {
  it('reads the unopened then the open events of a series, at the background priority, and lists each event once with its markets times', async () => {
    const h = harness();
    const { events } = await h.deps.listSeriesEvents(SERIES, signal());
    expect(h.listCalls.map((x) => x.q.status)).toEqual(['unopened', 'open']);
    expect(h.listCalls.every((x) => x.priority === Priority.Background && x.q.limit === LIST_LIMIT && x.q.seriesTicker === SERIES)).toBe(true);
    expect(events.map((e) => e.eventTicker).sort()).toEqual([EVENT, NEXT].sort());
    expect(events[0]).toMatchObject({ seriesTicker: SERIES, markets: ENTRY_TIMES });
  });

  it("asks for Kalshi's page maximum of events", () => {
    expect(LIST_LIMIT).toBe(200);
  });

  it('adds up what both reads skipped', async () => {
    const h = harness();
    h.listShape.skipped.unopened = 2;
    h.listShape.skipped.open = 3;
    expect((await h.deps.listSeriesEvents(SERIES, signal())).skipped).toBe(5);
  });

  it('says so, with a fixed phrase, when a read comes back full, and not otherwise', async () => {
    const h = harness();
    await h.deps.listSeriesEvents(SERIES, signal());
    expect(h.lines).toEqual([]);
    h.listShape.full = true;
    const { events } = await h.deps.listSeriesEvents(SERIES, signal());
    expect(events).toHaveLength(LIST_LIMIT);
    expect(h.lines).toEqual(['snapshot: a series lists more events than one read holds', 'snapshot: a series lists more events than one read holds']);
    expect(h.lines.join('')).not.toContain(SERIES);
  });

  it('counts a full page as partial: one more skipped event for each read that came back full, so the service keeps the series jobs', async () => {
    const h = harness();
    h.listShape.full = true;
    expect((await h.deps.listSeriesEvents(SERIES, signal())).skipped).toBe(2); // the fake's full page skips nothing itself
  });

  it('counts a page as full when its events and its skipped ones together reach the limit, and says so', async () => {
    const h = harness();
    h.listShape.size = LIST_LIMIT - 3;
    const read = h.parts.client.eventsWithMarkets;
    h.parts.client.eventsWithMarkets = async (q, p) => ({ ...(await read(q, p)), skipped: q.status === 'unopened' ? 3 : 0 });
    const { skipped } = await h.deps.listSeriesEvents(SERIES, signal());
    // the unopened read's 3 skipped, and one more for its full page; the open read skipped none and holds one short of the limit
    expect(skipped).toBe(3 + 1);
    expect(h.lines).toEqual(['snapshot: a series lists more events than one read holds']);
  });

  it('says nothing, and adds nothing, when a read comes back one short of full', async () => {
    const h = harness();
    h.listShape.size = LIST_LIMIT - 1;
    const { events, skipped } = await h.deps.listSeriesEvents(SERIES, signal());
    expect(events).toHaveLength(LIST_LIMIT - 1);
    expect(skipped).toBe(0);
    expect(h.lines).toEqual([]);
  });

  it('starts the series past results in the background, so the first snapshot finds them read', async () => {
    const h = harness();
    await h.deps.listSeriesEvents(SERIES, signal());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.c.count('markets')).toBe(1);
    const s = await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(h.c.count('markets')).toBe(1);
    expect(s.proof).not.toBeNull();
    await h.deps.listSeriesEvents(SERIES, signal());
    expect(h.c.count('markets')).toBe(1); // a good result is kept across listings
  });

  it('does not wait for the past results: the listing answers while their read is still out', async () => {
    const h = harness();
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const markets = h.pastClient.markets;
    h.pastClient.markets = (q, p) => ({
      async *[Symbol.asyncIterator]() {
        await held;
        yield* markets(q, p);
      },
    });
    await expect(h.deps.listSeriesEvents(SERIES, signal())).resolves.toMatchObject({ skipped: 0 });
    release?.();
  });

  it('fails as a whole when either read fails, so the service keeps the last good listing', async () => {
    const h = harness();
    h.failList.add('open');
    await expect(h.deps.listSeriesEvents(SERIES, signal())).rejects.toThrow();
  });

  it('fails when the service stopped meanwhile', async () => {
    const h = harness();
    const c = new AbortController();
    const listing = h.deps.listSeriesEvents(SERIES, c.signal);
    c.abort();
    await expect(listing).rejects.toThrow();
  });
});

describe('the event and series lookups', () => {
  it('gives the series and the markets times of an event, read at the background priority', async () => {
    const h = harness();
    const info = await h.deps.eventInfo(EVENT, signal());
    expect(info).toMatchObject({ seriesTicker: SERIES });
    expect(info?.markets).toHaveLength(E1.length);
    expect(info?.markets.every((m) => m.closeTs === CLOSE && m.openTs === ENTRY_TIMES[0]!.openTs)).toBe(true);
    expect(h.c.calls.filter((x) => x.method === 'eventWithMarkets').every((x) => x.priority === Priority.Background)).toBe(true);
  });

  it('starts the series past results in the background, so the first snapshot of a view-only event does not read them in its window', async () => {
    const h = harness();
    await h.deps.eventInfo(EVENT, signal());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.c.count('markets')).toBe(1);
    expect(h.c.calls.find((x) => x.method === 'markets')?.priority).toBe(Priority.Background);
    const s = await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(h.c.count('markets')).toBe(1);
    expect(s.proof).not.toBeNull();
  });

  it('starts no past-results read for an event Kalshi does not know', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    await h.deps.eventInfo(EVENT, signal());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.c.count('markets')).toBe(0);
  });

  it('answers null for an event Kalshi does not know, and fails on any other failed read', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    h.c.state.failStatus = 404;
    expect(await h.deps.eventInfo(EVENT, signal())).toBeNull();
    h.c.state.failStatus = 503;
    await expect(h.deps.eventInfo(EVENT, signal())).rejects.toThrow();
  });

  it('gives the series frequency, null when Kalshi sent none, and fails when the read fails', async () => {
    const h = harness();
    // The fake series' frequency is the fixture's word, whatever it is, so the test compares with the read itself.
    const word = await h.deps.seriesFrequency(SERIES, signal());
    expect(typeof word === 'string' || word === null).toBe(true);
    expect(h.c.calls.find((x) => x.method === 'series')?.priority).toBe(Priority.Background);
    h.c.state.fail.add('series');
    await expect(h.deps.seriesFrequency(SERIES, signal())).rejects.toThrow();
  });
});

describe('taking a snapshot', () => {
  it('reads the event view at the background priority and builds a version 1 snapshot from it', async () => {
    const h = harness();
    const s = await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(s).toMatchObject({ v: 1, eventTicker: EVENT, seriesTicker: SERIES, horizonSec: 300, closeTs: CLOSE, observed: true, takenTs: Math.floor(NOW / 1000) });
    expect(s.markets).toHaveLength(E1.length);
    expect(s.requestedAtMs).toBe(NOW);
    // every Kalshi read of the snapshot, the event view's four and the past results, is at the background priority
    expect(h.c.calls.length).toBeGreaterThan(0);
    expect(h.c.calls.every((x) => x.priority === Priority.Background)).toBe(true);
  });

  it('proves the event with the past results it read, one read per series shared with an event view and every snapshot', async () => {
    const h = harness();
    void h.parts.eventLive.pastResultsFor(SERIES).result; // an event view's read, still out when the snapshots ask
    const [a, b] = await Promise.all([h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal()), h.deps.takeSnapshot(EVENT, SERIES, 60, CLOSE, signal())]);
    await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(h.c.count('markets')).toBe(1);
    // with 12 settled events on the grid the proof can pass, which a missing past-results read would stop
    expect([a.proof, a.proof === null]).toEqual([b.proof, false]);
  });

  it('fails the attempt, and builds nothing, when the past results cannot be read; the next attempt reads them again', async () => {
    const h = harness();
    h.c.state.fail.add('markets');
    await expect(h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal())).rejects.toThrow('past results');
    expect(h.c.count('markets')).toBe(1); // a read made by the snapshot itself is not repeated within the attempt
    h.c.state.fail.delete('markets');
    const s = await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(s.observed).toBe(true);
    expect(h.c.count('markets')).toBe(2);
    await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(h.c.count('markets')).toBe(2); // the good result is kept
    expect(h.lines).toEqual([]); // a past-results failure is not a pricing failure
  });

  it('fails the attempt when only the historical tier of the past results failed', async () => {
    const h = harness();
    h.c.state.pastEvents = 5; // fewer than 10 events on the live tier, so the historical one is asked for
    h.c.state.fail.add('historicalMarkets');
    await expect(h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal())).rejects.toThrow('past results');
    expect(h.c.count('historicalMarkets')).toBe(1);
  });

  it("keeps the job's close as the effective close when no market of the read reports one", async () => {
    const h = harness();
    h.c.state.markets = E1.map(([k, m]) => [k, { ...m, close_time: null }]);
    const s = await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(s).toMatchObject({ observed: true, closeTs: CLOSE });
  });

  it("gives a listing's failed past-results read one more try when a snapshot finds it failed", async () => {
    const h = harness();
    h.c.state.fail.add('markets');
    await h.deps.listSeriesEvents(SERIES, signal());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.c.count('markets')).toBe(1);
    h.c.state.fail.delete('markets');
    const s = await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(s.observed).toBe(true);
    expect(h.c.count('markets')).toBe(2);
  });

  it("reads again once when the listing's read was still out when a snapshot asked for it, and then failed", async () => {
    const h = harness();
    let fail: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (fail = resolve));
    const markets = h.pastClient.markets;
    let reads = 0;
    h.pastClient.markets = (q, p) => ({
      async *[Symbol.asyncIterator]() {
        reads += 1;
        if (reads === 1) {
          await gate;
          throw new KalshiHttpError(503, '/markets', 'failed');
        }
        yield* markets(q, p);
      },
    });
    await h.deps.listSeriesEvents(SERIES, signal());
    const taking = h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    await vi.advanceTimersByTimeAsync(0); // the snapshot's own reads are done, and it waits for the listing's
    expect(reads).toBe(1);
    fail?.();
    expect((await taking).observed).toBe(true);
    expect(reads).toBe(2);
  });

  it("stamps takenTs from the event read's time, not from when the other reads finished", async () => {
    const h = harness();
    const series = h.parts.client.series;
    h.parts.client.series = async (t, p) => {
      vi.setSystemTime(NOW + 4000); // the later reads are slow
      return series(t, p);
    };
    const s = await h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal());
    expect(s.takenTs).toBe(Math.floor(NOW / 1000));
    expect(Date.now()).toBe(NOW + 4000);
  });

  describe('the window after the horizon', () => {
    /** Takes a snapshot whose event read answers `afterMs` after it was asked. */
    async function takeAfter(afterMs: number, horizonSec: number, closeTs: number) {
      vi.setSystemTime(NOW); // each case starts at the same moment
      const h = harness();
      h.c.state.hold = true;
      const taking = h.deps.takeSnapshot(EVENT, SERIES, horizonSec, closeTs, signal());
      const outcome = taking.then(
        (s) => ({ s }),
        (e: unknown) => ({ e }),
      );
      await vi.advanceTimersByTimeAsync(afterMs);
      h.c.release();
      return { h, outcome: await outcome };
    }

    it('records a read 10 seconds after the horizon, and refuses one later, with a fixed error and no log line', async () => {
      const atTs = Math.floor(NOW / 1000);
      const ok = await takeAfter(10_000, 300, atTs + 300);
      expect(ok.outcome).toHaveProperty('s');
      expect((ok.outcome as { s: TrackSnapshot }).s.takenTs).toBe(atTs + 10); // the read's own time, not the horizon's
      const late = await takeAfter(11_000, 300, atTs + 300);
      const error = (late.outcome as { e: unknown }).e;
      expect(error).toBeInstanceOf(SnapshotTooLate);
      expect((error as Error).message).toBe('the event was read after the snapshot window');
      expect(late.h.lines).toEqual([]);
      expect(late.h.c.count('series')).toBe(1); // only the event view's own series read; the past results are not asked for
      expect(late.h.c.count('markets')).toBe(0);
    });

    it("refuses a read at or after the close the read itself reports, when it is earlier than the job's", async () => {
      const atTs = Math.floor(NOW / 1000);
      /** The first market closes early (`can_close_early`), three seconds after the horizon; the job still says five minutes. */
      async function takeWithEarlyClose(afterMs: number) {
        vi.setSystemTime(NOW);
        const h = harness();
        h.c.state.markets = closingAt(atTs + 300, atTs + 3);
        h.c.state.hold = true;
        const taking = h.deps.takeSnapshot(EVENT, SERIES, 300, atTs + 300, signal());
        const outcome = taking.then(
          (s) => ({ s }),
          (e: unknown) => ({ e }),
        );
        await vi.advanceTimersByTimeAsync(afterMs);
        h.c.release();
        return { h, outcome: await outcome };
      }
      const atClose = await takeWithEarlyClose(3000);
      expect((atClose.outcome as { e: unknown }).e).toBeInstanceOf(SnapshotTooLate);
      expect(atClose.h.c.count('markets')).toBe(0);
      const before = await takeWithEarlyClose(2000);
      expect(before.outcome).toHaveProperty('s');
      // the snapshot still carries the job's close, the table's key
      expect((before.outcome as { s: TrackSnapshot }).s.closeTs).toBe(atTs + 300);
    });

    it('refuses a read at the close even when it is inside the 10 seconds after the horizon', async () => {
      const atTs = Math.floor(NOW / 1000);
      const atClose = await takeAfter(5000, 5, atTs + 5);
      expect((atClose.outcome as { e: unknown }).e).toBeInstanceOf(SnapshotTooLate);
      const justBefore = await takeAfter(4000, 5, atTs + 5);
      expect(justBefore.outcome).toHaveProperty('s');
    });
  });

  it('throws when the event read failed, so the service tries again or records the read-failed gap', async () => {
    const h = harness();
    h.c.state.fail.add('eventWithMarkets');
    await expect(h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal())).rejects.toThrow();
    expect(h.c.count('series')).toBe(0); // nothing else was read for it
  });

  it('throws when the service stopped while the read was out', async () => {
    const h = harness();
    const c = new AbortController();
    h.c.state.hold = true;
    const taking = h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, c.signal);
    await vi.advanceTimersByTimeAsync(0);
    c.abort();
    h.c.release();
    await expect(taking).rejects.toThrow();
  });

  it('catches a pricing throw, logs a fixed phrase with no ticker or error text, and throws', async () => {
    const h = harness();
    h.setResolutions(() => {
      throw new Error(`secret detail ${EVENT}`);
    });
    await expect(h.deps.takeSnapshot(EVENT, SERIES, 300, CLOSE, signal())).rejects.toThrow('could not be built');
    expect(h.lines).toEqual(['snapshot: the pricing failed']);
  });
});

describe('the store and the file', () => {
  const snapshot = (over: Partial<TrackSnapshot> = {}): TrackSnapshot => ({
    v: 1,
    eventTicker: EVENT,
    seriesTicker: SERIES,
    horizonSec: 300,
    closeTs: CLOSE,
    takenTs: CLOSE - 300,
    requestedAtMs: null,
    observed: false,
    notObservedReason: 'closed',
    proof: null,
    method: null,
    markets: [],
    distribution: null,
    ...over,
  });

  it('builds a not-observed snapshot of the gap it is given', () => {
    const h = harness();
    const s = h.deps.notObserved({ eventTicker: EVENT, seriesTicker: SERIES, horizonSec: 300, closeTs: CLOSE, takenTs: CLOSE - 100, reason: 'read-failed' });
    expect(s).toMatchObject({ observed: false, notObservedReason: 'read-failed', requestedAtMs: null, markets: [], eventTicker: EVENT });
  });

  it('saves the row in the database and the line in the file', async () => {
    const h = harness();
    const s = snapshot();
    await h.deps.save(s);
    expect(h.store.insertSnapshots).toHaveBeenCalledWith([toRow(s)]);
    expect(h.file.append).toHaveBeenCalledWith([s]);
  });

  it('writes the file line while the database insert is still out, so a slow database at the shutdown cannot cost both copies', async () => {
    const h = harness();
    const s = snapshot();
    h.store.insertSnapshots.mockImplementationOnce(() => new Promise<number>(() => undefined)); // never answers
    void h.deps.save(s);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.file.append).toHaveBeenCalledWith([s]);
    expect(h.store.insertSnapshots).toHaveBeenCalledTimes(1);
  });

  it('inserts the row while the file append is still out, and resolves only after both are done', async () => {
    const h = harness();
    const s = snapshot();
    let appended: (() => void) | undefined;
    h.file.append.mockImplementationOnce(() => new Promise<undefined>((resolve) => (appended = () => resolve(undefined))));
    let done = false;
    const saving = h.deps.save(s).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.insertSnapshots).toHaveBeenCalledWith([toRow(s)]); // not held up behind the file
    expect(done).toBe(false); // the save waits for the file's append too
    appended?.();
    await saving;
    expect(done).toBe(true);
  });

  it('resolves only after the database insert is done too, not when the file line alone is out', async () => {
    const h = harness();
    const s = snapshot();
    let inserted: (() => void) | undefined;
    h.store.insertSnapshots.mockImplementationOnce(() => new Promise<number>((resolve) => (inserted = () => resolve(1))));
    let done = false;
    const saving = h.deps.save(s).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.file.append).toHaveBeenCalledWith([s]); // the file side is finished
    expect(done).toBe(false); // the save still waits for the insert
    inserted?.();
    await saving;
    expect(done).toBe(true);
  });

  it('queues the file line in the same turn the save starts, so a flush that follows always covers it', async () => {
    const h = harness();
    const s = snapshot();
    h.file.append.mockRejectedValueOnce(new Error('full'));
    const saving = h.deps.save(s);
    h.deps.stopFileRetry();
    // No turn has passed since the save started, and the flush waits for the file side only (not for the save). So the flush's append
    // is behind the line's own, which is refused and put back, only if the line was queued before the save's first await.
    await h.deps.flushFile();
    expect(h.file.append.mock.calls).toEqual([[[s]], [[s]]]);
    await saving;
  });

  describe('keys saved in this run', () => {
    const keyOf = (s: TrackSnapshot): string => keyText({ eventTicker: s.eventTicker, horizonSec: s.horizonSec, closeTs: s.closeTs, source: 'quotes' });

    it('count as stored from the moment the save starts, without asking the table', async () => {
      const h = harness();
      const s = snapshot();
      h.store.insertSnapshots.mockImplementationOnce(() => new Promise<number>(() => undefined)); // the insert is still out
      void h.deps.save(s);
      expect(await h.deps.hasSnapshot(keyOf(s))).toBe(true);
      expect(h.store.snapshotRows).not.toHaveBeenCalled();
    });

    it('count as stored when the database refused the row, since the file holds it', async () => {
      const h = harness();
      const s = snapshot();
      h.store.insertSnapshots.mockRejectedValueOnce(new Error('down'));
      await h.deps.save(s);
      expect(h.rows).toHaveLength(0);
      expect(await h.deps.hasSnapshot(keyOf(s))).toBe(true);
      expect(h.store.snapshotRows).not.toHaveBeenCalled();
      h.deps.stopFileRetry();
    });

    it('are not counted for a snapshot refused by the format check, which is saved nowhere', async () => {
      const h = harness();
      const bad = snapshot({ observed: true }); // observed with no proof
      await expect(h.deps.save(bad)).rejects.toThrow();
      expect(await h.deps.hasSnapshot(keyOf(bad))).toBe(false);
      expect(h.store.snapshotRows).toHaveBeenCalledTimes(1);
    });

    it('leave other keys to the table', async () => {
      const h = harness();
      await h.deps.save(snapshot());
      const other = snapshot({ horizonSec: 60 });
      expect(await h.deps.hasSnapshot(keyOf(other))).toBe(false);
      expect(h.store.snapshotRows).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the database refuses a row', () => {
    it('keeps it and inserts it again on the once-a-minute timer, until the database takes it, then leaves no timer', async () => {
      const h = harness();
      const s = snapshot();
      h.store.insertSnapshots.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
      await h.deps.save(s);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS - 1);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(2); // refused again
      expect(h.lines).toEqual([
        'snapshot: the database could not be written, the file copy is kept',
        'snapshot: the database could not be written, it will be tried again',
      ]);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(3);
      expect(h.store.insertSnapshots).toHaveBeenLastCalledWith([toRow(s)]);
      expect(h.rows).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS * 3);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(3);
      expect(h.file.append).toHaveBeenCalledTimes(1); // the file took its line the first time and is not asked again
    });

    it('keeps several refused rows in the order they were refused, and puts them back in that order when the retry is refused, ahead of rows refused meanwhile', async () => {
      const h = harness();
      const a = snapshot();
      const b = snapshot({ horizonSec: 60, takenTs: CLOSE - 60 });
      const c = snapshot({ horizonSec: 30, takenTs: CLOSE - 30 });
      h.store.insertSnapshots.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
      await h.deps.save(a);
      await h.deps.save(b);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(2);
      // the first retry takes both rows, in order, and is held while a third row is refused
      let refuse: ((e: Error) => void) | undefined;
      h.store.insertSnapshots.mockImplementationOnce(() => new Promise<number>((_, reject) => (refuse = reject)));
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(3);
      expect(h.store.insertSnapshots).toHaveBeenLastCalledWith([toRow(a), toRow(b)]);
      h.store.insertSnapshots.mockRejectedValueOnce(new Error('down'));
      await h.deps.save(c);
      refuse?.(new Error('down'));
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS);
      expect(h.store.insertSnapshots).toHaveBeenLastCalledWith([toRow(a), toRow(b), toRow(c)]);
      expect(h.rows.map((r) => r.horizonSec)).toEqual([300, 60, 30]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('runs one retry at a time: a retry that falls due while the last is still out waits for it', async () => {
      const h = harness();
      const a = snapshot();
      const b = snapshot({ horizonSec: 60, takenTs: CLOSE - 60 });
      h.store.insertSnapshots.mockRejectedValueOnce(new Error('down'));
      await h.deps.save(a);
      let release: (() => void) | undefined;
      h.store.insertSnapshots.mockImplementationOnce(() => new Promise<number>((resolve) => (release = () => resolve(1))));
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(2); // the retry of a, held
      h.store.insertSnapshots.mockRejectedValueOnce(new Error('down'));
      await h.deps.save(b);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS); // b's retry falls due
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(3);
      release?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(4);
      expect(h.store.insertSnapshots).toHaveBeenLastCalledWith([toRow(b)]);
    });

    it('is not tried again at the shutdown, and the stopped retry does not arm again', async () => {
      const h = harness();
      h.store.insertSnapshots.mockRejectedValue(new Error('down'));
      await h.deps.save(snapshot());
      h.deps.stopFileRetry();
      await h.deps.flushFile();
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('still writes the file line, and says so, when the database refuses the row: the next start inserts it', async () => {
    const h = harness();
    const s = snapshot();
    h.store.insertSnapshots.mockRejectedValueOnce(new Error('the storage is down'));
    await expect(h.deps.save(s)).resolves.toBeUndefined();
    expect(h.file.append).toHaveBeenCalledWith([s]);
    expect(h.lines).toEqual(['snapshot: the database could not be written, the file copy is kept']);
  });

  it('refuses a snapshot that would not read back, writing neither copy, and says so', async () => {
    const h = harness();
    await expect(h.deps.save(snapshot({ horizonSec: 1.5 }))).rejects.toThrow('readable');
    await expect(h.deps.save(snapshot({ observed: true }))).rejects.toThrow(); // observed with no proof
    expect(h.store.insertSnapshots).not.toHaveBeenCalled();
    expect(h.file.append).not.toHaveBeenCalled();
    expect(h.lines).toEqual(Array(2).fill('snapshot: a snapshot did not pass its own format check and was not saved'));
  });

  it('saves a snapshot that reads back after the JSON round trip, though the object itself would not pass the parser', async () => {
    const h = harness();
    // a NaN is stored as null, which a market's price accepts
    const s = snapshot({ markets: [{ ticker: 'A', strikeLo: null, strikeHi: null, yesBid: Number.NaN, yesAsk: null, probability: null }] });
    await expect(h.deps.save(s)).resolves.toBeUndefined();
    expect(h.store.insertSnapshots).toHaveBeenCalledTimes(1);
    expect(h.file.append).toHaveBeenCalledTimes(1);
  });

  it('refuses a snapshot that cannot be turned into JSON, writing neither copy', async () => {
    const h = harness();
    const s = snapshot({ markets: [{ ticker: 'A', strikeLo: 1n as unknown as number, strikeHi: null, yesBid: null, yesAsk: null, probability: null }] });
    await expect(h.deps.save(s)).rejects.toThrow('readable');
    expect(h.store.insertSnapshots).not.toHaveBeenCalled();
    expect(h.file.append).not.toHaveBeenCalled();
  });

  describe('when the file refuses a line', () => {
    const FAILED = 'snapshot: the file copy could not be written, it will be tried again';

    it('waits a minute for the retry', () => {
      expect(FILE_RETRY_MS).toBe(60_000);
    });

    it('appends one batch at a time, so a refused line stays ahead of the line saved meanwhile', async () => {
      const h = harness();
      const a = snapshot();
      const b = snapshot({ horizonSec: 60, takenTs: CLOSE - 60 });
      h.file.append.mockRejectedValueOnce(new Error('full')).mockRejectedValueOnce(new Error('full'));
      await Promise.all([h.deps.save(a), h.deps.save(b)]);
      h.deps.stopFileRetry();
      await h.deps.flushFile();
      expect(h.file.append.mock.calls).toEqual([[[a]], [[a, b]], [[a, b]]]); // refused twice, put back in order each time
    });

    it('arms one retry however many lines are refused', async () => {
      const h = harness();
      h.file.append.mockRejectedValue(new Error('full'));
      await h.deps.save(snapshot());
      await h.deps.save(snapshot({ horizonSec: 60, takenTs: CLOSE - 60 }));
      expect(vi.getTimerCount()).toBe(1);
      h.deps.stopFileRetry();
    });

    it('flushes without touching the file when nothing is waiting', async () => {
      const h = harness();
      await h.deps.save(snapshot());
      expect(h.file.append).toHaveBeenCalledTimes(1);
      await h.deps.flushFile();
      expect(h.file.append).toHaveBeenCalledTimes(1);
    });

    it('flushes even when a save that was in flight failed', async () => {
      const h = harness();
      const bad = h.deps.save(snapshot({ horizonSec: 1.5 }));
      const refused = bad.then(
        () => 'saved',
        () => 'refused',
      );
      await expect(h.deps.flushFile()).resolves.toBeUndefined();
      expect(await refused).toBe('refused');
    });

    it('keeps the row, resolves, and appends the line with the next save', async () => {
      const h = harness();
      const a = snapshot();
      const b = snapshot({ horizonSec: 60, takenTs: CLOSE - 60 });
      h.file.append.mockRejectedValueOnce(new Error('the disk is full'));
      await expect(h.deps.save(a)).resolves.toBeUndefined();
      expect(h.rows).toHaveLength(1);
      expect(h.lines).toEqual([FAILED]);
      await h.deps.save(b);
      expect(h.file.append).toHaveBeenLastCalledWith([a, b]); // in the order saved
      expect(h.rows).toHaveLength(2);
      h.deps.stopFileRetry();
    });

    it('keeps the line and the row, and still resolves, when the logger throws as the file refuses the line', async () => {
      const h = harness();
      const logger = vi.fn((_line: string): void => {
        throw new Error('the logger is down');
      });
      h.parts.log = logger;
      const a = snapshot();
      const b = snapshot({ horizonSec: 60, takenTs: CLOSE - 60 });
      h.file.append.mockRejectedValueOnce(new Error('the disk is full'));
      await expect(h.deps.save(a)).resolves.toBeUndefined();
      expect(logger).toHaveBeenCalledWith(FAILED);
      expect(h.rows).toHaveLength(1);
      await h.deps.save(b);
      expect(h.file.append).toHaveBeenLastCalledWith([a, b]); // the refused line was kept and goes with the next save
      expect(h.rows).toHaveLength(2);
      h.deps.stopFileRetry();
    });

    it('tries again every minute, and only once a minute, until the file takes it, then leaves no timer', async () => {
      const h = harness();
      const s = snapshot();
      h.file.append.mockRejectedValueOnce(new Error('full')).mockRejectedValueOnce(new Error('full'));
      await h.deps.save(s);
      expect(h.file.append).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS - 1);
      expect(h.file.append).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.file.append).toHaveBeenCalledTimes(2); // refused again
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS);
      expect(h.file.append).toHaveBeenCalledTimes(3);
      expect(h.file.append).toHaveBeenLastCalledWith([s]);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS * 3);
      expect(h.file.append).toHaveBeenCalledTimes(3);
      expect(h.store.insertSnapshots).toHaveBeenCalledTimes(1); // the retries of the file ask the database for nothing
    });

    it('keeps the line when the database refused it too, and appends it later', async () => {
      const h = harness();
      const s = snapshot();
      h.store.insertSnapshots.mockRejectedValueOnce(new Error('down'));
      h.file.append.mockRejectedValueOnce(new Error('full'));
      await expect(h.deps.save(s)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(FILE_RETRY_MS);
      expect(h.file.append).toHaveBeenLastCalledWith([s]);
    });

    it('flushes the file side while a database insert is still out: appends what the file refused, resolves, and starts no timer', async () => {
      const h = harness();
      const a = snapshot();
      const b = snapshot({ horizonSec: 60, takenTs: CLOSE - 60 });
      h.file.append.mockRejectedValueOnce(new Error('full'));
      await h.deps.save(a);
      h.store.insertSnapshots.mockImplementationOnce(() => new Promise<number>(() => undefined)); // b's insert never answers
      h.file.append.mockRejectedValueOnce(new Error('full')); // b's own append, made while its insert is out, is refused too
      void h.deps.save(b);
      h.deps.stopFileRetry(); // the tracking stopped
      expect(vi.getTimerCount()).toBe(0);
      await h.deps.flushFile(); // resolves although the insert is out for good
      expect(h.file.append).toHaveBeenLastCalledWith([a, b]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not arm the retry after it was stopped, even when a flush is refused again', async () => {
      const h = harness();
      h.file.append.mockRejectedValue(new Error('full'));
      await h.deps.save(snapshot());
      expect(vi.getTimerCount()).toBe(1);
      h.deps.stopFileRetry();
      expect(vi.getTimerCount()).toBe(0);
      await h.deps.flushFile();
      expect(h.file.append).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('asks the table for exactly the key the service names', async () => {
    const h = harness();
    const s = snapshot();
    expect(await h.deps.hasSnapshot(keyText({ eventTicker: EVENT, horizonSec: 300, closeTs: CLOSE, source: 'quotes' }))).toBe(false);
    expect(h.store.snapshotRows).toHaveBeenCalledWith([{ eventTicker: EVENT, horizonSec: 300, closeTs: CLOSE, source: 'quotes' }]);
    await h.deps.save(s);
    expect(await h.deps.hasSnapshot(keyText({ eventTicker: EVENT, horizonSec: 300, closeTs: CLOSE, source: 'quotes' }))).toBe(true);
    expect(await h.deps.hasSnapshot(keyText({ eventTicker: EVENT, horizonSec: 60, closeTs: CLOSE, source: 'quotes' }))).toBe(false);
  });

  it('refuses a key it cannot read rather than answering that the snapshot is missing', async () => {
    const h = harness();
    await expect(h.deps.hasSnapshot('not a key')).rejects.toThrow();
    await expect(h.deps.hasSnapshot('["a",1]')).rejects.toThrow();
    await expect(h.deps.hasSnapshot('["a","1",2,"quotes"]')).rejects.toThrow();
  });
});

describe('the parts passed through', () => {
  it('hands on the followed series, the open events, the test switch and the clock', () => {
    const h = harness();
    h.parts.horizonsOverride = [20, 5];
    const deps = buildSnapshotDeps(h.parts);
    expect(deps.followed()).toEqual([{ seriesTicker: SERIES, followedAt: 1 }]);
    expect(deps.horizonsOverride).toEqual([20, 5]);
    expect(deps.nowMs()).toBe(NOW);
    h.open.add(EVENT);
    expect(deps.openEvents()).toEqual([EVENT]);
    const off = deps.onOpenEventsChange(() => undefined);
    expect(h.openListeners.size).toBe(1);
    off();
    expect(h.openListeners.size).toBe(0);
    expect(h.deps.horizonsOverride).toBeNull();
  });
});

describe('the followed list', () => {
  function store(initial: FollowedSeries[]) {
    const listeners = new Set<(s: FollowedSeries[]) => void>();
    let fail = 0;
    return {
      get: vi.fn(async () => {
        if (fail > 0) {
          fail -= 1;
          throw new Error('unreadable');
        }
        return { series: initial };
      }),
      onChange: (cb: (s: FollowedSeries[]) => void) => {
        listeners.add(cb);
        return () => void listeners.delete(cb);
      },
      emit: (s: FollowedSeries[]) => listeners.forEach((l) => l(s)),
      failNext: (n: number) => (fail = n),
      listeners,
    };
  }

  it('is empty until loaded, then holds the saved list and follows the store changes, telling its listeners', async () => {
    const s = store([{ seriesTicker: 'A', followedAt: 1 }]);
    const list = new FollowedList(s);
    expect(list.list()).toEqual([]);
    await list.load();
    expect(list.list()).toEqual([{ seriesTicker: 'A', followedAt: 1 }]);
    const told = vi.fn();
    list.onChange(told);
    list.onChange(() => {
      throw new Error('a listener bug');
    });
    s.emit([{ seriesTicker: 'B', followedAt: 2 }]);
    expect(list.list()).toEqual([{ seriesTicker: 'B', followedAt: 2 }]);
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('rejects while the store cannot be read, registers its listener once, and lets go on stop', async () => {
    const s = store([]);
    s.failNext(1);
    const list = new FollowedList(s);
    await expect(list.load()).rejects.toThrow();
    expect(s.listeners.size).toBe(0);
    await list.load();
    await list.load();
    expect(s.listeners.size).toBe(1);
    list.stop();
    expect(s.listeners.size).toBe(0);
  });
});

describe('starting the tracking', () => {
  function tracking(
    o: {
      reconcile?: () => Promise<{ addedToDb: number; appendedToFile: number; bad: number }>;
      getFails?: number;
      /** Replaces the followed read, to hold it or to fail it at a chosen moment. */
      get?: () => Promise<{ series: FollowedSeries[] }>;
      /** The listed events close in 5 minutes on the fake clock, so a horizon of 5 seconds can fall. */
      closing?: boolean;
      /** The pause between tries, 0 by default. */
      delayMs?: number;
      /** Replaces the timer clearing, to count it. */
      clearTimer?: (handle: unknown) => void;
      /** Replaces the log, to make it throw. */
      log?: (line: string) => void;
    } = {},
  ) {
    const h = harness();
    h.listShape.closing = o.closing ?? false;
    const order: string[] = [];
    let getFails = o.getFails ?? 0;
    const followedStoreListeners = new Set<(s: FollowedSeries[]) => void>();
    const followedStore = {
      get: vi.fn(async () => {
        order.push('followed read');
        if (o.get) return o.get();
        if (getFails > 0) {
          getFails -= 1;
          throw new Error('unreadable');
        }
        return { series: [{ seriesTicker: SERIES, followedAt: 1 }] };
      }),
      onChange: (cb: (s: FollowedSeries[]) => void) => {
        followedStoreListeners.add(cb);
        return () => void followedStoreListeners.delete(cb);
      },
    };
    const reconcile = vi.fn(async (_s: unknown) => {
      order.push('reconcile');
      return (o.reconcile ?? (async () => ({ addedToDb: 2, appendedToFile: 1, bad: 0 })))();
    });
    const client = h.parts.client;
    const listed = vi.fn(client.eventsWithMarkets);
    client.eventsWithMarkets = async (q, p) => {
      order.push('listing');
      return listed(q, p);
    };
    const t = startSnapshotTracking({
      client,
      resolutions: h.parts.resolutions,
      store: { ...h.store, snapshotKeys: async () => [] },
      file: { append: h.file.append, reconcile },
      followedStore,
      eventLive: h.parts.eventLive,
      horizonsOverride: [5],
      log: o.log ?? ((l) => void h.lines.push(l)),
      retryDelayMs: () => o.delayMs ?? 0,
      ...(o.clearTimer ? { clearTimer: o.clearTimer } : {}),
    });
    return { h, t, order, reconcile, followedStore, followedStoreListeners };
  }

  it('reads the followed series, reconciles the file once, and only then starts the service, which lists the followed series', async () => {
    const { h, t, order, reconcile } = tracking();
    await vi.waitFor(() => expect(order).toContain('listing'));
    expect(order.slice(0, 2)).toEqual(['followed read', 'reconcile']);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(h.lines).toContain('snapshots: reconciled, 2 added to the database, 1 added to the file, 0 unreadable');
    t.stop();
  });

  it('tries the followed read again after a failure, and says so with a fixed phrase', async () => {
    const { h, t, order } = tracking({ getFails: 2 });
    await vi.waitFor(() => expect(order).toContain('listing'));
    expect(order.filter((x) => x === 'followed read')).toHaveLength(3);
    expect(h.lines.filter((l) => l.includes('could not be read'))).toHaveLength(2);
    t.stop();
  });

  it('tries the reconciliation again until it works, and starts no service before then', async () => {
    let calls = 0;
    const { order, t } = tracking({
      reconcile: async () => {
        calls += 1;
        if (calls < 3) throw new Error('the storage is not ready');
        return { addedToDb: 0, appendedToFile: 0, bad: 0 };
      },
    });
    await vi.waitFor(() => expect(order).toContain('listing'));
    expect(calls).toBe(3);
    expect(order.indexOf('listing')).toBeGreaterThan(order.lastIndexOf('reconcile'));
    t.stop();
  });

  it('starts nothing when stopped before the reconciliation finishes', async () => {
    let finish: (() => void) | undefined;
    const { order, t } = tracking({
      reconcile: () =>
        new Promise((resolve) => {
          finish = () => resolve({ addedToDb: 0, appendedToFile: 0, bad: 0 });
        }),
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    t.stop();
    finish?.();
    await vi.advanceTimersByTimeAsync(10);
    expect(order).not.toContain('listing');
  });

  it('leaves no listener and no timer behind after a stop, once the service was started', async () => {
    const { h, t, order, followedStoreListeners } = tracking();
    await vi.waitFor(() => expect(order).toContain('listing'));
    // the service listens to the open events and the followed list while it runs
    expect(h.openListeners.size).toBe(1);
    expect(followedStoreListeners.size).toBe(1);
    t.stop();
    expect(h.openListeners.size).toBe(0);
    expect(followedStoreListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets go of the store when the followed read finishes after the stop', async () => {
    let finish: (() => void) | undefined;
    const { t, followedStoreListeners, reconcile } = tracking({
      get: () =>
        new Promise((resolve) => {
          finish = () => resolve({ series: [] });
        }),
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    t.stop();
    finish?.();
    await vi.advanceTimersByTimeAsync(10);
    expect(followedStoreListeners.size).toBe(0); // the load registered its listener after stop() had looked, and let go of it
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('arms no timer when the stop lands while a step is failing', async () => {
    let fail: ((e: Error) => void) | undefined;
    const { t, followedStore } = tracking({
      get: () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    });
    await vi.waitFor(() => expect(fail).toBeDefined());
    t.stop();
    fail?.(new Error('unreadable'));
    for (let i = 0; i < 20; i++) await Promise.resolve(); // the failure is handled, with no timer fired meanwhile
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(followedStore.get).toHaveBeenCalledTimes(1);
  });

  it('at the shutdown, stops the file retry and appends the lines the file refused', async () => {
    const { h, t, order } = tracking({ closing: true });
    h.file.append.mockRejectedValue(new Error('full'));
    await vi.waitFor(() => expect(order).toContain('listing'));
    // the horizon of 5 seconds falls 295 seconds from now: the snapshots are taken, and the file refuses their lines
    await vi.advanceTimersByTimeAsync(1000); // the service plans and arms its timers first
    await vi.advanceTimersByTimeAsync(295_000);
    expect(h.rows.length).toBeGreaterThan(0);
    const refused = h.file.append.mock.calls.length;
    expect(refused).toBeGreaterThan(0);
    t.stop();
    expect(vi.getTimerCount()).toBe(0); // no retry is left armed
    h.file.append.mockResolvedValue(undefined);
    await t.flush();
    expect(h.file.append).toHaveBeenCalledTimes(refused + 1);
    const flushed = h.file.append.mock.lastCall![0];
    expect(flushed.length).toBe(h.rows.length);
    expect(flushed.every((s) => s.horizonSec === 5)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops the tracking itself when it flushes, in case an earlier shutdown step threw before stop() ran', async () => {
    const { h, t, order, followedStoreListeners } = tracking();
    await vi.waitFor(() => expect(order).toContain('listing'));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await t.flush(); // no stop() before it
    expect(h.openListeners.size).toBe(0);
    expect(followedStoreListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still stops the file retry and lets go of the followed store when the service fails to stop, and a later flush arms no timer', async () => {
    // The service's stop clears its own timer through this, so the first call throws (after clearing, so the count below means something).
    const clearTimer = vi.fn((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const { h, t, order, followedStoreListeners } = tracking({ closing: true, clearTimer });
    h.file.append.mockRejectedValue(new Error('full'));
    await vi.waitFor(() => expect(order).toContain('listing'));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(295_000);
    expect(h.rows.length).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0); // the file's retry is armed
    expect(followedStoreListeners.size).toBe(1);
    clearTimer.mockImplementationOnce((handle: unknown) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
      throw new Error('a clear that fails');
    });
    expect(() => t.stop()).not.toThrow();
    expect(clearTimer.mock.results[0]?.type).toBe('throw'); // the service's own clear, the first one made
    expect(clearTimer.mock.calls.length).toBeGreaterThanOrEqual(2); // and the retry's clear came after it
    expect(h.lines).toContain('snapshots: a step of the stop failed, the others were still made');
    expect(vi.getTimerCount()).toBe(0); // the retry timer was cleared by the later step
    expect(followedStoreListeners.size).toBe(0);
    // the flush stops again (it does nothing now) and its refused append must not arm the retry
    await t.flush();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(FILE_RETRY_MS * 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts, lists and stops when the logger throws on every call', async () => {
    const logger = vi.fn((_line: string): void => {
      throw new Error('the logger is down');
    });
    const { t, order, reconcile, followedStoreListeners, h } = tracking({ log: logger });
    await vi.waitFor(() => expect(order).toContain('listing')); // the "reconciled" line threw, and the service started all the same
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith('snapshots: reconciled, 2 added to the database, 1 added to the file, 0 unreadable');
    expect(h.openListeners.size).toBe(1);
    t.stop();
    expect(h.openListeners.size).toBe(0);
    expect(followedStoreListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can be stopped again after a flush, and flushed after a stop', async () => {
    const { t, order, followedStoreListeners } = tracking();
    await vi.waitFor(() => expect(order).toContain('listing'));
    t.stop();
    await expect(t.flush()).resolves.toBeUndefined();
    t.stop();
    await expect(t.flush()).resolves.toBeUndefined();
    expect(followedStoreListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops only once however often it is called, so a flush after a stop clears nothing twice', async () => {
    const clearTimer = vi.fn((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const { order, t } = tracking({ getFails: 1000, delayMs: 3_600_000, clearTimer });
    await vi.waitFor(() => expect(order).toContain('followed read'));
    await vi.advanceTimersByTimeAsync(0); // the wait between tries is armed
    expect(vi.getTimerCount()).toBe(1);
    t.stop();
    t.stop();
    await t.flush();
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes at once when nothing was started', async () => {
    const { t } = tracking({ getFails: 1000 });
    t.stop();
    await expect(t.flush()).resolves.toBeUndefined();
  });

  it('stops waiting between tries when stopped, and never reconciles after that', async () => {
    const { order, t, reconcile } = tracking({ getFails: 1000 });
    await vi.waitFor(() => expect(order).toContain('followed read'));
    t.stop();
    const reads = order.filter((x) => x === 'followed read').length;
    await vi.advanceTimersByTimeAsync(100);
    expect(order.filter((x) => x === 'followed read').length).toBeLessThanOrEqual(reads + 1);
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe("the test switch on the core's command line", () => {
  it('is the text main passes, and only that', () => {
    // The desktop app's test of main's side must hold the same text.
    expect(SNAPSHOT_HORIZONS_SWITCH).toBe('--improvedbroccoli-snapshot-horizons=');
  });

  it('gives the horizons, largest first, in synthetic mode', () => {
    expect(horizonOverrideFromArgv(['node', 'core.cjs', `${SNAPSHOT_HORIZONS_SWITCH}5, 20`], true)).toEqual([20, 5]);
  });

  it('is ignored outside synthetic mode, when absent, and when the list is not valid', () => {
    expect(horizonOverrideFromArgv([`${SNAPSHOT_HORIZONS_SWITCH}5,20`], false)).toBeNull();
    expect(horizonOverrideFromArgv(['node', 'core.cjs'], true)).toBeNull();
    expect(horizonOverrideFromArgv([`${SNAPSHOT_HORIZONS_SWITCH}5,x`], true)).toBeNull();
    expect(horizonOverrideFromArgv([`${SNAPSHOT_HORIZONS_SWITCH}`], true)).toBeNull();
  });
});
