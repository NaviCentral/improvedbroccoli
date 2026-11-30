/**
 * Joins the snapshot service (snapshot-service.ts) to the core's real parts (docs/track-record.md): Kalshi's reads, the storage, the
 * append-only file, the followed series and the event views. The service decides when to read; this module only says how, so each
 * adapter is a few lines that a fake can stand in for in a test.
 *
 * **Why every read here is at the background priority:** snapshots are taken whether or not a panel is open, and the owner's own
 * reads (an event view, the ladder, a chart) must go first.
 *
 * **What is logged:** counts and fixed phrases only (the data boundary in CLAUDE.md). A ticker, a URL or an error's text never reaches
 * the log, because the log goes to the main process's console.
 */
import type { FollowedSeries, TrackSnapshot } from '@improvedbroccoli/protocol';
import type { EventLive } from '../events/event-live';
import { Priority } from '../kalshi/rate-limiter';
import type { EventWithMarkets } from '../kalshi/types';
import { pastFailed, readEvent, readEventView, readSeries, type EventReadClient, type PastResults, type ReadDeps } from '../pricing/reads';
import type { Resolutions } from '../pricing/resolutions';
import type { FollowedSeriesStore } from './followed-series-store';
import { eventClose, parseHorizonOverride } from './horizons';
import { buildSnapshot, notObservedSnapshot, type SuccessfulEventRead } from './snapshot-builder';
import type { SnapshotFile, SnapshotStore } from './snapshot-file';
import { keyText, parseTrackSnapshot, snapshotKey, toRow, type SnapshotKey } from './snapshot-format';
import { createSnapshotService, RETRY_WINDOW_MS, type ListedEvent, type SnapshotService, type SnapshotServiceDeps } from './snapshot-service';

/** How many events one listing asks for per status: Kalshi's page maximum for events. A 15-minute series lists about 48 at a time. */
export const LIST_LIMIT = 200;

/** How long a snapshot line the file refused, or a row the database refused, waits before the next try, when no other save comes first. */
export const FILE_RETRY_MS = 60_000;

/**
 * A snapshot's event read came back after its window: at or after the close, or more than 10 seconds after the horizon.
 * Such a read says nothing about the horizon, so it is never recorded; the service counts it as a failed attempt. The message is fixed:
 * no ticker or time goes into it.
 */
export class SnapshotTooLate extends Error {
  constructor() {
    super('the event was read after the snapshot window');
    this.name = 'SnapshotTooLate';
  }
}

/** What the wiring keeps beyond the service's own needs: the file lines still waiting, which the shutdown must not lose. */
export interface SnapshotFileKeeper {
  /**
   * Tries once more to append the lines the file refused, behind the lines of the saves in flight (each queued its line when it
   * started). Does not wait for a database insert. Never starts a timer.
   */
  flushFile(): Promise<void>;
  /** Cancels the once-a-minute retry, and keeps it from being armed again. */
  stopFileRetry(): void;
}

/**
 * The client's methods the snapshots use: the event reads, and the series listing with its markets. The past results' settled
 * markets are read by the event service, whose store the snapshots ask (`EventLive.pastResultsFor`).
 */
export interface SnapshotClient extends EventReadClient {
  eventsWithMarkets(
    q: { seriesTicker: string; status: 'unopened' | 'open'; limit: number; minCloseTs?: number },
    priority?: Priority,
  ): Promise<{ events: EventWithMarkets[]; skipped: number }>;
}

/** The followed series, as the service reads them: a list it can ask for at once, and the changes to it. */
export interface FollowedMirror {
  list(): FollowedSeries[];
  onChange(cb: () => void): () => void;
}

export interface SnapshotWiringParts {
  client: SnapshotClient;
  /** The core's clock. */
  nowMs?: () => number;
  /** The series' resolutions (the bundled file, with the fake's in synthetic mode). Asked for at each snapshot. */
  resolutions: () => Resolutions;
  store: Pick<SnapshotStore, 'insertSnapshots' | 'snapshotRows'>;
  file: Pick<SnapshotFile, 'append'>;
  followed: FollowedMirror;
  /** The open events, and the series' past results from the event views' own store (`pastResultsFor`), so a series is read once a run. */
  eventLive: Pick<EventLive, 'openEvents' | 'onOpenEventsChange' | 'pastResultsFor'>;
  /** The synthetic-only test switch. */
  horizonsOverride?: number[] | null;
  log?: (message: string) => void;
  /** Timers, injectable so the service's own timing can be tested elsewhere; the real ones by default. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Whether the snapshot reads back as itself after the JSON round trip the database and the file give it. */
function readsBack(snapshot: TrackSnapshot): boolean {
  try {
    return parseTrackSnapshot(JSON.parse(JSON.stringify(snapshot))) !== null;
  } catch {
    return false;
  }
}

/** Parses a key's text (from `keyText`) back to the key it was made from; throws on anything else, so a wrong question is never answered "no". */
function keyOfText(text: string): SnapshotKey {
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw) || raw.length !== 4) throw new TypeError('not a snapshot key');
  const [eventTicker, horizonSec, closeTs, source] = raw as unknown[];
  if (typeof eventTicker !== 'string' || typeof horizonSec !== 'number' || typeof closeTs !== 'number' || source !== 'quotes') {
    throw new TypeError('not a snapshot key');
  }
  return { eventTicker, horizonSec, closeTs, source };
}

