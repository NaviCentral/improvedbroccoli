/**
 * The core's catalog side: the catalog sync with its scheduler, the candle service and the status stream, built from the REST client and
 * the market-data store, and what the data channel and the live hub are given from them (docs/market-data.md; KaDesk's decisions 16 and 18).
 *
 * What it does, and the rules it keeps:
 * - Nothing is served until the storage can be read (`storageReady`, called when the writer is up): the reader starts after the writer, so
 *   `storageReady` asks the read path a cheap question (the environment record) every `READY_LOOK_MS` until it answers, and only then opens
 *   the gate. Before it, `services()` and `marketReads()` answer undefined, so the data channel answers "not ready" and the hub's reads say
 *   "cannot tell" (the hub asks again later). The sync's first reads (its kind, the catalog's size, the stale markets) and the candle
 *   service's go to the reader, so a run that started with only the writer up would fail and wait out the first retry. The scheduler is
 *   started at once and waits for the gate (`isReady`), looking again every second.
 * - The sync's kind is the sync's own rule (`CatalogSync.nextKind`): a full sync when none has completed in this environment's store, or the
 *   last full one is over 7 days old; an incremental one otherwise. The kind is passed to the run, so the status and the run agree. The sync
 *   reads at `Priority.Background`, behind the owner's reads.
 * - The hub's reads (`forming` and `scheduleOf`) also run at `Priority.Background`: they are automatic refreshes (every minute for a forming
 *   bar, and a lookup for each market watched, a watchlist's rows included), so a burst of them must not queue ahead of the owner's chart and
 *   table loads, which the data channel makes through the candle service at its own default, `Priority.Interactive`.
 * - The failure log names the phase the run was in and a kind from a short list (the HTTP status number for a Kalshi answer, a timeout, the
 *   storage being down, the error's class name), never the error's text, which can quote Kalshi.
 * - After a failed run the scheduler backs off: 30 s, doubling to 15 minutes; after a good one it waits 15 minutes. A stop aborts the run that
 *   is going and starts no other.
 * - The environment: the client must be for the run's environment (a client of the other one is refused at the start: nothing is served and
 *   nothing syncs), and the sync and the candle service each check the client against the store's own record before they write (a mismatch is
 *   refused; the log says so in a fixed phrase).
 * - The status stream shows the sync's state (waiting, syncing with its phase, idle, failed) and the catalog's size as last counted; a failed
 *   run keeps the size.
 * - The shutdown has two steps. `stopSync` is synchronous: it aborts the run, stops the scheduler and the status hub. `stop()` then waits for
 *   a run in flight to settle, at most `STOP_WAIT_MS`, so the storage is not closed under an upsert in flight; a run that ignores the abort is
 *   left behind (a late write to a closed storage fails and is dropped by the run's own handler). Neither throws, and both can be called twice.
 *
 * The data boundary (CLAUDE.md): a log line is a count, a phase name or a fixed phrase. None carries a ticker, a title, an address or the text
 * of an error or a warning (the sync's warnings name a ticker, so they are counted, never logged); a throwing `log` breaks nothing here.
 */
import type { Environment, RecordingStatus, SyncStatus } from '@improvedbroccoli/protocol';
import { CandleService, type CandleClient } from './candle-service';
import { CatalogStatus } from './catalog-status';
import { CatalogSync, META_FULL_SYNC_AT, type CatalogClient, type SyncResult } from './catalog-sync';
import { barOf, type DataChannelServices, type StatusService } from './data-channel';
import { KalshiHttpError, KalshiRedirectError } from './kalshi/client';
import { Priority as P } from './kalshi/rate-limiter';
import type { LiveHubOptions } from './live/hub';
import { scheduleFromLookup } from './schedule-lookup';
import { StatusHub } from './status-hub';
import type { StorageService } from './storage/service';
import { SyncScheduler } from './sync-scheduler';

/** The longest `stop()` waits for a sync in flight to settle (ms). */
export const STOP_WAIT_MS = 1000;
/** How often progress is logged at most (ms). The status stream sees every step. */
export const PROGRESS_LOG_MS = 20_000;
/** How often the scheduler looks again while the storage is not up (ms). */
export const READY_LOOK_MS = 1000;
/** The most markets that can be flagged to record: `RecordingPins`' own limit, which the status shows beside the markets being recorded. */
export const RECORDING_LIMIT = 25;

/** What the log says for a client that is for another environment than the run's: nothing is served and nothing syncs. */
export const CATALOG_WRONG_ENVIRONMENT = 'catalog: the Kalshi client is for another environment than the run, so nothing is synced or served';
/** What the log says for a sync that the environment check refused (the store holds the other environment's data). */
export const CATALOG_SYNC_REFUSED = 'catalog: the sync was refused, the store holds another environment';
/** The words both of the environment checks' errors carry (the sync's and the store's own), which the failure log answers with a fixed phrase. */
const ENVIRONMENT_WORDS = 'each environment keeps its own data';

