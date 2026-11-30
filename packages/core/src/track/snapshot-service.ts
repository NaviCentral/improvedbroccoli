/**
 * Takes the track record's snapshots (docs/track-record.md): for every event of a followed series,
 * and for any event open in an event view, one fresh read at each of the event's horizons before its close. It runs whenever the
 * core does, so snapshots are taken whether or not a panel is open.
 *
 * Everything outside (the clock, timers, Kalshi's reads, the store) comes in through `deps`, so the timing rules, which guard
 * rows that can't be fetched again, can be tested with fakes.
 */
import type { FollowedSeries, TrackSnapshot } from '@improvedbroccoli/protocol';
import { eventClose, eventOpen, horizonsFor, plannedHorizons } from './horizons';
import { keyText } from './snapshot-format';

/** The part of a market the planning needs: when it opens and closes, Unix seconds. */
export interface SnapshotMarketTimes {
  openTs: number | null;
  closeTs: number | null;
}

export interface ListedEvent {
  eventTicker: string;
  seriesTicker: string;
  markets: SnapshotMarketTimes[];
}

/** One series' listing: the events that could be read, and how many Kalshi returned that couldn't be. */
export interface SeriesListing {
  events: ListedEvent[];
  skipped: number;
}

export interface NotObservedContext {
  eventTicker: string;
  seriesTicker: string;
  horizonSec: number;
  closeTs: number;
  takenTs: number;
  reason: 'closed' | 'read-failed';
}