/**
 * The command-line switch main gives the core's process for the test switch IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS (the desktop app's main must
 * hold the same text: the core imports nothing from the desktop app, so the two are kept equal by a test on each side).
 */
export const SNAPSHOT_HORIZONS_SWITCH = '--improvedbroccoli-snapshot-horizons=';

/**
 * The test switch's horizons from the core process's command line, in synthetic mode only: the real horizons are minutes
 * to days away, and the packaged check needs seconds. Outside synthetic mode, or when the value isn't a valid list
 * (`parseHorizonOverride`), it is ignored, so a stray switch can never change what a real run records.
 */
export function horizonOverrideFromArgv(argv: readonly string[], synthetic: boolean): number[] | null {
  if (!synthetic) return null;
  const arg = argv.find((a) => a.startsWith(SNAPSHOT_HORIZONS_SWITCH));
  return arg === undefined ? null : parseHorizonOverride(arg.slice(SNAPSHOT_HORIZONS_SWITCH.length));
}

/** What the service needs of the core, built from the core's parts. */
export function buildSnapshotDeps(parts: SnapshotWiringParts): SnapshotServiceDeps & SnapshotFileKeeper {
  const nowMs = parts.nowMs ?? Date.now;
  const log = (message: string): void => {
    try {
      parts.log?.(message);
    } catch {
      // a failing logger must not lose a snapshot or break the file's queue below
    }
  };
  const setTimer = parts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = parts.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const readDeps: ReadDeps<EventReadClient> = { client: parts.client, now: () => Math.floor(nowMs() / 1000), nowMs };

  /**
   * The past results a snapshot's proof needs, from the event views' store (`EventLive.pastResultsFor`), read once and kept for the
   * core's life whoever asks first, so a snapshot every few minutes doesn't read the settled markets each time and a series an event
   * view has read isn't read again (2026-11-27): the held result, or a read already in flight (the series' listing's or an event view's) or, with
   * none, one read here. A read in flight that fails gets one more try, since the proof is the point of the snapshot and 15 minutes
   * is long to wait; a read made here is not repeated. A failed read throws: the attempt fails, and the service tries again inside
   * the window or records the gap, where the snapshot built without its proof would have been kept for good.
   */
  async function goodPastResults(seriesTicker: string): Promise<PastResults> {
    const first = parts.eventLive.pastResultsFor(seriesTicker);
    let past = await first.result;
    if (first.joined && (past === null || pastFailed(past))) past = await parts.eventLive.pastResultsFor(seriesTicker).result;
    if (past === null || pastFailed(past)) throw new Error('the past results could not be read');
    return past;
  }

  // ---- The two copies: a line the file refused, or a row the database refused, is kept and tried again later ----
  const waiting: TrackSnapshot[] = [];
  /** Rows the database refused. The file holds their lines, so the next start's reconciliation adds them if this run never does. */
  const dbWaiting: TrackSnapshot[] = [];
  /**
   * The keys of the snapshots this run started saving, added before the save's first await. The table may not hold one yet (its
   * insert is still out, or was refused), but a copy exists in the file or in memory, so the service must not write a "not observed"
   * row under the same key: that row would take the key and the real snapshot could never be added.
   */
  const savedKeys = new Set<string>();
  let fileQueue: Promise<void> = Promise.resolve();
  let dbQueue: Promise<void> = Promise.resolve();
  let retryTimer: unknown = null;
  let retryStopped = false;

  function armRetry(): void {
    if (retryTimer !== null || retryStopped || (waiting.length === 0 && dbWaiting.length === 0)) return;
    // One timer serves both copies. The timer isn't used at the shutdown: the file's last retry is made once by `flushFile`, and the
    // database's isn't made at all, since a row only the file holds is added by the next start's reconciliation.
    retryTimer = setTimer(() => {
      retryTimer = null;
      void appendToFile(null);
      void insertWaiting();
    }, FILE_RETRY_MS);
  }

  /**
   * Appends the waiting lines and `extra` in one go, one append at a time. A refusal puts them all back, in order, and arms the retry.
   * The queue never rejects, so one failure cannot stop the appends after it.
   */
  function appendToFile(extra: TrackSnapshot | null): Promise<void> {
    const run = fileQueue.then(async () => {
      const batch = [...waiting.splice(0), ...(extra ? [extra] : [])];
      if (batch.length === 0) return;
      try {
        await parts.file.append(batch);
      } catch {
        waiting.unshift(...batch);
        log('snapshot: the file copy could not be written, it will be tried again');
        armRetry();
      }
    });
    fileQueue = run;
    return run;
  }

  /** Inserts the rows the database refused, one try at a time. A refusal puts them back, in order, and arms the retry. Never rejects. */
  function insertWaiting(): Promise<void> {
    const run = dbQueue.then(async () => {
      const batch = dbWaiting.splice(0);
      if (batch.length === 0) return;
      try {
        await parts.store.insertSnapshots(batch.map(toRow));
      } catch {
        dbWaiting.unshift(...batch);
        log('snapshot: the database could not be written, it will be tried again');
        armRetry();
      }
    });
    dbQueue = run;
    return run;
  }

  /** The database copy of one snapshot. A refusal is kept for the retry timer; it never rejects. */
  async function insertRow(snapshot: TrackSnapshot): Promise<void> {
    try {
      await parts.store.insertSnapshots([toRow(snapshot)]);
    } catch {
      dbWaiting.push(snapshot);
      log('snapshot: the database could not be written, the file copy is kept');
      armRetry();
    }
  }

  async function saveBoth(snapshot: TrackSnapshot): Promise<void> {
    // A snapshot that would not read back is never written: an unreadable row is skipped at every start and counted for good.
    if (!readsBack(snapshot)) {
      log('snapshot: a snapshot did not pass its own format check and was not saved');
      throw new Error('the snapshot is not in a readable form');
    }
    // The key counts as stored from here, before any await (see `savedKeys`).
    savedKeys.add(keyText(snapshotKey(snapshot)));
    // The file line is queued now, in the same turn the save starts, so a shutdown's `flushFile` (queued behind it) always covers it; the database insert
    // runs beside it, not before it. A slow database at the shutdown (which gives up after 4 s) must not cost both copies. If the
    // database fails, the file line still exists, and the row is tried again by the timer or by the next start's reconciliation.
    // Throwing would only repeat the read for the same result.
    await Promise.all([appendToFile(snapshot), insertRow(snapshot)]);
  }

  const listed = (e: EventWithMarkets): ListedEvent => ({
    eventTicker: e.event.eventTicker,
    seriesTicker: e.event.seriesTicker,
    markets: e.markets.map((m) => ({ openTs: m.openTs, closeTs: m.closeTs })),
  });

  return {
    nowMs,
    setTimer,
    clearTimer,
    followed: () => parts.followed.list(),
    onFollowedChange: (cb) => parts.followed.onChange(cb),
    openEvents: () => parts.eventLive.openEvents(),
    onOpenEventsChange: (cb) => parts.eventLive.onOpenEventsChange(cb),
    horizonsOverride: parts.horizonsOverride ?? null,
    log,

    async listSeriesEvents(seriesTicker, signal) {
      // The past results are read now, in the background, so they are ready when the first snapshot is taken: a read made inside the
      // snapshot's 10 seconds would eat the window. It never rejects, and a failed one is read again at the next listing.
      void parts.eventLive.pastResultsFor(seriesTicker).result;
      // The unopened events first, then the open ones: each is the documented filter. A read that fails fails the listing,
      // and the service keeps the last good one, so a half list never drops an event's timers.
      const events = new Map<string, ListedEvent>();
      let skipped = 0;
      for (const status of ['unopened', 'open'] as const) {
        const read = await parts.client.eventsWithMarkets({ seriesTicker, status, limit: LIST_LIMIT }, Priority.Background);
        if (signal.aborted) throw new Error('stopped');
        // A full page may have left events out, and an event whose timers are never planned has no snapshot at all.
        // A page can be full with some events skipped, so the skipped ones count too. The full page counts as one more skipped event,
        // so the service keeps this series' jobs (it keeps the jobs of any series a listing could not fully read).
        skipped += read.skipped;
        if (read.events.length + read.skipped >= LIST_LIMIT) {
          log('snapshot: a series lists more events than one read holds');
          skipped += 1;
        }
        for (const e of read.events) events.set(e.event.eventTicker, listed(e));
      }
      return { events: [...events.values()], skipped };
    },

    async eventInfo(eventTicker, signal) {
      const read = await readEvent(readDeps, eventTicker, Priority.Background);
      if (signal.aborted) throw new Error('stopped');
      if (read.kind === 'failed') {
        if (read.status === 404) return null; // Kalshi doesn't know the event: nothing to snapshot
        throw new Error('the event read failed');
      }
      // The series is known now, so its past results are read in the background: an event open in a view may belong to no followed
      // series, which no listing reads for, and the first snapshot must not make that read inside its 10 seconds.
      void parts.eventLive.pastResultsFor(read.value.event.seriesTicker).result;
      return { seriesTicker: read.value.event.seriesTicker, markets: read.value.markets.map((m) => ({ openTs: m.openTs, closeTs: m.closeTs })) };
    },

    async seriesFrequency(seriesTicker, signal) {
      const read = await readSeries(readDeps, seriesTicker, Priority.Background);
      if (signal.aborted) throw new Error('stopped');
      if (read.kind === 'failed') throw new Error('the series read failed');
      return read.value.frequency === '' ? null : read.value.frequency;
    },

    async takeSnapshot(eventTicker, seriesTicker, horizonSec, closeTs, signal): Promise<TrackSnapshot> {
      const reads = await readEventView(readDeps, eventTicker, Priority.Background, signal);
      if (signal.aborted) throw new Error('stopped');
      const event = reads.event;
      // A failed event read has nothing to snapshot: the service tries again, or records the gap as `read-failed`.
      if (event.kind !== 'read') throw new Error('the event read failed');
      // The window is checked on the read's own time, not the clock now: the read can have been held up by the queue or the network, and
      // a snapshot read after its window says nothing about the horizon. The retries are bounded by the same window.
      // The close is the earlier of the job's and the read's own: the job's comes from a listing up to 15 minutes old, and Kalshi can
      // move a market's close earlier when `can_close_early` is set. The 10 seconds stay measured from the planned
      // horizon, and the snapshot still records the job's `closeTs`, since that is its key.
      const readClose = eventClose(event.value.markets);
      const effectiveClose = readClose === null ? closeTs : Math.min(closeTs, readClose);
      if (event.readAt >= effectiveClose || event.readAt > closeTs - horizonSec + RETRY_WINDOW_MS / 1000) throw new SnapshotTooLate();
      const read: SuccessfulEventRead = { ...reads, event };
      // Not inside the try below: a failed past-results read is a failed attempt, not a pricing error.
      const pastResults = await goodPastResults(seriesTicker);
      if (signal.aborted) throw new Error('stopped');
      try {
        return buildSnapshot(
          read,
          // takenTs is the event read's time, not the time the other reads and the past results finished.
          { eventTicker, seriesTicker, horizonSec, closeTs, takenTs: event.readAt, requestedAtMs: event.requestedAtMs },
          { resolutions: parts.resolutions(), pastResults },
        );
      } catch {
        // A pricing error is a programming error. It is never recorded as a half-built snapshot, and it is told once per attempt.
        log('snapshot: the pricing failed');
        throw new Error('the snapshot could not be built');
      }
    },

    notObserved: (ctx) => notObservedSnapshot(ctx),

    async hasSnapshot(text) {
      const key = keyOfText(text);
      // A snapshot this run saved counts as stored, whether or not the table has it yet (see `savedKeys`).
      if (savedKeys.has(keyText(key))) return true;
      return (await parts.store.snapshotRows([key])).length > 0;
    },

    save: saveBoth,

    async flushFile() {
      // Waits for the file side only. Every save queued its line on the file queue before its first await, so this append lands behind
      // all of them, and takes whatever they put back. It must not wait for a database insert: one that hangs would hold this back
      // until the shutdown's limit kills the process, losing a line that neither copy holds.
      await appendToFile(null);
    },

    stopFileRetry() {
      retryStopped = true;
      if (retryTimer !== null) clearTimer(retryTimer);
      retryTimer = null;
    },
  };
}