/** What the log says for a sync that failed, up to the phase and the kind (`catalog: the sync failed in <phase> (<kind>); retrying in <n> s`). */
export const CATALOG_SYNC_FAILED = 'catalog: the sync failed';
/** What the log says for a `stop()` that gave up waiting for a sync. */
export const CATALOG_SYNC_NOT_STOPPED = 'catalog: the sync did not stop in time';

/**
 * What kind of failure a sync's error was, from a short list: never the error's text. The environment check's refusal is named
 * 'wrong environment', which the caller words separately.
 */
export function failureKind(err: unknown): string {
  if (err instanceof KalshiHttpError) {
    return Number.isInteger(err.status) && err.status >= 100 && err.status <= 599 ? `HTTP ${err.status}` : 'HTTP';
  }
  if (err instanceof KalshiRedirectError) return 'redirect';
  const message = err instanceof Error ? err.message.slice(0, 2000) : '';
  if (message.includes(ENVIRONMENT_WORDS)) return 'wrong environment';
  if (message === 'storage is unavailable') return 'storage unavailable';
  if (/timed out|timeout/i.test(message)) return 'timeout';
  const name = err instanceof Error ? err.name : '';
  return ['TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError'].includes(name) ? name : 'unspecified';
}

export interface CatalogWiring {
  /** The data channel's services: undefined until the storage can be read. */
  services(): DataChannelServices | undefined;
  /** The hub's market reads (`forming`, `scheduleOf`), for startLive's `marketReads`: undefined until the storage can be read. */
  marketReads(): { forming: LiveHubOptions['forming']; scheduleOf: NonNullable<LiveHubOptions['scheduleOf']> } | undefined;
  /** The data channel's `status` option (the status stream's service). */
  readonly status: StatusService;
  /** The storage writer is up: probes the read path and then lets the scheduler sync and the services answer (idempotent). */
  storageReady(): void;
  /** The shutdown's synchronous step: abort the sync, stop the scheduler and the status hub. Idempotent. */
  stopSync(): void;
  /** The shutdown's timed step, before the storage stops: wait for a sync in flight to settle, at most 1 s. Never rejects; idempotent. */
  stop(): Promise<void>;
}