export interface SnapshotServiceDeps {
  nowMs(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  followed(): FollowedSeries[];
  onFollowedChange(cb: () => void): () => void;
  /** Events open in an event view. */
  openEvents(): string[];
  onOpenEventsChange(cb: () => void): () => void;
  /** The series' open and not-yet-open events. A listing with `skipped > 0` is partial. */
  listSeriesEvents(seriesTicker: string, signal: AbortSignal): Promise<SeriesListing>;
  /** For an event open in a view; null when Kalshi doesn't know it. */
  eventInfo(eventTicker: string, signal: AbortSignal): Promise<{ seriesTicker: string; markets: SnapshotMarketTimes[] } | null>;
  seriesFrequency(seriesTicker: string, signal: AbortSignal): Promise<string | null>;
  /**
   * One background-priority read of the event and the snapshot built from it. Throws when the read fails, and also when the read
   * happened too late (at or after the close, or more than 10 seconds after the horizon); the service treats every throw as a
   * failed attempt and `mayAttemptAt` alone decides whether another try is allowed.
   */
  takeSnapshot(eventTicker: string, seriesTicker: string, horizonSec: number, closeTs: number, signal: AbortSignal): Promise<TrackSnapshot>;
  notObserved(ctx: NotObservedContext): TrackSnapshot;
  hasSnapshot(keyText: string): Promise<boolean>;
  /** Writes the database row and the file line. */
  save(snapshot: TrackSnapshot): Promise<void>;
  /** The synthetic-only test switch: replaces the horizons from the series' frequency. */
  horizonsOverride?: number[] | null;
  /** Counts and fixed phrases only: never a ticker, never an error's text. */
  log?(message: string): void;
}

export interface SnapshotService {
  /** Resolves once the first listing and planning are done. Never rejects. */
  start(): Promise<void>;
  stop(): void;
}

/** How often every followed series is listed again. */
export const RELIST_MS = 15 * 60_000;
/** A pass in which a listing or lookup failed is run once more this long afterwards, besides the regular tick. */
export const RETRY_PASS_MS = 60_000;
/** A failed read is tried again this often... */
export const RETRY_EVERY_MS = 2_000;
/** ...until this long after the horizon. */
export const RETRY_WINDOW_MS = 10_000;
/** At most this many snapshot reads run at once, so a burst of horizons can't flood Kalshi or the owner's own reads. */
export const MAX_CONCURRENT_READS = 4;
/**
 * A timer longer than this is armed in pieces: `setTimeout` treats a delay over about 24.8 days as zero, and the monthly series'
 * 28-day horizon is longer than that.
 */
export const MAX_TIMER_MS = 6 * 3_600_000;

interface Job {
  key: string;
  eventTicker: string;
  seriesTicker: string;
  horizonSec: number;
  closeTs: number;
  atTs: number;
  /** The pending timer, whether waiting for the horizon, for the next retry or for a free read slot. */
  handle: unknown;
  running: boolean;
  cancelled: boolean;
  abort: AbortController;
  /** Ends a wait (a retry, or a place in the queue for a read slot) early when the job is cancelled. */
  wake: (() => void) | null;
}

interface PlannedEvent {
  eventTicker: string;
  seriesTicker: string;
  closeTs: number;
  horizons: { horizonSec: number; atTs: number }[];
}

/** The part of a row that names it; what a "not observed" row is built from. */
interface RowId {
  eventTicker: string;
  seriesTicker: string;
  horizonSec: number;
  closeTs: number;
}

/** What a pass found out about itself. */
interface Pass {
  signal: AbortSignal;
  /** True when any listing, lookup or frequency read failed, so the pass is run once more soon. */
  failed: boolean;
  /** Series whose frequency read already failed in this pass, so it is tried once per pass and not once per event. */
  frequencyFailed: Set<string>;
}

type SlotResult = { status: 'granted'; release: () => void } | { status: 'expired' } | { status: 'cancelled' };

interface SlotWaiter {
  grant(): void;
}

function jobKey(eventTicker: string, horizonSec: number, closeTs: number): string {
  return `${eventTicker}|${horizonSec}|${closeTs}`;
}

/** The table's key as text, so `hasSnapshot` asks the same question the store's unique key answers. */
function rowKeyText(eventTicker: string, horizonSec: number, closeTs: number): string {
  return keyText({ eventTicker, horizonSec, closeTs, source: 'quotes' });
}

export function createSnapshotService(deps: SnapshotServiceDeps): SnapshotService {
  const log = (message: string): void => {
    try {
      deps.log?.(message);
    } catch {
      // a failing logger must not stop the snapshots
    }
  };

  let running = false;
  let controller = new AbortController();
  let unsubscribe: (() => void)[] = [];
  let tickHandle: unknown = null;
  let retryHandle: unknown = null;

  const jobs = new Map<string, Job>();
  /** The last good listing per followed series, kept when a later listing fails so its timers survive. */
  const seriesListings = new Map<string, { events: ListedEvent[]; partial: boolean }>();
  /** The last good answer per view-only event; null means Kalshi doesn't know the event. */
  const eventInfos = new Map<string, { seriesTicker: string; markets: SnapshotMarketTimes[] } | null>();
  /** Series whose last listing failed, and events whose last lookup failed: asked again even by a pass that isn't a full one. */
  const listingFailed = new Set<string>();
  const infoFailed = new Set<string>();
  /** A frequency is looked up once per series; a failed lookup isn't kept, so it is asked again. */
  const frequencies = new Map<string, string | null>();
  /** Series followed when the service started whose missed horizons haven't been recorded yet. */
  const missedPending = new Set<string>();
  /**
   * When the service started, in ms. A "closed" row says improvedbroccoli wasn't running, so only a horizon before this gets one, however late the
   * listing that plans it comes.
   */
  let startedAtMs = 0;
  /**
   * "Not observed" rows waiting to be written, tried at the end of every pass: rows from jobs whose save failed, and
   * rows for jobs a pass found overdue (the machine slept).
   */
  const unsavedGaps = new Map<string, RowId & { reason: 'closed' | 'read-failed' }>();

  let refreshRunning: Promise<void> | null = null;
  /** Names the drain that owns `refreshRunning`, so an old drain finishing late can't clear a newer one's handle. */
  let drainToken: object | null = null;
  let wantRefresh = false;
  let wantFull = false;

  /** How many snapshot reads run now, and who waits for a place, in order. */
  let activeReads = 0;
  const slotQueue: SlotWaiter[] = [];

  const nowSec = (): number => Math.floor(deps.nowMs() / 1000);

  // ---- is the event still wanted? ------------------------------------------------------------------

  // A throwing dependency counts as "still wanted": losing a row that can't be fetched again is worse than writing one too many.
  function seriesFollowed(seriesTicker: string): boolean {
    try {
      return deps.followed().some((f) => f.seriesTicker === seriesTicker);
    } catch {
      return true;
    }
  }

  function wanted(eventTicker: string, seriesTicker: string): boolean {
    if (seriesFollowed(seriesTicker)) return true;
    try {
      return deps.openEvents().includes(eventTicker);
    } catch {
      return true;
    }
  }

  // ---- the cap on concurrent reads -----------------------------------------------------------------

  function pump(): void {
    while (activeReads < MAX_CONCURRENT_READS) {
      const next = slotQueue.shift();
      if (!next) return;
      next.grant();
    }
  }

  /** The release for a slot already counted in `activeReads`; it also runs when the job is aborted, so a read that ignores the abort can't hold its slot. */
  function makeRelease(job: Job): () => void {
    let done = false;
    const release = (): void => {
      if (done) return;
      done = true;
      job.abort.signal.removeEventListener('abort', release);
      activeReads -= 1;
      pump();
    };
    job.abort.signal.addEventListener('abort', release, { once: true });
    return release;
  }

  /**
   * Waits for one of the read slots. A job over the cap waits its turn, in order, and gives up when its window is over: the first
   * moment `mayAttemptAt` would say no. The caller then records the gap.
   */
  function acquireSlot(job: Job): Promise<SlotResult> {
    if (activeReads < MAX_CONCURRENT_READS && slotQueue.length === 0) {
      activeReads += 1;
      return Promise.resolve({ status: 'granted', release: makeRelease(job) });
    }
    return new Promise<SlotResult>((resolve) => {
      const waiter: SlotWaiter = {
        grant: () => {
          leave();
          activeReads += 1;
          resolve({ status: 'granted', release: makeRelease(job) });
        },
      };
      const leave = (): void => {
        const at = slotQueue.indexOf(waiter);
        if (at >= 0) slotQueue.splice(at, 1);
        job.wake = null;
        if (job.handle !== null) deps.clearTimer(job.handle);
        job.handle = null;
      };
      job.wake = () => {
        leave();
        resolve({ status: 'cancelled' });
      };
      // The first millisecond `mayAttemptAt` refuses: just past the retry window, or the close, whichever comes first.
      const endMs = Math.min(job.atTs * 1000 + RETRY_WINDOW_MS + 1, job.closeTs * 1000) - deps.nowMs();
      job.handle = deps.setTimer(() => {
        leave();
        resolve({ status: 'expired' });
      }, Math.max(0, endMs));
      slotQueue.push(waiter);
    });
  }

  // ---- one job per (event, horizon, close) ---------------------------------------------------------

  function cancelJob(job: Job): void {
    job.cancelled = true;
    job.abort.abort();
    if (job.handle !== null) deps.clearTimer(job.handle);
    job.handle = null;
    job.wake?.();
    if (jobs.get(job.key) === job) jobs.delete(job.key);
  }

  function arm(job: Job): void {
    if (job.cancelled) return;
    const remaining = job.atTs * 1000 - deps.nowMs();
    if (remaining > MAX_TIMER_MS) {
      job.handle = deps.setTimer(() => arm(job), MAX_TIMER_MS);
      return;
    }
    job.handle = deps.setTimer(() => {
      job.handle = null;
      void runJob(job);
    }, Math.max(0, remaining));
  }

  function sleep(job: Job, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      job.wake = resolve;
      job.handle = deps.setTimer(() => {
        job.handle = null;
        job.wake = null;
        resolve();
      }, ms);
    });
  }

  /** False for a horizon of a followed series that passed before the series was followed; true for a view-only event's or when the list can't be read. */
  function afterFollow(seriesTicker: string, atTs: number): boolean {
    try {
      const f = deps.followed().find((x) => x.seriesTicker === seriesTicker);
      return f === undefined || atTs > f.followedAt;
    } catch {
      return true;
    }
  }

  /** The window a read may start in: from the horizon to 10 seconds after it, and never at or after the close. */
  function mayAttemptAt(job: Job, tMs: number): boolean {
    return tMs <= job.atTs * 1000 + RETRY_WINDOW_MS && tMs < job.closeTs * 1000;
  }

  /** Writes the job's "not observed" row, and keeps it for the next pass when the write fails. */
  async function recordGap(job: Job, reason: 'closed' | 'read-failed', signal: AbortSignal): Promise<void> {
    const row: RowId = { eventTicker: job.eventTicker, seriesTicker: job.seriesTicker, horizonSec: job.horizonSec, closeTs: job.closeTs };
    const skip = (): boolean => job.cancelled || signal.aborted || !wanted(job.eventTicker, job.seriesTicker);
    const result = await saveNotObserved(row, reason, skip);
    if (result === 'failed' && !signal.aborted && !job.cancelled) {
      unsavedGaps.set(job.key, { ...row, reason });
      // Asks for the 60-second pass, so a failed write is tried again soon and not at the 15-minute listing.
      try {
        scheduleRetry();
      } catch {
        log('retry pass not scheduled');
      }
    }
  }

  async function runJob(job: Job): Promise<void> {
    job.running = true;
    const myController = controller;
    const stopped = (): boolean => job.cancelled || myController.signal.aborted;
    try {
      let attempted = false;
      for (;;) {
        if (stopped()) return;
        // Re-checked before every read: an unfollowed series or a closed view takes effect at once, not at the next pass.
        if (!wanted(job.eventTicker, job.seriesTicker)) {
          cancelJob(job);
          return;
        }
        // A timer that fires late (the machine slept) can find the window already over: nothing was watched, so the row says so.
        if (!mayAttemptAt(job, deps.nowMs())) {
          await recordGap(job, attempted ? 'read-failed' : 'closed', myController.signal);
          return;
        }
        try {
          let stored = false;
          try {
            stored = await deps.hasSnapshot(rowKeyText(job.eventTicker, job.horizonSec, job.closeTs));
          } catch {
            // A store check that fails counts as "not stored": the read goes ahead, and the store's unique key (and the wiring) take a
            // duplicate. Giving up here could lose a row that can't be fetched again.
            if (!stopped()) log('store check failed');
          }
          if (stored) return;
          // The check can take a while, so it is looked at again before queueing for a read slot: a job that was stopped or is no
          // longer wanted must not wait for a place, hold a timer or take one.
          if (stopped()) return;
          if (!wanted(job.eventTicker, job.seriesTicker)) {
            cancelJob(job);
            return;
          }
          const slot = await acquireSlot(job);
          if (slot.status === 'cancelled') return;
          if (slot.status === 'expired') {
            // Waited for a slot until the window closed. improvedbroccoli was running, so the row says the read failed, not that improvedbroccoli was closed
            // (`closed` is kept for time improvedbroccoli wasn't running).
            await recordGap(job, 'read-failed', myController.signal);
            return;
          }
          let snapshot: TrackSnapshot | null = null;
          let tooLate = false;
          try {
            if (stopped()) return;
            if (!wanted(job.eventTicker, job.seriesTicker)) {
              cancelJob(job);
              return;
            }
            // The wait for a slot may have used up the window.
            if (mayAttemptAt(job, deps.nowMs())) {
              attempted = true;
              snapshot = await deps.takeSnapshot(job.eventTicker, job.seriesTicker, job.horizonSec, job.closeTs, job.abort.signal);
            } else {
              tooLate = true;
            }
          } finally {
            slot.release();
          }
          if (tooLate) {
            // As above: the wait for a slot used up the window while improvedbroccoli was running.
            await recordGap(job, 'read-failed', myController.signal);
            return;
          }
          if (stopped()) return;
          // Re-checked before the save too: the series may have been unfollowed while the read was in flight.
          if (!wanted(job.eventTicker, job.seriesTicker)) {
            cancelJob(job);
            return;
          }
          const taken = snapshot as TrackSnapshot;
          // A last guard against a dependency that doesn't check the timing itself (the wiring does): a snapshot read at or after the
          // close, or more than 10 seconds after the horizon, would poison the scores, so it is a failed attempt.
          if (taken.takenTs >= Math.min(taken.closeTs, job.closeTs) || taken.takenTs > job.atTs + RETRY_WINDOW_MS / 1000) {
            throw new Error('snapshot taken outside its window');
          }
          await deps.save(taken);
          return;
        } catch {
          // Every throw is a failed attempt, a read that came too late included; `mayAttemptAt` decides whether to try again.
          attempted = true;
          if (stopped()) return;
          log('snapshot attempt failed');
        }
        // Decide now, not after the wait, so the gap is recorded as soon as no further try is allowed.
        if (!mayAttemptAt(job, deps.nowMs() + RETRY_EVERY_MS)) {
          await recordGap(job, 'read-failed', myController.signal);
          return;
        }
        await sleep(job, RETRY_EVERY_MS);
      }
    } finally {
      job.running = false;
      if (jobs.get(job.key) === job) jobs.delete(job.key);
    }
  }

  /**
   * Writes a "not observed" row unless a snapshot is already stored or `skip()` says the write is no longer wanted (the service
   * stopped, the job was cancelled, the series was unfollowed). `skip` is asked again right before the write.
   */
  async function saveNotObserved(row: RowId, reason: 'closed' | 'read-failed', skip: () => boolean): Promise<'done' | 'skipped' | 'failed'> {
    try {
      if (skip()) return 'skipped';
      if (await deps.hasSnapshot(rowKeyText(row.eventTicker, row.horizonSec, row.closeTs))) return 'done';
      if (skip()) return 'skipped';
      await deps.save(deps.notObserved({ ...row, takenTs: nowSec(), reason }));
      return 'done';
    } catch {
      log('not-observed row failed');
      return 'failed';
    }
  }

  // ---- listing and planning ------------------------------------------------------------------------

  async function frequencyOf(seriesTicker: string, pass: Pass): Promise<{ ok: true; value: string | null } | { ok: false }> {
    if (frequencies.has(seriesTicker)) return { ok: true, value: frequencies.get(seriesTicker) ?? null };
    if (pass.frequencyFailed.has(seriesTicker)) return { ok: false };
    try {
      const value = await deps.seriesFrequency(seriesTicker, pass.signal);
      if (pass.signal.aborted) return { ok: false };
      frequencies.set(seriesTicker, value);
      return { ok: true, value };
    } catch {
      if (!pass.signal.aborted) {
        pass.failed = true;
        pass.frequencyFailed.add(seriesTicker);
      }
      return { ok: false };
    }
  }

  /** The event's horizons with their times, or null when they can't be worked out right now. */
  async function planEvent(eventTicker: string, seriesTicker: string, markets: SnapshotMarketTimes[], pass: Pass): Promise<PlannedEvent | null> {
    const close = eventClose(markets);
    if (close === null || close === undefined) return null;
    let horizons: number[];
    const override = deps.horizonsOverride;
    if (override) {
      horizons = override;
    } else {
      const f = await frequencyOf(seriesTicker, pass);
      if (!f.ok) return null;
      // A frequency improvedbroccoli doesn't recognise (or none) takes the longest set, which `horizonsFor` handles.
      horizons = horizonsFor(f.value ?? '');
    }
    // From the latest open, so every market is open when the snapshot is read.
    const planned = plannedHorizons(close, eventOpen(markets), horizons);
    return { eventTicker, seriesTicker, closeTs: close, horizons: planned.map((h) => ({ horizonSec: h.horizonSec, atTs: h.atTs })) };
  }

  /** Returns true when the pass hit a failed listing or lookup, so the caller schedules one more. */
  async function refresh(full: boolean, signal: AbortSignal): Promise<boolean> {
    const pass: Pass = { signal, failed: false, frequencyFailed: new Set() };
    const followedNow = new Set(deps.followed().map((f) => f.seriesTicker));
    const viewNow = new Set(deps.openEvents());

    // The series are listed one at a time, so the read load stays small however many are followed.
    for (const series of [...seriesListings.keys()]) if (!followedNow.has(series)) seriesListings.delete(series);
    for (const series of [...listingFailed]) if (!followedNow.has(series)) listingFailed.delete(series);
    for (const series of followedNow) {
      if (signal.aborted) return false;
      if (!full && seriesListings.has(series) && !listingFailed.has(series)) continue;
      try {
        const listing = await deps.listSeriesEvents(series, signal);
        if (signal.aborted) return false;
        const skipped = Number.isFinite(listing.skipped) ? listing.skipped : 0;
        seriesListings.set(series, { events: listing.events, partial: skipped > 0 });
        listingFailed.delete(series);
        // A partial listing can't tell "gone" from "skipped", so nothing is cancelled for it below.
        if (skipped > 0) log(`series listing partial: ${skipped} skipped`);
      } catch {
        if (signal.aborted) return false;
        pass.failed = true;
        listingFailed.add(series);
        log('series listing failed');
      }
    }

    const listedTickers = new Set<string>();
    for (const l of seriesListings.values()) for (const e of l.events) listedTickers.add(e.eventTicker);

    for (const ticker of [...eventInfos.keys()]) if (!viewNow.has(ticker)) eventInfos.delete(ticker);
    for (const ticker of [...infoFailed]) if (!viewNow.has(ticker)) infoFailed.delete(ticker);
    for (const ticker of viewNow) {
      if (signal.aborted) return false;
      if (listedTickers.has(ticker)) continue;
      if (!full && eventInfos.has(ticker) && !infoFailed.has(ticker)) continue;
      try {
        const info = await deps.eventInfo(ticker, signal);
        if (signal.aborted) return false;
        eventInfos.set(ticker, info);
        infoFailed.delete(ticker);
      } catch {
        if (signal.aborted) return false;
        pass.failed = true;
        infoFailed.add(ticker);
        log('event lookup failed');
      }
    }

    // Plan every candidate event. `unplanned` holds the events that couldn't be planned just now (a failed lookup, or a partial
    // listing that left them out), so a hiccup doesn't cancel timers that are still right.
    const unplanned = new Set<string>();
    const planned: PlannedEvent[] = [];
    const seen = new Set<string>();

    const consider = async (eventTicker: string, seriesTicker: string, markets: SnapshotMarketTimes[]): Promise<PlannedEvent | null> => {
      if (seen.has(eventTicker)) return null;
      seen.add(eventTicker);
      const plan = await planEvent(eventTicker, seriesTicker, markets, pass);
      if (signal.aborted) return null;
      if (!plan) {
        unplanned.add(eventTicker);
        return null;
      }
      planned.push(plan);
      return plan;
    };

    const seriesPlans = new Map<string, PlannedEvent[]>();
    const missedFailed = new Set<string>();
    const partialListed = new Map<string, Set<string>>();
    for (const [series, listing] of seriesListings) {
      const list: PlannedEvent[] = [];
      for (const e of listing.events) {
        const plan = await consider(e.eventTicker, e.seriesTicker || series, e.markets);
        if (signal.aborted) return false;
        if (plan) list.push(plan);
        else if (unplanned.has(e.eventTicker)) missedFailed.add(series);
      }
      seriesPlans.set(series, list);
      if (listing.partial) {
        // Events the listing skipped may have missed horizons nobody has recorded yet, so the series stays pending.
        missedFailed.add(series);
        partialListed.set(series, new Set(listing.events.map((e) => e.eventTicker)));
      }
    }
    for (const ticker of viewNow) {
      if (listedTickers.has(ticker)) continue;
      const info = eventInfos.get(ticker);
      if (info === undefined) {
        // Never looked up, or the lookup just failed: keep any timers it has. Null means Kalshi doesn't know it.
        unplanned.add(ticker);
        continue;
      }
      if (info === null) continue;
      await consider(ticker, info.seriesTicker, info.markets);
      if (signal.aborted) return false;
    }

    // The clock is read now, after every await above, so a slow lookup can't leave the plan a stale "now".
    const nowMs = deps.nowMs();
    // An event whose close has passed is dropped from the plan.
    const live = planned.filter((p) => p.closeTs * 1000 > nowMs);
    const desired = new Set<string>();
    for (const plan of live) for (const h of plan.horizons) desired.add(jobKey(plan.eventTicker, h.horizonSec, plan.closeTs));

    // Reconcile the timers: keep what is still planned (never a second timer for the same horizon), drop what no longer is.
    for (const job of [...jobs.values()]) {
      if (desired.has(job.key)) continue;
      if (unplanned.has(job.eventTicker)) continue;
      const missingFromPartial = partialListed.get(job.seriesTicker);
      if (missingFromPartial && !missingFromPartial.has(job.eventTicker)) continue; // a partial listing may simply have skipped it
      // A job whose window has started (reading, waiting to retry, or queued for a read slot) is never cancelled for leaving a
      // listing: it finishes under its own checks, which end it when the event is no longer wanted or the window is over.
      if (job.running) continue;
      const horizonPassed = job.atTs * 1000 <= nowMs;
      // Its timer is due and the window is still open (the pass only came first by a moment): the timer reads as usual.
      if (horizonPassed && mayAttemptAt(job, nowMs)) continue;
      cancelJob(job);
      // A job that never ran although its horizon passed (the machine slept, so this pass came before its overdue timer) would have
      // recorded a "closed" gap itself; cancelling it must not lose that row. The write is left to the end of the pass.
      if (horizonPassed) {
        unsavedGaps.set(job.key, {
          eventTicker: job.eventTicker,
          seriesTicker: job.seriesTicker,
          horizonSec: job.horizonSec,
          closeTs: job.closeTs,
          reason: 'closed',
        });
      }
    }
    for (const plan of live) {
      // The followed set or the open views may have changed while the listings were pending: new timers only for what is wanted now.
      if (!wanted(plan.eventTicker, plan.seriesTicker)) continue;
      for (const h of plan.horizons) {
        if (h.atTs >= plan.closeTs) continue;
        const key = jobKey(plan.eventTicker, h.horizonSec, plan.closeTs);
        if (h.atTs * 1000 < nowMs) {
          // A horizon that passed a moment ago and is still within its retry window gets its read like one whose timer is due, not a
          // permanent "closed" row. `arm` makes the delay zero. One that already has a gap waiting to be saved, or that
          // passed before the series was followed, is left alone.
          if (nowMs > h.atTs * 1000 + RETRY_WINDOW_MS || unsavedGaps.has(key) || !afterFollow(plan.seriesTicker, h.atTs)) continue;
        }
        if (jobs.has(key)) continue;
        const job: Job = {
          key,
          eventTicker: plan.eventTicker,
          seriesTicker: plan.seriesTicker,
          horizonSec: h.horizonSec,
          closeTs: plan.closeTs,
          atTs: h.atTs,
          handle: null,
          running: false,
          cancelled: false,
          abort: new AbortController(),
          wake: null,
        };
        jobs.set(key, job);
        arm(job);
      }
    }

    // Horizons that passed unread: followed series only, and only after the series was followed. One that passed
    // before this service started is "closed" (improvedbroccoli was); one at or after the start, past its retry window with no job, passed while
    // improvedbroccoli ran but its listing came too late to read it, so it is "read-failed", never "closed".
    for (const series of [...missedPending]) {
      if (signal.aborted) return false;
      // Read again here: the owner may have unfollowed the series while this pass was waiting.
      const followedAt = deps.followed().find((f) => f.seriesTicker === series)?.followedAt;
      if (followedAt === undefined) {
        missedPending.delete(series);
        continue;
      }
      if (!seriesListings.has(series)) continue; // not listed yet: try again at the next listing
      let allDone = !missedFailed.has(series);
      for (const plan of seriesPlans.get(series) ?? []) {
        if (plan.closeTs * 1000 <= nowMs) continue;
        for (const h of plan.horizons) {
          if (!(h.atTs > followedAt) || h.atTs * 1000 >= nowMs) continue;
          const key = jobKey(plan.eventTicker, h.horizonSec, plan.closeTs);
          if (jobs.has(key)) continue;
          // A row already held in `unsavedGaps` has its own reason (a job that saw its read fail, say) and is written below; writing
          // "closed" for it here first would take its key and the true reason would be dropped as already stored.
          if (unsavedGaps.has(key)) continue;
          const result = await saveNotObserved(
            { eventTicker: plan.eventTicker, seriesTicker: plan.seriesTicker, horizonSec: h.horizonSec, closeTs: plan.closeTs },
            h.atTs * 1000 < startedAtMs ? 'closed' : 'read-failed',
            () => signal.aborted || !seriesFollowed(series),
          );
          if (signal.aborted) return false;
          if (result === 'failed') {
            allDone = false;
            pass.failed = true; // asks for the 60-second pass
          }
        }
      }
      if (allDone) missedPending.delete(series);
    }

    // "Not observed" rows from jobs whose save failed are tried again now, unless nobody wants the event any more.
    for (const [key, gap] of [...unsavedGaps]) {
      if (signal.aborted) return false;
      if (!wanted(gap.eventTicker, gap.seriesTicker)) {
        unsavedGaps.delete(key);
        continue;
      }
      const result = await saveNotObserved(gap, gap.reason, () => signal.aborted || !wanted(gap.eventTicker, gap.seriesTicker));
      if (signal.aborted) return false;
      if (result === 'failed') pass.failed = true; // the row stays kept, and the 60-second pass tries it again
      else unsavedGaps.delete(key);
    }
    return pass.failed;
  }

  async function drain(token: object, myController: AbortController): Promise<void> {
    try {
      // The loop watches its own run's controller, not the current one: after a stop and a restart an old drain must end, not carry on.
      while (wantRefresh && !myController.signal.aborted) {
        const full = wantFull;
        wantRefresh = false;
        wantFull = false;
        let failed = false;
        try {
          failed = await refresh(full, myController.signal);
        } catch {
          log('planning failed');
          failed = true;
        }
        if (failed && !myController.signal.aborted) {
          // Guarded on its own, as in `recordGap`: a timer that can't be armed must not end the loop, or a request that came in
          // during the pass would wait for the next request or the 15-minute listing.
          try {
            scheduleRetry();
          } catch {
            log('retry pass not scheduled');
          }
        }
      }
    } catch {
      // A safety net only: nothing in the loop is expected to throw now, but the drain must still clear its handle below.
      log('refresh loop failed');
    }
    // Cleared in the same step as the loop's last check, so a request that comes in right after is never lost. Only by the drain
    // that owns the handle: an old one finishing late must not clear a newer one's. Reached after a throw too, so no
    // throw can leave the handle set with every later request waiting on a drain that has already ended.
    if (drainToken === token) {
      refreshRunning = null;
      drainToken = null;
    }
  }

  function requestRefresh(full: boolean): Promise<void> {
    wantRefresh = true;
    if (full) wantFull = true;
    if (!refreshRunning) {
      const token = {};
      drainToken = token;
      refreshRunning = drain(token, controller);
    }
    return refreshRunning;
  }

  function scheduleTick(): void {
    tickHandle = deps.setTimer(() => {
      if (!running) return;
      scheduleTick();
      void requestRefresh(true);
    }, RELIST_MS);
  }

  /** One more pass after a failed one; a second failure before it runs doesn't stack a second timer. */
  function scheduleRetry(): void {
    if (!running || retryHandle !== null) return;
    retryHandle = deps.setTimer(() => {
      retryHandle = null;
      if (running) void requestRefresh(false);
    }, RETRY_PASS_MS);
  }

  return {
    async start(): Promise<void> {
      if (running) return;
      // Everything that can throw happens before any state is committed, and what was already subscribed is undone if a later
      // step throws: a failed start leaves the service stopped, as it was.
      const offs: (() => void)[] = [];
      const nextController = new AbortController();
      let seriesAtStart: string[];
      let startedAt: number;
      try {
        // Read here with the rest, so a followed list that can't be read leaves nothing half built.
        seriesAtStart = deps.followed().map((f) => f.seriesTicker);
        startedAt = deps.nowMs();
        offs.push(deps.onFollowedChange(() => (running ? void requestRefresh(false) : undefined)));
        offs.push(deps.onOpenEventsChange(() => (running ? void requestRefresh(false) : undefined)));
        tickHandle = null;
        scheduleTick();
      } catch {
        for (const off of offs) {
          try {
            off();
          } catch {
            // nothing more to do: the start has failed
          }
        }
        if (tickHandle !== null) {
          try {
            deps.clearTimer(tickHandle);
          } catch {
            // nothing more to do: the start has failed
          }
        }
        tickHandle = null;
        log('start failed');
        return;
      }
      running = true;
      controller = nextController;
      unsubscribe = offs;
      refreshRunning = null;
      drainToken = null;
      wantRefresh = false;
      wantFull = false;
      startedAtMs = startedAt;
      for (const series of seriesAtStart) missedPending.add(series);
      await requestRefresh(true);
    },

    stop(): void {
      if (!running) return;
      running = false;
      controller.abort();
      for (const off of unsubscribe) {
        try {
          off();
        } catch {
          // nothing to do: the service is stopping
        }
      }
      unsubscribe = [];
      if (tickHandle !== null) deps.clearTimer(tickHandle);
      tickHandle = null;
      if (retryHandle !== null) deps.clearTimer(retryHandle);
      retryHandle = null;
      for (const job of [...jobs.values()]) cancelJob(job);
      jobs.clear();
      seriesListings.clear();
      eventInfos.clear();
      listingFailed.clear();
      infoFailed.clear();
      missedPending.clear();
      unsavedGaps.clear();
      wantRefresh = false;
      wantFull = false;
      // The running drain, if any, is let go: a restart gets a new one, and this one ends at its next check.
      refreshRunning = null;
      drainToken = null;
    },
  };
}