/** Keeps a followed series list the service can read at once, from the store's own (asynchronous) reads and changes. */
export class FollowedList implements FollowedMirror {
  private series: FollowedSeries[] = [];
  private readonly listeners = new Set<() => void>();
  private off: (() => void) | undefined;

  constructor(private readonly store: Pick<FollowedSeriesStore, 'get' | 'onChange'>) {}

  /** Reads the saved list, then follows its changes. Rejects while the file can't be read: the caller asks again. */
  async load(): Promise<void> {
    this.series = (await this.store.get()).series;
    this.off ??= this.store.onChange((series) => {
      this.series = series;
      for (const cb of [...this.listeners]) {
        try {
          cb();
        } catch {
          // a listener's own failure is not the change's
        }
      }
    });
  }

  list(): FollowedSeries[] {
    return this.series.map((s) => ({ ...s }));
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  stop(): void {
    this.off?.();
    this.off = undefined;
    this.listeners.clear();
  }
}

export interface SnapshotTrackingOptions extends Omit<SnapshotWiringParts, 'followed' | 'file'> {
  followedStore: Pick<FollowedSeriesStore, 'get' | 'onChange'>;
  file: Pick<SnapshotFile, 'append' | 'reconcile'>;
  store: SnapshotStore;
  /** The pauses between tries while the followed file or the storage can't be read: 1 s, 2 s, 4 s ... up to 30 s. Injectable for tests. */
  retryDelayMs?: (failures: number) => number;
}

const retryDelay = (failures: number): number => Math.min(30_000, 1000 * 2 ** failures);

/**
 * What runs once the storage is ready: the followed series are read, the file and the table are
 * reconciled once, and then the snapshot service starts. Each step waits, with growing pauses, until it works.
 *
 * **Why the reconciliation comes before the service:** the service writes a "not observed" row for a horizon that passed while improvedbroccoli
 * was closed. If the file holds the real snapshot of that horizon and the table doesn't yet, the gap row would take the table's key
 * first, and the real snapshot could never be added to it.
 */
export function startSnapshotTracking(o: SnapshotTrackingOptions): { stop(): void; flush(): Promise<void> } {
  const log = (message: string): void => {
    try {
      o.log?.(message);
    } catch {
      // a failing logger must not stop the snapshots
    }
  };
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const delayOf = o.retryDelayMs ?? retryDelay;
  const followed = new FollowedList(o.followedStore);
  let stopped = false;
  let stopCalled = false;
  let timer: unknown = null;
  let wake: (() => void) | null = null;
  let service: SnapshotService | undefined;
  let keeper: SnapshotFileKeeper | undefined;

  /** Runs `step` until it works or the tracking is stopped; returns whether it worked. */
  async function untilWorks(step: () => Promise<void>, failedPhrase: string): Promise<boolean> {
    for (let failures = 0; !stopped; failures++) {
      try {
        await step();
        return true;
      } catch {
        log(failedPhrase);
      }
      if (stopped) break; // a stop that landed during the step must not arm a timer that nothing will clear
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimer(resolve, delayOf(failures));
      });
      wake = null;
      timer = null;
    }
    return false;
  }

  void (async () => {
    const loaded = await untilWorks(() => followed.load(), 'snapshots: the followed series could not be read, trying again');
    if (stopped) followed.stop(); // a load that finished after the stop must not leave its listener on the store
    if (!loaded) return;
    const reconciled = await untilWorks(async () => {
      const r = await o.file.reconcile(o.store);
      log(`snapshots: reconciled, ${r.addedToDb} added to the database, ${r.appendedToFile} added to the file, ${r.bad} unreadable`);
    }, 'snapshots: the file could not be reconciled, trying again');
    if (!reconciled || stopped) return;
    const deps = buildSnapshotDeps({ ...o, followed });
    keeper = deps;
    service = createSnapshotService(deps);
    await service.start();
  })().catch(() => log('snapshots: could not start'));

  /** Runs one step of the stop; a step that throws is told once, with a fixed phrase, and the steps after it still run. */
  function attempt(step: () => void): void {
    try {
      step();
    } catch {
      log('snapshots: a step of the stop failed, the others were still made');
    }
  }

  // Idempotent: `flush()` calls it again. Each step is made even if an earlier one threw: a retry timer left armed would keep the
  // process alive, and a listener left on the followed store would keep the tracking reachable.
  function stop(): void {
    if (stopCalled) return;
    stopCalled = true;
    stopped = true;
    attempt(() => {
      if (timer !== null) clearTimer(timer);
    });
    attempt(() => wake?.());
    attempt(() => service?.stop());
    attempt(() => keeper?.stopFileRetry());
    attempt(() => followed.stop());
  }

  return {
    stop,
    /**
     * For the shutdown (it stops the tracking itself first, if that hasn't been done): appends the lines the file refused, behind the
     * file lines of the saves in flight. It does not wait for the database. The caller then waits for the file's own queue (`append([])`).
     */
    flush() {
      // Stops first, in case an earlier shutdown step threw before `stop()` ran: a retry timer left armed would keep the process alive.
      stop();
      return keeper?.flushFile() ?? Promise.resolve();
    },
  };
}