export function startCatalog(o: {
  /** The REST client (`KalshiPublicClient`): the parts the sync and the candle service use. */
  client: CatalogClient & CandleClient;
  storeApi: StorageService['api'];
  environment: Environment;
  /** The markets being recorded now, for the status stream (the live module supplies it later); absent means none. */
  recording?: () => string[];
  log: (line: string) => void;
  /** Milliseconds, like `Date.now`. */
  now?: () => number;
}): CatalogWiring {
  const say = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // A logger that throws breaks nothing here.
    }
  };
  const nowMs = o.now ?? Date.now;
  const nowSec = (): number => Math.floor(nowMs() / 1000);

  /** The read path has answered: the gate is open. */
  let ready = false;
  /** `storageReady` has been called and its probe is going. */
  let probing = false;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The phase the run is in (for the failure log). */
  let phase: string = 'kind';
  let stopped = false;
  let stopping: Promise<void> | undefined;
  /** The run in flight, as a promise that never rejects; undefined between runs. */
  let inFlight: Promise<void> | undefined;
  let warnings = 0;
  let lastProgressAt = Number.NEGATIVE_INFINITY;

  const status = new CatalogStatus(nowSec);
  const statusHub = new StatusHub({
    read: (): { sync: SyncStatus; recording: RecordingStatus } => ({
      sync: status.current,
      recording: { recording: o.recording?.() ?? [], flagged: [], limit: RECORDING_LIMIT },
    }),
  });

  // A client of the other environment is refused here; the sync and the candle service check the store's record themselves.
  const refused = o.client.environment !== o.environment;
  if (refused) {
    say(CATALOG_WRONG_ENVIRONMENT);
    status.failed();
  }

  const sync = new CatalogSync({
    client: o.client,
    store: o.storeApi,
    now: nowSec,
    // Counted, never logged: a warning names the market, event or series it is about.
    onWarning: () => {
      warnings += 1;
    },
    onProgress: (p) => {
      // A change of phase is always logged at once, so a long phase never hides behind the throttle (docs/desktop.md, the catalog bullet);
      // progress inside one phase is logged at most every PROGRESS_LOG_MS. A run starts with `phase` at 'kind', so its first report is a change.
      const changed = p.phase !== phase;
      phase = p.phase;
      status.progress(p.kind, p.phase); // the status bar sees every phase
      const at = nowMs();
      if (!changed && at - lastProgressAt < PROGRESS_LOG_MS) return;
      lastProgressAt = at;
      // The filling phase adds its count of single reads: the series and event counts don't move while Kalshi says "not found".
      const reads = p.phase === 'filling' ? `; ${p.reads} single reads started` : '';
      say(`catalog: ${p.kind} sync, ${p.phase}: ${p.series} series, ${p.events} events, ${p.markets} markets so far${reads}`);
    },
  });
  const candles = new CandleService({ client: o.client, store: o.storeApi, now: nowSec });

  const finished = (r: SyncResult): void => {
    if (stopped) return; // the storage may be closing
    const note = (warnings > 0 ? `, ${warnings} warnings` : '') + (r.guarded ? ', no market flagged stale (far fewer seen than last time)' : '');
    void o.storeApi.catalogStats().then(
      (c) => {
        status.finished(c.markets);
        say(`catalog: ${r.kind} sync done in ${r.seconds}s: ${r.markets} markets written, ${r.resolved} stale resolved${note}; the catalog holds ${c.markets} markets, ${c.events} events, ${c.series} series, ${c.stale} stale`);
      },
      () => {
        status.finished(status.current.markets);
        say(`catalog: ${r.kind} sync done in ${r.seconds}s: ${r.markets} markets written, ${r.resolved} stale resolved${note}`);
      },
    );
  };

  const scheduler = new SyncScheduler({
    isReady: () => ready && !stopped,
    waitMs: READY_LOOK_MS,
    run: (signal) => {
      const run = (async (): Promise<SyncResult> => {
        warnings = 0;
        phase = 'kind';
        const kind = await sync.nextKind();
        signal.throwIfAborted(); // a stop during the question: no run, and no write to a storage that is closing
        status.started(kind);
        say(`catalog: ${kind} sync starting`);
        return sync.run({ kind, signal });
      })();
      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      inFlight = settled;
      void settled.then(() => {
        if (inFlight === settled) inFlight = undefined;
      });
      return run;
    },
    onResult: finished,
    onFailure: (err, retryInMs) => {
      status.failed();
      // The error's text is not logged (it can quote Kalshi): the phase and a kind from a short list say what happened.
      const kind = failureKind(err);
      const cause = kind === 'wrong environment' ? CATALOG_SYNC_REFUSED : `${CATALOG_SYNC_FAILED} in ${phase} (${kind})`;
      say(`${cause}; retrying in ${Math.round(retryInMs / 1000)} s`);
    },
  });
  if (!refused) scheduler.start(); // waits until the storage is up

  const forming: LiveHubOptions['forming'] = async (ticker, periodMinutes, atSec) => {
    const candle = await candles.forming(ticker, periodMinutes, P.Background, atSec);
    return candle ? barOf(candle) : null;
  };
  const scheduleOf: NonNullable<LiveHubOptions['scheduleOf']> = (ticker, opts) =>
    scheduleFromLookup((t, lookup) => candles.market(t, { ...lookup, priority: P.Background }), ticker, opts);
  const reads = { forming, scheduleOf };
  /**
   * Whether the catalog is still filling: a full sync is running, or none has finished in this environment's store (the sync's own record of
   * it, `META_FULL_SYNC_AT`, which `CatalogSync.nextKind` reads too). A record that is there but old means a refresh is due, not an empty catalog.
   */
  const catalogFilling = async (): Promise<boolean> => {
    const now = status.current;
    if (now.state === 'syncing' && now.kind === 'full') return true;
    const text = await o.storeApi.getMeta(META_FULL_SYNC_AT);
    return !Number.isInteger(text === null ? NaN : Number(text));
  };
  const services: DataChannelServices = { store: o.storeApi, candles, catalogFilling };

  const stopSync = (): void => {
    stopped = true;
    clearTimeout(probeTimer);
    try {
      scheduler.stop(); // aborts the run in flight
    } catch {
      say('catalog: the scheduler could not be stopped');
    }
    try {
      statusHub.stop();
    } catch {
      say('catalog: the status stream could not be stopped');
    }
  };

  return {
    services: () => (ready && !refused && !stopped ? services : undefined),
    marketReads: () => (ready && !refused && !stopped ? reads : undefined),
    status: statusHub,
    storageReady: () => {
      if (probing || stopped || refused) return;
      probing = true;
      // The reader starts after the writer: ask it something cheap until it answers, then open the gate.
      const probe = (): void => {
        if (stopped) return;
        void (async () => o.storeApi.getMeta('environment'))().then(
          () => {
            if (stopped) return;
            ready = true;
            // The catalog's size from an earlier run, so the status bar has a number before the first sync ends.
            void o.storeApi.catalogStats().then(
              (c) => {
                if (!stopped) status.setMarkets(c.markets);
              },
              () => undefined,
            );
          },
          () => {
            if (stopped) return;
            probeTimer = setTimeout(probe, READY_LOOK_MS);
            probeTimer.unref?.();
          },
        );
      };
      probe();
    },
    stopSync,
    stop: () =>
      (stopping ??= (async () => {
        stopSync();
        const run = inFlight;
        if (run === undefined) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const bound = new Promise<'late'>((resolve) => {
          timer = setTimeout(() => resolve('late'), STOP_WAIT_MS);
        });
        try {
          if ((await Promise.race([run.then(() => 'settled' as const), bound])) === 'late') say(CATALOG_SYNC_NOT_STOPPED);
        } finally {
          clearTimeout(timer);
        }
      })().catch(() => undefined)),
  };
}
