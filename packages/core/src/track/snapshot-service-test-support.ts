import type { FollowedSeries, TrackSnapshot } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, vi } from 'vitest';
import { keyText } from './snapshot-format';
import { createSnapshotService, type ListedEvent, type NotObservedContext, type SnapshotServiceDeps } from './snapshot-service';

/** A whole second, so the horizon arithmetic below is exact. */
export const T0 = 1_800_000_000;
export const SER = 'KXSER';


/** Installs the fake clock for each test of the file that calls it (call it once at the top of the file). */
export function useFakeClock(): void {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

export const nowSec = (): number => Math.floor(Date.now() / 1000);
export const rowKey = (eventTicker: string, horizonSec: number, closeTs: number): string =>
  keyText({ eventTicker, horizonSec, closeTs, source: 'quotes' });

export function listed(eventTicker: string, closeTs: number, openTs: number | null = null, seriesTicker = SER): ListedEvent {
  return { eventTicker, seriesTicker, markets: [{ openTs, closeTs }] };
}

/** `takenTs` is when the read happened: a read that is answered later was still taken when it started. */
export function snap(eventTicker: string, seriesTicker: string, horizonSec: number, closeTs: number, takenTs = nowSec()): TrackSnapshot {
  return {
    v: 1,
    eventTicker,
    seriesTicker,
    horizonSec,
    closeTs,
    takenTs,
    requestedAtMs: Date.now(),
    observed: true,
    notObservedReason: null,
    proof: { kind: 'proven' },
    method: 'power',
    markets: [],
    distribution: null,
  };
}

export interface Options {
  followed?: FollowedSeries[];
  open?: string[];
  /** Per series: what its listing returns. */
  listings?: Record<string, ListedEvent[]>;
  /** Per event open in a view and not listed by a followed series. */
  infos?: Record<string, { seriesTicker: string; markets: { openTs: number | null; closeTs: number | null }[] } | null>;
  frequency?: string | null;
  horizonsOverride?: number[] | null;
  stored?: string[];
}

export function harness(o: Options = {}) {
  const state = {
    followed: o.followed ?? [],
    open: o.open ?? [],
    listings: { ...(o.listings ?? {}) } as Record<string, ListedEvent[] | Error>,
    infos: { ...(o.infos ?? {}) } as NonNullable<Options['infos']>,
    /** Per series: how many events its listing says it skipped. */
    skipped: {} as Record<string, number>,
  };
  const stored = new Set(o.stored ?? []);
  const saved: TrackSnapshot[] = [];
  const takes: { eventTicker: string; horizonSec: number; at: number }[] = [];
  const notObservedCalls: NotObservedContext[] = [];
  const logs: string[] = [];
  const followedListeners = new Set<() => void>();
  const openListeners = new Set<() => void>();
  let activeListings = 0;
  let maxActiveListings = 0;
  const timerDelays: number[] = [];

  const takeSnapshot = vi.fn(async (eventTicker: string, seriesTicker: string, horizonSec: number, closeTs: number, _signal?: AbortSignal) => {
    takes.push({ eventTicker, horizonSec, at: Date.now() });
    return snap(eventTicker, seriesTicker, horizonSec, closeTs);
  });
  const listSeriesEvents = vi.fn(async (series: string) => {
    activeListings += 1;
    maxActiveListings = Math.max(maxActiveListings, activeListings);
    try {
      await Promise.resolve();
      const r = state.listings[series] ?? [];
      if (r instanceof Error) throw r;
      return { events: r, skipped: state.skipped[series] ?? 0 };
    } finally {
      activeListings -= 1;
    }
  });
  const eventInfo = vi.fn(async (eventTicker: string) => state.infos[eventTicker] ?? null);
  const seriesFrequency = vi.fn(async () => (o.frequency === undefined ? 'hourly' : o.frequency));
  const hasSnapshot = vi.fn(async (key: string) => stored.has(key));
  const save = vi.fn(async (s: TrackSnapshot) => {
    saved.push(s);
    stored.add(rowKey(s.eventTicker, s.horizonSec, s.closeTs));
  });

  const deps: SnapshotServiceDeps = {
    nowMs: () => Date.now(),
    setTimer: (fn, ms) => {
      timerDelays.push(ms);
      return setTimeout(fn, ms);
    },
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    followed: () => state.followed,
    onFollowedChange: (cb) => {
      followedListeners.add(cb);
      return () => followedListeners.delete(cb);
    },
    openEvents: () => state.open,
    onOpenEventsChange: (cb) => {
      openListeners.add(cb);
      return () => openListeners.delete(cb);
    },
    listSeriesEvents,
    eventInfo,
    seriesFrequency,
    takeSnapshot,
    notObserved: (ctx) => {
      notObservedCalls.push(ctx);
      return {
        ...snap(ctx.eventTicker, ctx.seriesTicker, ctx.horizonSec, ctx.closeTs),
        takenTs: ctx.takenTs,
        requestedAtMs: null,
        observed: false,
        notObservedReason: ctx.reason,
        proof: null,
        method: null,
      };
    },
    hasSnapshot,
    save,
    horizonsOverride: o.horizonsOverride,
    log: (m) => logs.push(m),
  };
  const svc = createSnapshotService(deps);
  return {
    svc,
    state,
    stored,
    saved,
    takes,
    notObservedCalls,
    logs,
    takeSnapshot,
    listSeriesEvents,
    eventInfo,
    seriesFrequency,
    save,
    timerDelays,
    maxActiveListings: () => maxActiveListings,
    changeFollowed: () => followedListeners.forEach((cb) => cb()),
    changeOpen: () => openListeners.forEach((cb) => cb()),
    followedListenerCount: () => followedListeners.size,
    openListenerCount: () => openListeners.size,
    deps,
  };
}

/** Moves the fake clock forward by whole seconds, letting every timer and promise along the way run. */
export const advance = async (seconds: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
};

/** A harness whose every read fails. */
export function failingRead(close: number, horizons: number[], extra: Partial<Options> = {}) {
  const h = harness({ followed: [{ seriesTicker: SER, followedAt: T0 }], listings: { [SER]: [listed('E1', close)] }, horizonsOverride: horizons, ...extra });
  h.takeSnapshot.mockImplementation(async (eventTicker, _seriesTicker, horizonSec) => {
    h.takes.push({ eventTicker, horizonSec, at: Date.now() });
    throw new Error('read failed');
  });
  return h;
}

/** Makes every read wait until the test answers it. */
export function waitingReads(h: ReturnType<typeof harness>) {
  const reads: { release: () => void; fail: () => void }[] = [];
  h.takeSnapshot.mockImplementation(
    (eventTicker, seriesTicker, horizonSec, closeTs) =>
      new Promise<TrackSnapshot>((resolve, reject) => {
        const startedSec = nowSec();
        reads.push({ release: () => resolve(snap(eventTicker, seriesTicker, horizonSec, closeTs, startedSec)), fail: () => reject(new Error('read failed')) });
      }),
  );
  return reads;
}

/** One followed series with one listed event per ticker, all closing at `close`, planned with the one horizon `horizonSec`. */
export function eventsHarness(tickers: string[], close: number, horizonSec: number, extra: Partial<Options> = {}) {
  return harness({
    followed: [{ seriesTicker: SER, followedAt: T0 }],
    listings: { [SER]: tickers.map((t) => listed(t, close)) },
    horizonsOverride: [horizonSec],
    ...extra,
  });
}
