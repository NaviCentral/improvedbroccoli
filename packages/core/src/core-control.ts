/**
 * The core's control channel (docs/desktop.md, "Core supervision" and "Shutting down"): what the core does with the messages main sends it, and how it
 * ends. The outside world (the control port, the parent's pid, `exit`, the timers) comes in as arguments, so this is tested without Electron;
 * `core-main.ts` is the thin entry that hands it the real ones.
 *
 * The app places no orders (decision 53): nothing here sends, amends, cancels or groups an order, or moves cash, and the only key the core holds is
 * the read key. Kalshi is read, never written.
 *
 * Wired: `init` (the owner's files, the market-data storage when a worker path is given, the ledger and the live module), `ping`, `keys` and `resume`
 * (both after a good `init`), the data channels (one per window: the main window's page and the side panel's pop-out, decision 54), the shutdown,
 * the parent watch and the opt-in heartbeat. A message of any other type is ignored.
 * The derived recorder (docs/raw-feed.md) is wired from here: the live module is given the storage's api and is told when the storage's writer is
 * up; it is given the settings and the markets flagged Record, once at start (each read is retried with a growing pause until it works, or until a
 * quit begins) and again whenever the page changes them; and its stop runs ahead of the storage's.
 * The catalog side (docs/market-data.md; KaDesk's decisions 16 and 18): the REST client (`rest-wiring.ts`) is built right after the live module
 * starts, and the catalog sync with the candle service (`catalog-wiring.ts`) starts once the storage was started. They give the data channel its
 * services and its status stream and the live hub its market reads, are told when the storage's writer is up, and stop in the shutdown between the
 * recorder and the storage. A real run's REST client measures the core's offset from Kalshi's clock (`kalshi/clock-offset.ts`) from its answers'
 * `Date` headers; both feeds and the perps client sign their requests with it.
 * The status stream's list of recorded markets stays empty until the live module supplies one (a known gap: the module has no accessor for it yet).
 * The pause marker (`pause-watch.ts`): Kalshi's exchange status is read every 60 s at the background priority, and main is told the pause it means
 * when it changes (`pause-status`). Display only.
 * The account keys (`account-keys.ts`) hold the read key in memory only; the `keys` message gives it to them, to the live feed and to the margin feed.
 * The fills shown on a chart, the event views' positions and the account view read the primary account (`PRIMARY_ACCOUNT`).
 * The order reads (`kalshi/orders.ts`: Kalshi's orders and fills, read only) are built once, after a good `init`, apart from the catalog and the
 * storage, with a read limiter of their own: the fill catch-up, the records backfill and the account view read through them.
 * The trade ledger (docs/ledger.md) is built by a good `init` before the live module starts, so it hears the private feed's fills from the first
 * one; it stops in the shutdown's timed step, after the live module's synchronous stop. With it: the hourly account-records reader (settlements,
 * deposits, withdrawals and credits; step 6b) and the year-end recorder, built once the REST client exists too, signing with the read key; the daily
 * backup schedule (step 6c), built with the ledger; the fill catch-up (`ledger/fill-catchup.ts`; KaDesk's decision 48), built in a real run once the
 * ledger and the order reads exist, which reads Kalshi's fills over REST into the ledger (the first round 30 s after the start, then hourly) and is
 * asked to check again at each start of the fill channel's stream and each missed message on it or on no channel; and the records backfill, built
 * beside it, which reads only when the owner starts it. The Records section's requests are answered from the ledger and the backfill
 * (`ledger/records-requests.ts`); the page's fills in a market from the ledger's market read of the primary account. All of them stop in the
 * shutdown's synchronous step, ahead of the ledger's stop.
 * The account view (`account/account-view.ts`; step 14) is built once in a real run, when the order reads and the REST client exist: it reads
 * the primary account's positions and Kalshi's resting orders with the read key, and the perps account's positions, resting orders and balance once the
 * perp reads are built, hears both private feeds' fills and order updates, and is told when the keys change. It is handed to the data channel and stops in the
 * shutdown's synchronous step.
 * The window's subscription messages (KaDesk's decision 66) are told to `live.recordPage` by every data channel's `onPageSubscription`, as the JSON text
 * of the message the channel took in; the private recorder writes it as a `page` line (nothing in a simulated run).
 * The event service (the grid's live events, `events/event-live.ts`) is built right after the live module, from its hub, the owner's probabilities, the
 * account's reads (`value/account-reads.ts`: the portfolio value and an open event's positions, read with the read key at the background priority),
 * the value settings (`ValueSettingsHolder`, given every settings set `init`'s read and the data channel's loads and saves bring) and the pricing's reads
 * through the REST client (looked up at each call). The data channel reads it, and the account reads for a `value-refresh`, at each request. The `keys`
 * message tells the account reads the key changed, and a fill the private feed delivers tells them to read again. A failure to build it is one fixed
 * line and the channel then answers "live data is not available". It stops in the shutdown's synchronous step ahead of the hub, with the account reads' timers.
 * The event ladder's reads (`events/ladder-reads.ts`) are built once, with the core (they hold no timers), and given to the data channel: each goes to
 * Kalshi through the REST client, looked up at each call, at the interactive priority. Before the client exists a read rejects with a fixed line and the
 * channel answers its own words. A cancel or the channel's close stops a read.
 * The perp reads (`perp-service.ts`; read only) have a REST client and a bucket of their own, built once after a good `init`; the perps account's
 * reads (`kalshi/margin-account.ts`, for the account view) and the margin private feed (`live/private-margin-feed.ts`) are built beside them in a real
 * run, the feed given the read key held; it logs fixed phrases only.
 * The track record (docs/track-record.md, "Wiring it into the core"): the snapshot tracking (`track/snapshot-wiring.ts`) is started once a run, after
 * a good `init` and before a shutdown, when the storage's writer has first reported ready and the event service exists (whichever comes last). It is
 * given the pricing's reads and the series listing through the REST client (looked up at each call, always at the background priority), the event
 * service's resolutions and its open events, the store's snapshot methods through the storage's api, a `SnapshotFile` in the environment's market-data
 * folder, the followed series store and the core's log. A build that throws is one fixed line and is not tried again. It stops in the shutdown's
 * synchronous step, ahead of the event service it listens to; the storage's chain then flushes it and waits for its file's queue before the storage
 * stops. The data channel's `track-record` is answered by the reader (`track/track-record-reader.ts`), given to every channel while the storage exists.
 * The test seams are `CoreDeps`' optional builders and starters, each marked "Tests give" there.
 */
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import type { AppSettings, CoreToMain, CoreToUi, DataPage, Environment, MainToCore } from '@improvedbroccoli/protocol';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createAccountKeys, type AccountKeys } from './account-keys';
import { createAccountView, type AccountViewService } from './account/account-view';
import { startCatalog, type CatalogWiring } from './catalog-wiring';
import { DataChannel } from './data-channel';
import { EventLive } from './events/event-live';
import { createLadderReads } from './events/ladder-reads';
import { startHeartbeat } from './heartbeat';
import { ClockOffset, measuring } from './kalshi/clock-offset';
import type { KalshiPublicClient, ReadAuth } from './kalshi/client';
import { createMarginAccount, type MarginAccount } from './kalshi/margin-account';
import { createMarginClient } from './kalshi/margin-client';
import { createOrderClient, type KalshiOrder, type OrderClient, type OrderFetch } from './kalshi/orders';
import { Priority, TokenBucket } from './kalshi/rate-limiter';
import { recordingFetch, type RestLine } from './kalshi/rest-recorder';
import { safeText } from './kalshi/sanitize';
import { SYNTHETIC_BASE_URL, type SyntheticKalshi } from './kalshi/synthetic';
import { AccountRecords } from './ledger/account-records';
import { createRecordsBackfill, type RecordsBackfill } from './ledger/backfill';
import { createBackfillDeps } from './ledger/backfill-deps';
import { FillCatchUp, type FillCatchUpOptions, type FillCatchUpStats } from './ledger/fill-catchup';
import { LedgerBackups } from './ledger/ledger-backup';
import { LedgerService } from './ledger/ledger-service';
import { readOwnerFills } from './ledger/owner-fills';
import { createRecordsReads } from './ledger/records-requests';
import { ledgerFile, type LedgerWorkerLike } from './ledger/types';
import { YearEnd } from './ledger/year-end';
import { createMarginPrivateFeed, type MarginPrivateFeed } from './live/private-margin-feed';
import { startLive, type LiveWiring, type PrivateEvent } from './live-wiring';
import { watchParent } from './parent-watch';
import { createPauseWatch, type PauseWatch } from './pause-watch';
import { createPerpService, type PerpService } from './perp-service';
import { bundledResolutions, type Resolutions } from './pricing/resolutions';
import { createKalshiRest, createPerpsRest, ORDER_READ_TOKENS_PER_SECOND } from './rest-wiring';
import { retryDelayMs, ValueSettingsHolder } from './settings-apply';
import { SettingsStore } from './settings-store';
import { createShutdown } from './shutdown';
import { startStorage, type StorageHandle } from './storage-wiring';
import { marketDataDir } from './storage/store';
import { FollowedSeriesStore } from './track/followed-series-store';
import { SnapshotFile } from './track/snapshot-file';
import { startSnapshotTracking, type SnapshotClient } from './track/snapshot-wiring';
import { createTrackRecordReader } from './track/track-record-reader';
import { balanceFigures, createAccountReads, type AccountReads } from './value/account-reads';
import { createOwnerProbabilities, type OwnerProbabilities } from './value/owner-probabilities';
import { WatchlistStore } from './watchlist-store';
import { WorkspaceStore } from './workspace-store';
import { DrawingsStore } from './drawings-store';

/** Kalshi's largest page of orders. */
const ORDER_PAGE_LIMIT = 1000;
/** The account view reads the primary account's resting orders over at most this many pages (step 14). More pages than that: not whole. */
const ACCOUNT_RESTING_PAGES = 10;
/** The account the core reads (decision 53): the primary. The page's fills, the event views' positions and the account view all name it. */
const PRIMARY_ACCOUNT = 0;

/**
 * Every order resting on Kalshi in one account (`subaccount`, any market), page by page, for the account view (step 14): an order a page repeats counts once.
 * Rejects when the list can't be read whole: a read that failed or threw, an order that didn't parse, a cursor that repeats, more than `maxPages` pages.
 */
export async function readAccountResting(client: Pick<OrderClient, 'getOrders'>, subaccount: number, maxPages: number = ACCOUNT_RESTING_PAGES): Promise<KalshiOrder[]> {
  const out: KalshiOrder[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor = '';
  for (let page = 0; page < maxPages; page++) {
    const read = await client.getOrders({
      status: 'resting',
      subaccount,
      limit: ORDER_PAGE_LIMIT,
      ...(cursor === '' ? {} : { cursor }),
    });
    if (typeof read !== 'object' || read === null || read.kind !== 'ok' || !Array.isArray(read.orders)) throw new Error('the resting orders could not be read');
    if (read.skipped > 0) throw new Error('a resting order did not parse');
    for (const order of read.orders) {
      if (typeof order !== 'object' || order === null) throw new Error('a resting order did not parse');
      if (typeof order.orderId === 'string') {
        if (ids.has(order.orderId)) continue;
        ids.add(order.orderId);
      }
      out.push(order);
    }
    if (typeof read.cursor !== 'string') throw new Error('the resting orders could not be read');
    if (read.cursor === '') return out;
    if (cursors.has(read.cursor)) throw new Error('a resting-orders cursor repeated');
    cursors.add(read.cursor);
    cursor = read.cursor;
  }
  throw new Error('more resting-order pages than allowed');
}

/** The part of the trade ledger's service the core uses (a test gives a stand-in through `startLedger`). */
export type LedgerServiceLike = Pick<
  LedgerService,
  | 'begin'
  | 'record'
  | 'isReady'
  | 'pending'
  | 'stop'
  | 'addRecord'
  | 'latestRecordTimeMs'
  | 'fillSubaccounts'
  | 'getRecordVersions'
  | 'fillsSince'
  | 'marketFills'
  | 'earliestHeldMs'
  | 'fillMarkMs'
  | 'setFillMarkMs'
  | 'backUpDaily'
  | 'getFill'
  | 'stats'
> &
  // Optional so a test's stand-in need not have them (the ledger export's read, Kenning's decision 66; the records backfill's ticker read).
  Partial<Pick<LedgerService, 'exportSource' | 'backfillTickers'>>;

/** What the hourly account-records reader is given (docs/ledger.md; step 6b), and the part of it the core uses (a test gives a stand-in through `startAccountRecords`). */
export interface AccountRecordsOptions {
  client: KalshiPublicClient;
  ledger: LedgerServiceLike;
  /** The current read key's auth at each call, or undefined when there is none. Held by the account keys, in memory only. */
  auth: () => ReadAuth | undefined;
  log: (line: string) => void;
}
export interface AccountRecordsLike {
  start(): void;
  stop(): void;
}

/** What the year-end recorder is given (KaDesk's decisions 22 point 7 and 23 point 2; step 6b): the same four things as the account-records reader, and the part of it the core uses. */
export interface YearEndOptions {
  client: KalshiPublicClient;
  ledger: LedgerServiceLike;
  /** The current read key's auth at each call, or undefined when there is none. Held by the account keys, in memory only. */
  auth: () => ReadAuth | undefined;
  log: (line: string) => void;
}
export interface YearEndLike {
  start(): void;
  stop(): void;
}

/** What the ledger's daily backup schedule is given (docs/ledger.md; step 6c), and the part of it the core uses (a test gives a stand-in through `startLedgerBackups`). */
export interface LedgerBackupsOptions {
  ledger: LedgerServiceLike;
  log: (line: string) => void;
}
export interface LedgerBackupsLike {
  start(): void;
  stop(): void;
}

/** Main's end of the control channel, as the core sees it (Electron's `process.parentPort` has this shape). */
export interface ControlPort {
  postMessage(message: CoreToMain): void;
  on(event: 'message', listener: (e: { data: unknown; ports: DataPort[] }) => void): void;
}

/** The core's end of the data channel (an Electron `MessagePortMain` has this shape). */
export interface DataPort {
  postMessage(message: CoreToUi): void;
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  start(): void;
  /** Ends this end of the port; the page's end sees it close. */
  close(): void;
}

export interface CoreDeps {
  control: ControlPort;
  /** The process that started the core (main); the core ends when it is gone. */
  parentPid: number;
  /** Ends the process. */
  exit: (code: number) => void;
  /** Whether the opt-in heartbeat runs. */
  heartbeat: boolean;
  /** Events and errors only, never data contents. */
  log: (line: string) => void;
  /**
   * Prints a line on the core's own console only, never to main. Used for the lines sent right before the core ends (a refused or failed `init`, a vanished
   * parent), which already go to main as a diagnostic or can't reach it. Default `log`.
   */
  logLocal?: (line: string) => void;
  /** The core's own pid, for `ready`. Default `process.pid`. */
  pid?: number;
  /** Unix seconds; the owner's probabilities history stamps its lines with it. Default the clock. */
  nowSec?: () => number;
  /** How long a shutdown caused by a vanished parent may take before the core ends anyway. Default 2000 ms. */
  parentGraceMs?: number;
  /** The timer for that wait. Default `setTimeout`. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** The parent watch's check and period (tests inject them). */
  parentProbe?: (pid: number) => void;
  parentWatchMs?: number;
  /** The built storage worker (`storage-worker.cjs`). Without it no storage is started (tests that don't need it leave it out). */
  storageWorkerPath?: string;
  /** Tests give a stand-in for `startStorage`. */
  startStorage?: typeof startStorage;
  /** The built ledger worker (`ledger-worker.cjs`). Without it, and without `startLedger`, no ledger is started (tests that don't need it leave it out). */
  ledgerWorkerPath?: string;
  /** Tests give a stand-in for the trade ledger's service (default: the real one on `ledgerWorkerPath`, `ledger/ledger-service.ts`). */
  startLedger?: (o: { environment: Environment; file: string; log: (line: string) => void }) => LedgerServiceLike;
  /**
   * Tests give a stand-in for the hourly account-records reader (default: the real one, `ledger/account-records.ts`). Built once, with the REST client and
   * the ledger, when both exist; its auth is the read key the core holds.
   */
  startAccountRecords?: (o: AccountRecordsOptions) => AccountRecordsLike;
  /**
   * Tests give a stand-in for the year-end recorder (default: the real one, `ledger/year-end.ts`). Built and started beside the account-records reader,
   * under the same conditions, with the same read key.
   */
  startYearEnd?: (o: YearEndOptions) => YearEndLike;
  /**
   * Tests give a stand-in for the ledger's daily backup schedule (default: the real one, `ledger/ledger-backup.ts`). Built and started once, right after the
   * ledger is, whenever the ledger exists.
   */
  startLedgerBackups?: (o: LedgerBackupsOptions) => LedgerBackupsLike;
  /**
   * Tests give a stand-in for the fill catch-up (default: the real one, `ledger/fill-catchup.ts`; KaDesk's decision 48). Built once, in a real run only, once the
   * ledger and the order reads exist, and started.
   */
  startFillCatchUp?: (o: FillCatchUpOptions) => { start(): void; recheck(): void; stop(): void; stats(): FillCatchUpStats };
  /**
   * What stops the derived recorder. Without it the shutdown asks the live module (`live.stopRecorder()`); tests give a stand-in to check the
   * order at shutdown. The recorder writes through the storage, so the shutdown runs this to its end before it stops the storage.
   */
  stopRecorder?: () => Promise<void>;
  /** Tests give a stand-in for the live module's `startLive` (default: the real one, `live-wiring.ts`). */
  startLive?: typeof startLive;
  /** Tests give a stand-in for the REST client's builder (default: the real one, `rest-wiring.ts`). */
  createKalshiRest?: typeof createKalshiRest;
  /** Tests give a stand-in for the perps REST client's builder (default: the real one, `rest-wiring.ts`), so no test reads Kalshi's perps. */
  createPerpsRest?: typeof createPerpsRest;
  /** Builds the margin private feed (default: `createMarginPrivateFeed`); a test seam, as the perps REST client's builder is. */
  createMarginFeed?: typeof createMarginPrivateFeed;
  /** Tests give a stand-in for the catalog's start (default: the real one, `catalog-wiring.ts`). */
  startCatalog?: typeof startCatalog;
  /** Tests give a stand-in for the order reads' builder (default: the real one, `kalshi/orders.ts`). */
  createOrderClient?: typeof createOrderClient;
  /** Tests give a stand-in for the account view (default: the real one, `account/account-view.ts`; step 14). Built once, in a real run, when the ledger, the order reads and the REST client exist. */
  createAccountView?: typeof createAccountView;
  /** The pause before the next try of the start-up reads that failed, given the number of failed tries so far (tests shorten it). Default 1 s, 2 s, 4 s ... up to 30 s. */
  startupRetryDelayMs?: (failures: number) => number;
  /**
   * Tests give a stand-in for the track record's snapshot tracking (default: the real one, `track/snapshot-wiring.ts`). Started once a run, when the storage's writer has
   * first reported ready and the event service exists.
   */
  startSnapshotTracking?: typeof startSnapshotTracking;
}

/** What `init` sets up: the folders are those of docs/stopping.md. */
interface OwnerFiles {
  settings: SettingsStore;
  workspace: WorkspaceStore;
  drawings: DrawingsStore;
  watchlists: WatchlistStore;
  followed: FollowedSeriesStore;
  probabilities: OwnerProbabilities;
}

/** How many dropped messages, and how many failed requests, are logged one by one; the dropped ones are counted at shutdown. */
const DROP_LOG_LIMIT = 10;

/** How long the shutdown waits for the snapshots' flush, from its start, before the storage stops without it (inside the shutdown's own 4 s bound). */
const SNAPSHOT_FLUSH_WAIT_MS = 2000;

function isEnvironment(v: unknown): v is Environment {
  return v === 'production';
}

export function startCore(deps: CoreDeps): void {
  const { control } = deps;
  const log = (line: string): void => {
    try {
      deps.log(line);
    } catch {
      // a failing logger must not stop the core
    }
  };
  const logLocal = (line: string): void => {
    try {
      (deps.logLocal ?? deps.log)(line);
    } catch {
      // a failing logger must not stop the core
    }
  };
  const toMain = (message: CoreToMain): void => control.postMessage(message);

  // `init` is decided once, good or bad. `files` is set only by a good one, and it is the init result every later handler checks:
  // `ready` goes out at start, before any message is handled, so it says nothing about `init`, and main hands the keys and the
  // feed's messages after `ready` even when `init` was refused. Each handler that needs the owner's files or the environment
  // (the data channel's stores now, the keys and the feed later) must check `files` itself.
  let initDecided = false;
  let shuttingDown = false;
  let files: OwnerFiles | undefined;
  // The market-data storage for the run's environment: started by a good `init` only, stopped by the shutdown.
  let storage: StorageHandle | undefined;
  // What stops the derived recorder: the test seam if one is given, else the live module's own stop. It runs before the storage's stop, in
  // `stopStorage` below, and is looked up then, when the module exists.
  const stopRecorder = (): Promise<void> | undefined => (deps.stopRecorder ? deps.stopRecorder() : live?.stopRecorder());
  // Whether the storage's writer has reported ready: the writer may be up before the live module exists (the storage starts first), and
  // the module is told right after it is built.
  let writerUp = false;
  // Whether the storage has been all up, its writer and its reader, at least once: the reader serves the snapshots' reads and starts after the writer. Never cleared
  // (the storage wiring does not tell a death; the tracking's own `trackingBuilt` guard keeps it to one build, and its reads retry while a worker is down).
  let storageAllUp = false;
  // The live module (the hub, the feed, the raw recorder and the simulated Kalshi): started by a good `init` only, stopped by the shutdown
  // or by an `init` that fails after it started. `liveStopSync` and `liveStop` each run their work once, however often they are asked.
  let live: LiveWiring | undefined;
  /** The live module while it may be told things: after a good `init` and until a shutdown begins. */
  const liveOpen = (): LiveWiring | undefined => (files !== undefined && !shuttingDown ? live : undefined);
  // The event service (the grid's live events) and the account reads it and the data channel's `value-refresh` use: built by a good `init` right after the live module
  // (it needs its hub), stopped by the shutdown's synchronous step ahead of the hub. The value settings are kept here from the core's start: until a settings set has come
  // (`init`'s read, or the data channel's load or save) they are the defaults and `isRead()` is false, so the views withhold what the settings size.
  let eventLive: EventLive | undefined;
  let eventAccount: AccountReads | undefined;
  let eventsStopped = false;
  const valueSettingsHolder = new ValueSettingsHolder();
  // The catalog side (the sync, the candle service and the status stream): started by a good `init` only, once the storage started and the REST
  // client exists (at once in a real run; in a simulated run when the live module's fake arrives), stopped by the shutdown or by a failed `init`.
  // The data channel and the hub read it at each call, so it can arrive late. `catalogStopSync` and `catalogStop` each run their work once.
  let catalog: CatalogWiring | undefined;
  /** The catalog while it may be told things: after a good `init` and until a shutdown begins. */
  const catalogOpen = (): CatalogWiring | undefined => (files !== undefined && !shuttingDown ? catalog : undefined);
  let catalogStopSyncDone = false;
  let catalogStopPromise: Promise<void> | undefined;
  // How many records the REST client skipped or cut a field from. A warning's text names a market, an event or a series, so it is counted here and
  // never logged; the count is logged once, in a fixed phrase, when the catalog stops.
  let restWarnings = 0;
  const countRestWarning = (): void => {
    restWarnings += 1;
  };
  /**
   * A line for main's terminal, sent as a `diagnostic`. It goes to main only: in a plain development start the core's own console shows in the
   * same terminal, where a second copy would print every line twice. If main can't be told, the line goes to the core's own log instead, and a
   * failing channel never breaks the caller. Fixed phrases only.
   */
  const tellMain = (line: string): void => {
    try {
      toMain({ type: 'diagnostic', detail: line });
    } catch {
      log(line);
    }
  };
  // The catalog's own log lines (fixed phrases with counts and phases: never a ticker or the text of an error) go to main, so a development run
  // shows the catalog's progress where main's log is.
  const catalogLog = (line: string): void => {
    tellMain(line.startsWith('catalog: ') ? line : `catalog: ${line}`);
  };
  let liveStopSyncDone = false;
  let liveStopPromise: Promise<void> | undefined;
  // The trade ledger (docs/ledger.md): built by a good `init` before the live module starts, so it hears the private feed's fills from the first one,
  // and stopped by the shutdown after the live module's synchronous stop (no fill arrives after it), inside the timed step. `ledgerStop` runs its work once.
  // The ledger's lines (fixed phrases starting `ledger: `) go to main. A ledger that could not be built leaves `ledger` undefined and the core goes on.
  let ledger: LedgerServiceLike | undefined;
  let ledgerStopPromise: Promise<void> | undefined;
  // The hourly account-records reader (settlements, deposits, withdrawals, credits into the ledger; step 6b): built once, when the ledger and the REST
  // client both exist, signing with the read key the account keys hold (memory only). It stops synchronously ahead of the ledger's stop.
  let accountRecords: AccountRecordsLike | undefined;
  let accountRecordsStopped = false;
  // The year-end recorder (the year-end values into the ledger; step 6b): built and stopped exactly as the reader is, and ahead of the ledger's stop.
  let yearEnd: YearEndLike | undefined;
  let yearEndStopped = false;
  // The ledger's daily backup schedule (step 6c): built right after the ledger, and stopped with the reader, ahead of the ledger's stop.
  let ledgerBackups: LedgerBackupsLike | undefined;
  let ledgerBackupsStopped = false;
  // The fill catch-up (KaDesk's decision 48): built once (`fillCatchUpBuilt` is set before the build, so a build that throws is not tried again), stopped ahead of the ledger.
  let fillCatchUp: { start(): void; recheck(): void; stop(): void; stats(): FillCatchUpStats } | undefined;
  let fillCatchUpBuilt = false;
  let fillCatchUpStopped = false;
  // The records backfill (the records phase's step 2): built once beside the fill catch-up, in a real run only; it reads only when the owner starts it, and stops with the catch-up.
  let recordsBackfill: RecordsBackfill | undefined;
  let recordsBackfillBuilt = false;
  // The Records section's requests' reads (Kenning's decisions 65 to 67): the ledger and the backfill are looked up at each ask.
  const recordsReads = createRecordsReads({ ledger: () => ledger, backfill: () => recordsBackfill });
  // The REST client (the catalog's), which the ledger's readers, the event service, the ladder, the track record and the account view read through, each looking it up at the call.
  let restClient: KalshiPublicClient | undefined;
  // The perp reads (the chart phase; read-only): their own REST client and bucket, built once after a good `init`, gone from the shutdown on.
  let perpService: PerpService | undefined;
  const perpsOpen = (): PerpService | undefined => (shuttingDown ? undefined : perpService);
  // Settled once the perp reads are built, or the shutdown begins: a `perp-list` (the fresh start's) that came before them waits for it.
  let settlePerps!: () => void;
  const perpsSettled = new Promise<void>((resolve) => (settlePerps = resolve));
  // The perps account's signed reads on the perps client (the account view's perps positions and balance; the chart-first window's step 3b). Real runs only, as
  // the account view: built with the perp reads.
  let marginAccount: MarginAccount | undefined;
  // The margin private feed: the account's perps fills, orders and order groups. Real runs only (the simulated Kalshi has no margin feed). It logs
  // fixed phrases only: its state, and that a fill, an order update or an order group update came; a fill or an order update reads the account view again.
  let marginFeed: MarginPrivateFeed | undefined;
  /** Gives the margin feed the read key held now (none: it stops and waits). Never throws. */
  const marginFeedKeys = (): void => {
    try {
      marginFeed?.setKey(accountKeys?.read() ?? null);
    } catch {
      log('perps feed: the read key could not be given to it');
    }
  };
  // The margin parser's warnings are fixed phrases (a record and a field, never a value): the first few are logged, the rest only counted.
  let perpWarnings = 0;
  const perpWarning = (line: string): void => {
    perpWarnings += 1;
    if (perpWarnings <= DROP_LOG_LIMIT) log(`perps: ${safeText(line, 120)}`);
  };
  // The event ladder's reads, given to every data channel: the REST client is looked up at each call (as the event service's reads do), and until it exists a read rejects with a fixed line (the
  // channel answers "the request failed"; nothing Kalshi said is in it). Interactive priority: the owner is looking at the panel. No timers, so no stop: the channel's
  // close (`stopChannel`) aborts what is in flight.
  const ladderReads = createLadderReads(
    {
      eventsWithMarkets: (q, priority, signal) => {
        const rest = restClient;
        return rest ? rest.eventsWithMarkets(q, priority, signal) : Promise.reject(new Error('the Kalshi client is not chosen yet'));
      },
      eventCandles: (seriesTicker, eventTicker, q, priority, signal) => {
        const rest = restClient;
        return rest ? rest.eventCandles(seriesTicker, eventTicker, q, priority, signal) : Promise.reject(new Error('the Kalshi client is not chosen yet'));
      },
    },
    Priority.Interactive,
  );
  const noKalshiYet = (): Promise<never> => Promise.reject(new Error('the Kalshi client is not chosen yet'));
  /** A listing whose first page rejects as `noKalshiYet` does: a read of pages made before the REST client exists. */
  const noKalshiPages = <T>(): AsyncIterable<T> => ({ [Symbol.asyncIterator]: () => ({ next: () => noKalshiYet() }) });
  // The track record's reads of Kalshi (docs/track-record.md): the REST client is looked up at each call, as the ladder's reads do, and until it exists a read rejects
  // with a fixed line. The snapshot tracking's reads always go at the background priority, whatever the wiring asks: snapshots are taken whether or not a panel is
  // open, and the owner's own reads go first. The reader's outcomes keep the priority the reader asks (the interactive one: the owner is looking at the panel).
  const trackClient: SnapshotClient = {
    eventWithMarkets: (eventTicker) => {
      const rest = restClient;
      return rest ? rest.eventWithMarkets(eventTicker, Priority.Background) : noKalshiYet();
    },
    series: (seriesTicker) => {
      const rest = restClient;
      return rest ? rest.series(seriesTicker, Priority.Background) : noKalshiYet();
    },
    seriesFeeChanges: (q) => {
      const rest = restClient;
      return rest ? rest.seriesFeeChanges(q, Priority.Background) : noKalshiYet();
    },
    eventFeeChanges: (q) => {
      const rest = restClient;
      return rest ? rest.eventFeeChanges(q, Priority.Background) : noKalshiPages();
    },
    eventsWithMarkets: (q) => {
      const rest = restClient;
      return rest ? rest.eventsWithMarkets(q, Priority.Background) : noKalshiYet();
    },
  };
  // The data channel's `track-record` (docs/track-record.md, "Outcomes"): built once, with the core (it holds no timers), and given to every channel while the
  // storage exists (`trackRecordOpen`). The store's read goes through the storage's api; one made while a worker is down rejects with the storage's own words.
  // The reader's line about unreadable rows names the series, and a ticker never goes to the log: a fixed phrase stands for it (the count goes to the panel).
  const trackRecordReader = createTrackRecordReader({
    store: {
      snapshotsForSeries: async (seriesTicker, limit) => {
        const handle = storage;
        if (handle === undefined) throw new Error('storage is unavailable');
        return handle.service.api.snapshotsForSeries(seriesTicker, limit);
      },
    },
    client: {
      markets: (q, priority) => {
        const rest = restClient;
        return rest ? rest.markets(q, priority) : noKalshiPages();
      },
      historicalMarkets: (q, priority) => {
        const rest = restClient;
        return rest ? rest.historicalMarkets(q, priority) : noKalshiPages();
      },
    },
    now: () => Math.floor(Date.now() / 1000),
    log: () => log('track record: stored rows that could not be read were left out'),
  });
  // The snapshot tracking (docs/track-record.md, "Wiring it into the core"): built once (`trackingBuilt` is set before the build, so a build that throws is not tried
  // again), stopped in the shutdown's synchronous step and flushed in the storage's chain. `trackingFile` is its file, whose queue the shutdown waits for.
  // `eventResolutions` are the event service's own, which the snapshots share. `runDataDir` is `init`'s shared data folder.
  let tracking: { stop(): void; flush(): Promise<void> } | undefined;
  let trackingFile: SnapshotFile | undefined;
  let trackingBuilt = false;
  let trackingStopped = false;
  let trackingFlushPromise: Promise<void> | undefined;
  let eventResolutions: Resolutions | undefined;
  let runDataDir: string | undefined;
  // The pages' data channels, one per window (decision 54's 167a: the main window's page and the side panel's pop-out each have their own):
  // a new port for a window replaces only that window's.
  const pages = new Map<DataPage, { port: DataPort; channel: DataChannel }>();
  let dropCount = 0;
  let failureCount = 0;
  /** The pause marker's watch (KaDesk's decision 43 point 5): built with the REST client, stopped at the shutdown. */
  let pauseWatch: PauseWatch | undefined;
  // The account keys (the read key, memory only), made by a good `init` for the run's environment. Every reader asks them at each call, so a key that
  // changes or is removed is the one the next call uses.
  let accountKeys: AccountKeys | undefined;
  // The order reads (Kalshi's orders and fills, read only): built once, after a good `init`, on their own (not through the catalog or the storage).
  let orders: ReturnType<typeof createOrderClient> | undefined;
  // The account-wide panel's view (step 14): built once in a real run, when the ledger, the order reads and the REST client exist; handed to the data channel
  // (until it is stopped); stopped in the shutdown's synchronous step. It hears the private feed's fills and order updates through `ordersChangedListeners`.
  let accountView: AccountViewService | undefined;
  let accountViewBuilt = false;
  let accountViewStopped = false;
  const ordersChangedListeners = new Set<() => void>();
  // The view's `onReady` listeners: told after each `keys` message, so its first read waits for the read key.
  const accountReadyListeners = new Set<() => void>();
  /** Tells each account-view readiness listener, each in its own try so one throw stops none of the others. Never throws. */
  const notifyAccountReady = (): void => {
    for (const listener of [...accountReadyListeners]) {
      try {
        listener();
      } catch {
        // a listener's failure is its own; the others are still told
      }
    }
  };
  let shutdownPromise: Promise<void> | undefined;
  // What `init` decided.
  let runEnvironment: Environment | undefined;
  let runSynthetic = true;
  // The core's offset from Kalshi's clock, measured from the `Date` header of the REST client's answers in a real run; the feeds and the perps client sign with it.
  const kalshiClock = new ClockOffset();
  // The live module's simulated Kalshi, asked for once and shared by the catalog side, the perp reads and the order reads (a simulated run only).
  let simulatedFake: Promise<SyntheticKalshi | undefined> | undefined;

  /**
   * The first `init` decides, good or bad: the environment never changes during a run. A refused or
   * failed `init` ends the core with code 1: main treats that as a crash and shows "will not restart", rather than a window that looks
   * ready with nothing working.
   */
  function init(msg: Extract<MainToCore, { type: 'init' }>): void {
    if (shuttingDown) return; // a quit has begun: don't start work only to stop it
    if (initDecided) {
      log('init ignored: already decided');
      return;
    }
    initDecided = true;
    if (
      !isEnvironment(msg.environment) ||
      typeof msg.synthetic !== 'boolean' ||
      typeof msg.dataDir !== 'string' ||
      !path.isAbsolute(msg.dataDir)
    ) {
      toMain({ type: 'diagnostic', detail: 'init refused: a field of the init message is not valid' });
      logLocal('init refused: a field of the init message is not valid');
      deps.exit(1);
      return;
    }
    runEnvironment = msg.environment;
    runSynthetic = msg.synthetic;
    runDataDir = msg.dataDir;
    // The key holder's lines (fixed phrases) go to main's terminal.
    accountKeys = createAccountKeys({ environment: msg.environment, log: (line) => tellMain(`keys: ${line}`) });
    // Settings sit in the data folder; the files that name markets sit in the environment's folder.
    const shared = msg.dataDir;
    const own = path.join(msg.dataDir, msg.environment);
    try {
      // The probabilities store puts its own prefix on the lines it logs.
      const owner = createOwnerProbabilities({ dir: own, log, nowSec: deps.nowSec ?? (() => Math.floor(Date.now() / 1000)) });
      const watchlists = new WatchlistStore({ dir: own, log });
      const settings = new SettingsStore({ dir: shared, log });
      files = {
        settings,
        workspace: new WorkspaceStore({ dir: own, log }),
        drawings: new DrawingsStore({ dir: own, log }),
        watchlists,
        followed: new FollowedSeriesStore({ dir: own, log }),
        probabilities: owner,
      };
      // The storage for this run's environment (docs/stopping.md). It starts only here, after the guard above, so
      // a refused or failed `init` starts nothing. If it cannot start, the core goes on: the storage's supervisor restarts a worker that
      // dies, and a request that needs it gets the data channel's own error.
      if (deps.storageWorkerPath !== undefined) {
        try {
          storage = (deps.startStorage ?? startStorage)({
            dataDir: shared,
            environment: msg.environment,
            workerPath: deps.storageWorkerPath,
            log,
            toMain,
            // The derived recorder writes through the writer, so the live module is told whenever it is up. If it is up before the module
            // exists, the flag below carries that to the module's start.
            onWriterReady: () => {
              writerUp = true;
              try {
                liveOpen()?.storageReady();
              } catch {
                log('the live module could not be told the storage is ready');
              }
              // The catalog's scheduler and its reads wait for the same signal (a catalog that starts later is told when it starts).
              try {
                catalogOpen()?.storageReady();
              } catch {
                log('the catalog could not be told the storage is ready');
              }
            },
            // The snapshot tracking starts when the storage is all up (its reconcile reads through the reader, which starts after the writer), once the event service
            // exists too (a storage that is all up before it is started right after it).
            onAllUp: () => {
              storageAllUp = true;
              startTracking();
            },
          });
        } catch {
          storage = undefined;
          // To main only (one copy in a plain development start, as `tellMain`); the core's log has it when main can't be told.
          try {
            toMain({ type: 'storage', ok: false, detail: 'storage could not be started' });
          } catch {
            log('storage could not be started');
          }
        }
      }
      owner.start();
      // The trade ledger, before the live module: it is registered for the private feed's fills right after the module is built (below), before any
      // `keys` message can give the feed a key. It never stops the core: if it cannot be built, one fixed line says so.
      startLedger(msg.environment, shared);
      // The live module for this run's environment, after the storage and under the same rule: only a good `init` starts it. It starts after
      // the last step that can throw (`owner.start()`), so a failed `init` never starts the raw recorder: every failed start would
      // otherwise write a false `unclean-stop` gap into a file that is kept for good (docs/raw-feed.md). If it
      // cannot start, the core goes on without live data: the data channel says "live data is not available", and `keys` and `resume` find
      // nothing to reach.
      try {
        live = (deps.startLive ?? startLive)({
          environment: msg.environment,
          // Both feeds sign their connection with Kalshi's time: the PC's until the offset is measured, and always in a simulated run.
          signNow: () => kalshiClock.signNow(),
          dataDir: shared,
          synthetic: msg.synthetic,
          log,
          toMain,
          // The market-data store the derived recorder writes through; none when the storage did not start (then no derived recorder).
          storeApi: storage?.service.api,
          // The catalog side's reads for the hub's forming bar and schedule lookups, at each call: none until the catalog is up.
          marketReads: () => catalogOpen()?.marketReads(),
        });
        // The ledger hears the private feed's fills from here on: listeners get no replay, and the read key comes in a later message.
        listenForFills(live);
        // The account reads and the account view hear the fills and the order updates through a listener of their own: it does not depend on the ledger.
        listenForAccountEvents(live);
        // A writer that was up before the module existed: tell it now (the module's own call is idempotent).
        if (writerUp) {
          try {
            live.storageReady();
          } catch {
            log('the live module could not be told the storage is ready');
          }
        }
        // The markets already flagged Record (the watchlist store's own snapshot, the same `recorded` the data channel reports) and the saved
        // settings (so the snapshot interval is right before any page connects): each is read once, and a read that fails is tried again. No
        // page loads the watchlists yet, so a flagged market whose read was given up would stay unrecorded for the whole run.
        readAtStart(live, () => watchlists.get(), (m, snap) => m.onRecorded(snap.recorded), 'the markets flagged Record could not be sent to the live module');
        // The value settings (the event views') are given the same set, whatever the live module's own call does.
        readAtStart(
          live,
          () => settings.get(),
          (m, snap) => {
            try {
              m.onSettings(snap.settings, snap.notice);
            } finally {
              giveValueSettings(snap.settings);
            }
          },
          'the settings could not be sent to the live module',
        );
      } catch {
        live = undefined;
        tellMain('the live feed could not be started');
      }
      // The event service, after the live module (it needs its hub) and before the REST client: the pricing's reads look the client up at each call, so it may come later.
      if (live) startEventService(live, owner);
      // The snapshot tracking, if the storage was all up before the event service existed (it needs both; never throws).
      startTracking();
      // The REST client and, with the storage, the catalog (never throws). A real run does not depend on the live module; a simulated one needs it for the fake.
      startCatalogSide(live, msg.environment, msg.synthetic);
      // The perp reads (never throws): on their own client, needing neither the storage nor the catalog; a simulated run waits for the fake as the catalog does.
      startPerpReads(live, msg.environment, msg.synthetic);
      // A page's port that came before `init` has a channel built without the hub (a channel takes the hub once, when it is built, to hear
      // the feed's state), so each is built again now, on the same port.
      if (live) {
        for (const [page, entry] of pages) {
          entry.channel.close();
          entry.channel = buildChannel(page, entry.port);
        }
      }
      log(`init: ${msg.environment}`);
      // The order reads, last: after everything that can fail the `init` (so a failed `init` builds none), and with no dependence on the storage
      // or the catalog (never throws).
      startOrdersSide(live, msg.environment, msg.synthetic);
    } catch {
      files = undefined;
      // A backstop: the live module starts after the last step that can throw, but if it had started, it stops too: the synchronous step,
      // then the timed one (each runs once; the shutdown shares them).
      stopAccountView();
      stopTracking();
      stopEventService();
      liveStopSync();
      void liveStop();
      catalogStopSync();
      stopAccountRecords();
      stopYearEnd();
      stopBackupSchedule();
      stopFillCatchUp();
      stopRecordsBackfill();
      void ledgerStop();
      // A step after the storage started failed: the core ends, so stop the storage now (after the catalog's stop, which is bounded and starts
      // nothing new, because the catalog writes through the storage). A failed `init` exits at once (below), so the storage's stop may not
      // begin before the process ends, which is harmless. The handle's stop is safe to call twice, and the shutdown (if one still comes) waits
      // for this same stop.
      const stopTheStorage = (): void => {
        try {
          void Promise.resolve(storage?.stop()).catch(() => undefined);
        } catch {
          // the handle's stop never throws; this keeps the failure report below from being skipped
        }
      };
      if (catalog) void catalogStop().then(stopTheStorage);
      else stopTheStorage();
      toMain({ type: 'diagnostic', detail: 'init failed: the saved files could not be set up' });
      logLocal('init failed: the saved files could not be set up');
      deps.exit(1);
    }
  }

  /** The ledger's lines (and the account-records reader's): fixed phrases starting `ledger: `, to main. */
  const ledgerLog = (line: string): void => {
    tellMain(line.startsWith('ledger: ') ? line : `ledger: ${line}`);
  };

  /**
   * Builds and begins the account-records reader once, with the REST client and the ledger, when both exist. The read key is the account keys' (it follows each
   * `keys` message; none means the reader waits). A failure is one fixed line to main and the core goes on. Never throws.
   */
  function startAccountRecordsReader(client: KalshiPublicClient): void {
    const target = ledger;
    if (target === undefined || accountRecords !== undefined || shuttingDown) return;
    try {
      const built = (deps.startAccountRecords ?? ((o: AccountRecordsOptions) => new AccountRecords(o)))({
        client,
        ledger: target,
        auth: () => accountKeys?.read(),
        log: ledgerLog,
      });
      accountRecords = built;
      built.start();
    } catch {
      tellMain('ledger: account records could not be started');
      stopAccountRecords();
    }
  }

  /** Builds and begins the year-end recorder beside the reader, under the same conditions. A failure is one fixed line to main and the core goes on. Never throws. */
  function startYearEndRecorder(client: KalshiPublicClient): void {
    const target = ledger;
    if (target === undefined || yearEnd !== undefined || shuttingDown) return;
    try {
      const built = (deps.startYearEnd ?? ((o: YearEndOptions) => new YearEnd(o)))({
        client,
        ledger: target,
        auth: () => accountKeys?.read(),
        log: ledgerLog,
      });
      yearEnd = built;
      built.start();
    } catch {
      tellMain('ledger: the year-end values could not be started');
      stopYearEnd();
    }
  }

  /** Builds and begins the ledger's daily backup schedule once, with the ledger. A failure is one fixed line to main and the core goes on. Never throws. */
  function startBackupSchedule(target: LedgerServiceLike): void {
    if (ledgerBackups !== undefined || shuttingDown) return;
    try {
      const built = (deps.startLedgerBackups ?? ((o: LedgerBackupsOptions) => new LedgerBackups(o)))({ ledger: target, log: ledgerLog });
      ledgerBackups = built;
      built.start();
    } catch {
      tellMain('ledger: the daily backup could not be started');
      stopBackupSchedule();
    }
  }

  /**
   * Builds and begins the fill catch-up once, in a real run only, when the ledger and the order reads exist (called at both places one of them may come last).
   * A build or start that throws is one fixed line to main and the core goes on; it is not tried again. Never throws.
   */
  function startFillCatchUp(): void {
    if (fillCatchUpBuilt || shuttingDown || runSynthetic) return;
    const target = ledger;
    const client = orders;
    if (target === undefined || client === undefined) return;
    fillCatchUpBuilt = true;
    try {
      const built = (deps.startFillCatchUp ?? ((o: FillCatchUpOptions) => new FillCatchUp(o)))({
        ledger: target,
        fills: client,
        log: ledgerLog,
        // Kalshi's time by the core's clock offset; undefined before the offset is measured, when the catch-up uses the PC's clock and does not store its mark.
        kalshiNow: () => kalshiClock.kalshiNow(),
      });
      fillCatchUp = built;
      built.start();
    } catch {
      tellMain('ledger: the fill check could not be started');
      stopFillCatchUp();
    }
  }

  /**
   * Builds the records backfill once, in a real run only, when the ledger, the order reads (its fill reads) and the REST client exist (called beside the fill catch-up's
   * build). It is not started: it reads only when the owner asks (`records-backfill` `start`). A build that throws is one fixed line to main and the core goes on. Never throws.
   */
  function startRecordsBackfill(): void {
    if (recordsBackfillBuilt || shuttingDown || runSynthetic) return;
    const target = ledger;
    const fills = orders;
    const rest = restClient;
    if (target === undefined || fills === undefined || rest === undefined) return;
    recordsBackfillBuilt = true;
    try {
      // The deps (the fill reads, the ledger's records, the market reads) are backfill-deps.ts's; the subaccounts are none to name: Kalshi's fill reads give every subaccount's fills.
      recordsBackfill = createRecordsBackfill(createBackfillDeps({ ledger: target, rest, fills }));
    } catch {
      tellMain('ledger: the records backfill could not be set up');
      recordsBackfill = undefined;
    }
  }

  /** Stops the records backfill, synchronously and once. Never throws. */
  function stopRecordsBackfill(): void {
    const target = recordsBackfill;
    recordsBackfill = undefined;
    try {
      target?.stop();
    } catch {
      log('the records backfill could not be stopped cleanly');
    }
  }

  /** Stops the fill catch-up, synchronously and once. Never throws. */
  function stopFillCatchUp(): void {
    if (fillCatchUpStopped) return;
    const target = fillCatchUp;
    if (target === undefined) return;
    fillCatchUpStopped = true;
    try {
      target.stop();
    } catch {
      log('the fill check could not be stopped cleanly');
    }
  }

  /**
   * Builds the account view once (step 14; account/account-view.ts), in a real run only, when the order reads and the REST client exist (called at each place one of
   * them may come last). It only reads: the primary account's positions and Kalshi's resting orders with the read key, the event views' balance read, and the
   * perps account's positions, resting orders and balance (every subaccount's, with the read key) once the perp reads are built.
   * A build that throws is one fixed line to main and the core goes on without it (the channel answers its own words); it is not tried again. Never throws.
   */
  function startAccountView(): void {
    if (accountViewBuilt || accountViewStopped || shuttingDown || runSynthetic) return;
    const client = orders;
    const rest = restClient;
    if (client === undefined || rest === undefined) return;
    accountViewBuilt = true;
    try {
      accountView = (deps.createAccountView ?? createAccountView)({
        // The primary account (decision 53).
        account: () => PRIMARY_ACCOUNT,
        // The panel's positions read runs every 10 s whatever the user does: background priority, so the owner's own reads go first.
        positions: async (account) => {
          const auth = accountKeys?.read();
          if (auth === undefined) throw new Error('no read key');
          return rest.positionsAll(auth, account, Priority.Background);
        },
        restingOrders: (account) => readAccountResting(client, account),
        // What is ready now, asked at each use: the read key present.
        ready: () => ({ readKey: accountKeys?.read() !== undefined }),
        // Told after the keys change; the release takes the listener out.
        onReady: (listener) => {
          accountReadyListeners.add(listener);
          return () => {
            accountReadyListeners.delete(listener);
          };
        },
        onOrdersChanged: (listener) => {
          ordersChangedListeners.add(listener);
          return () => {
            ordersChangedListeners.delete(listener);
          };
        },
        // The figures' cash and portfolio value: the event views' balance read (`eventAccount`, asked at each use), good reads no older than the read interval and a
        // minute (the owner's choice, 2026-11-24). While the view is subscribed it holds the balance reads itself, so the figures stay current with no event tab open;
        // one built later is held as soon as it exists (`holdAccountBalance`).
        balance: () => balanceFigures(eventAccountOpen()?.balance?.(), Math.floor(Date.now() / 1000)),
        watchBalance: () => {
          accountBalanceWanted = true;
          holdAccountBalance();
          return () => {
            accountBalanceWanted = false;
            const release = accountBalanceRelease;
            accountBalanceRelease = undefined;
            release?.();
          };
        },
        // The perps account (the chart-first window's step 3b): every subaccount's positions, resting orders and balance, signed with the read key held at
        // each read (the margin account reads at background priority, as the positions read); none until the perp reads are built.
        perps: () => {
          const margin = shuttingDown ? undefined : marginAccount;
          const auth = accountKeys?.read();
          if (margin === undefined || auth === undefined) return undefined;
          return { positions: () => margin.positions(auth), restingOrders: () => margin.restingOrders(auth), balances: () => margin.balances(auth) };
        },
        log: (line) => tellMain(line),
      });
    } catch {
      accountView = undefined;
      tellMain('account: the account view could not be started');
    }
  }

  /** Stops the account view, synchronously and once. Never throws. */
  function stopAccountView(): void {
    if (accountViewStopped) return;
    accountViewStopped = true;
    accountReadyListeners.clear();
    ordersChangedListeners.clear();
    try {
      accountView?.stop();
    } catch {
      log('the account view could not be stopped cleanly');
    }
  }

  /** The account view while it may be used: undefined before it is built, once it failed to build and from the shutdown's stop on. */
  function accountViewOpen(): AccountViewService | undefined {
    return accountViewStopped || shuttingDown ? undefined : accountView;
  }

  /** Stops the ledger's daily backup schedule, synchronously and once. Never throws. */
  function stopBackupSchedule(): void {
    if (ledgerBackupsStopped) return;
    const target = ledgerBackups;
    if (target === undefined) return;
    ledgerBackupsStopped = true;
    try {
      target.stop();
    } catch {
      log('the ledger backups could not be stopped cleanly');
    }
  }

  /** Stops the year-end recorder, synchronously and once. Never throws. */
  function stopYearEnd(): void {
    if (yearEndStopped) return;
    const target = yearEnd;
    if (target === undefined) return;
    yearEndStopped = true;
    try {
      target.stop();
    } catch {
      log('the year-end recorder could not be stopped cleanly');
    }
  }

  /** Stops the account-records reader, synchronously and once. Never throws. */
  function stopAccountRecords(): void {
    if (accountRecordsStopped) return;
    const target = accountRecords;
    if (target === undefined) return;
    accountRecordsStopped = true;
    try {
      target.stop();
    } catch {
      log('the account records could not be stopped cleanly');
    }
  }

  /**
   * Builds and begins the trade ledger for the run's environment (the test seam, or the real service on a worker when `ledgerWorkerPath` is given; with
   * neither, none). A failure is one fixed line to main and the core goes on. Never throws.
   */
  function startLedger(environment: Environment, dataDir: string): void {
    try {
      const file = ledgerFile(dataDir, environment);
      let built: LedgerServiceLike | undefined;
      if (deps.startLedger) {
        built = deps.startLedger({ environment, file, log: ledgerLog });
      } else if (deps.ledgerWorkerPath !== undefined) {
        const workerPath = deps.ledgerWorkerPath;
        built = new LedgerService({
          environment,
          file,
          spawn: () => new Worker(workerPath, { workerData: { file, environment } }) as unknown as LedgerWorkerLike,
          log: ledgerLog,
        });
      }
      if (built === undefined) return;
      built.begin();
      ledger = built;
      startBackupSchedule(built);
    } catch {
      ledger = undefined;
      tellMain('ledger: could not be started');
    }
  }

  /**
   * Gives the ledger every fill the private feed hears. Never throws. A ledger that cannot hear the fills would miss the owner's trades, so if the
   * registration fails the ledger is stopped (not waited for here; the shutdown waits for the same run) and dropped: nothing can find it ready.
   */
  function listenForFills(module: LiveWiring): void {
    const target = ledger;
    if (target === undefined) return;
    try {
      module.onPrivate((e) => {
        // The fill catch-up's cases (KaDesk's decision 48) first, in their own statement and guarded alone: the fill channel's stream start, and a message missed on it or on no known
        // channel (a fill may have been missed).
        if ((e.kind === 'stream-start' && e.channel === 'fill') || (e.kind === 'missed' && (e.channel === 'fill' || e.channel === undefined))) {
          try {
            fillCatchUp?.recheck();
          } catch {
            // the catch-up never throws; its hourly round reads the fills anyway
          }
        }
        if (e.kind === 'fill') target.record({ source: 'feed', receivedAtMs: Date.now(), fill: e.fill, raw: e.raw });
      });
    } catch {
      tellMain('ledger: could not listen to the private feed');
      stopAccountRecords(); // the reader writes into the ledger, so it stops first
      stopYearEnd(); // and so does the year-end recorder
      stopBackupSchedule(); // and the backup schedule asks it for backups
      stopFillCatchUp(); // and the fill catch-up adds fills to it
      stopRecordsBackfill();
      void ledgerStop(); // takes the ledger it is to stop before the line below drops it
      ledger = undefined;
    }
  }

  /**
   * Tells the event views' account reads of each fill the private feed delivers (their positions, `holdsAny` and the balance are read again soon: a fill leaves them
   * old otherwise), and the account view's listeners of each fill and each order update (the view is read again). Its own listener, so it works with no ledger;
   * each call is guarded, and a listener's throw harms no other. A feed that will not take the listener is one fixed line. Never throws.
   */
  function listenForAccountEvents(module: LiveWiring): void {
    try {
      module.onPrivate((e: PrivateEvent) => {
        if (e.kind !== 'fill' && e.kind !== 'order') return;
        if (e.kind === 'fill') {
          try {
            eventAccountOpen()?.onFill();
          } catch {
            log('events: the account reads could not be told of a fill');
          }
        }
        tellOrdersChanged();
      });
    } catch {
      tellMain('account: could not listen to the private feed for fills');
    }
  }

  /** Tells the account view's listeners that a fill or an order update came (the view is read again), from either private feed. Never throws. */
  function tellOrdersChanged(): void {
    if (accountViewStopped) return;
    for (const listener of [...ordersChangedListeners]) {
      try {
        listener();
      } catch {
        // the view never throws; a listener that does harms no one else
      }
    }
  }

  /** The timed step of stopping the ledger: its queued writes are flushed and its worker closed. Never rejects; runs once, and the shutdown waits for the same run. */
  function ledgerStop(): Promise<void> {
    return (ledgerStopPromise ??= (async () => {
      const target = ledger; // taken at once (before any await), so a later drop of `ledger` cannot lose the ledger to stop
      try {
        await target?.stop();
      } catch {
        log('the ledger could not be stopped cleanly');
      }
    })());
  }

  /**
   * Builds the REST client and starts the catalog on it, once the storage started, and the ledger's account-records reader and year-end recorder on the
   * same client whenever the ledger exists (storage or not). A real run builds the client at once and never waits for the
   * live module or the simulated Kalshi; a simulated run waits for the live module's fake and hands it to the builder as it is (a fake that
   * never came, or no live module, makes the builder refuse, and nothing falls back to a real address). Without the storage there is no catalog
   * (one fixed line says so), and no client either unless the ledger exists. A step that throws is logged as one fixed phrase. After the wait, a quit or a failed `init` that began meanwhile ends it. Never throws, and logs fixed
   * phrases only.
   * The list of markets being recorded is not given to the catalog yet: the live module has no accessor for it (a later step).
   */
  function startCatalogSide(module: LiveWiring | undefined, environment: Environment, synthetic: boolean): void {
    const begin = (fake?: SyntheticKalshi): void => {
      if (files === undefined || shuttingDown) return;
      try {
        // The client is built when the catalog can start (the storage is up) or when the ledger's readers need it (the ledger exists); a run with
        // neither builds nothing and says so once. The readers do not depend on the storage: settlement detail ages out of Kalshi's live tier.
        const api = storage?.service.api;
        if (api === undefined && ledger === undefined) {
          log('the catalog does not start: the storage did not start');
          return;
        }
        let rest: ReturnType<typeof createKalshiRest>;
        // The REST client's account reads go to the private raw recorder (step 10b); the live module is looked up at each line.
        const recordRest = (l: RestLine): void => live?.recordRest(l);
        try {
          rest = (deps.createKalshiRest ?? createKalshiRest)(
            synthetic
              ? { environment, synthetic, fake, onWarning: countRestWarning, log, recordRest }
              : { environment, synthetic, onWarning: countRestWarning, clock: kalshiClock, log, recordRest },
          );
        } catch {
          log('the Kalshi REST client could not be set up: the catalog does not start');
          return;
        }
        // The account-records reader and the year-end recorder share the REST client and need the ledger; they depend on neither the storage nor the catalog.
        startAccountRecordsReader(rest.client);
        startYearEndRecorder(rest.client);
        restClient = rest.client;
        // The order reads' side builds these too when it comes last; this one is for when the order reads are already there. Built once either way.
        startFillCatchUp();
        startRecordsBackfill();
        startAccountView();
        // The pause marker (KaDesk's decision 43 point 5): Kalshi's status read every 60 s at the background priority; main is told the pause it means when it changes.
        try {
          const client = rest.client;
          pauseWatch = createPauseWatch({
            read: () => client.exchangeStatus(Priority.Background),
            tell: (status) => toMain({ type: 'pause-status', status }),
            log,
          });
          if (!shuttingDown) pauseWatch.start();
        } catch {
          log('the pause marker could not be set up');
        }
        if (api === undefined) {
          log('the catalog does not start: the storage did not start');
          return;
        }
        const started = (deps.startCatalog ?? startCatalog)({ client: rest.client, storeApi: api, environment, log: catalogLog });
        catalog = started;
        // A writer that was up before the catalog existed: tell it now (the catalog's own call is idempotent).
        if (writerUp) {
          try {
            started.storageReady();
          } catch {
            log('the catalog could not be told the storage is ready');
          }
        }
      } catch {
        log('the catalog could not be started');
      }
    };
    if (!synthetic) {
      begin();
      return;
    }
    void simulatedKalshi(module).then((fake) => begin(fake));
  }

  /**
   * Builds the perp reads once (the chart phase; read-only): the perps REST client with its own bucket (`createPerpsRest`), the
   * margin client on it with the warnings logged as above, and the service the data channel asks, whose list of perps for the search is read at once. A real run
   * builds them at once; a simulated one on the simulated Kalshi, once the live module's fake arrives (none came: the builder refuses, and nothing falls back to a
   * real address). A quit or a failed `init` that began meanwhile ends it. Never throws; a failure is one fixed line, and the channel answers that perps are not available.
   */
  function startPerpReads(module: LiveWiring | undefined, environment: Environment, synthetic: boolean): void {
    const begin = (fake?: SyntheticKalshi): void => {
      if (files === undefined || shuttingDown || perpService !== undefined) return;
      try {
        // A real run's client signs with Kalshi's time.
        const rest = (deps.createPerpsRest ?? createPerpsRest)(
          synthetic ? { environment, synthetic, fake, log } : { environment, synthetic, signNow: () => kalshiClock.signNow(), log },
        );
        const marginClient = createMarginClient(rest.client, { onWarning: perpWarning });
        perpService = createPerpService({ client: marginClient, log });
        void perpService.refreshList();
        settlePerps();
        // Never in a simulated run: the feed would open a production connection with the owner's read key, and the simulated Kalshi has no margin account.
        if (!synthetic) {
          marginAccount = createMarginAccount(rest.client);
          // The account view read before the perps account could be: it reads again now, so its perps parts don't wait for the next poll.
          notifyAccountReady();
          startMarginFeed();
        }
      } catch {
        log('the perp reads could not be set up');
      }
    };
    /** Builds the margin feed (a real run only) and gives it the read key held now. A failure is its own fixed line; the perp reads stay up. */
    const startMarginFeed = (): void => {
      try {
        marginFeed = (deps.createMarginFeed ?? createMarginPrivateFeed)({
          environment,
          signNow: () => kalshiClock.signNow(),
          log: (line) => log(`perps feed: ${safeText(line, 200)}`),
          onState: (state, detail) => log(`perps feed ${state}: ${safeText(detail, 200)}`),
          onFill: () => {
            log('perps feed: a fill');
            tellOrdersChanged();
          },
          onOrder: () => {
            log('perps feed: an order update');
            tellOrdersChanged();
          },
          onGroup: () => log('perps feed: an order group update'),
          onMissed: ({ why }) => log(`perps feed: a message may have been missed (${why})`),
        });
        marginFeedKeys();
      } catch {
        log('perps feed: it could not be set up');
      }
    };
    if (!synthetic) {
      begin();
      return;
    }
    void simulatedKalshi(module).then((fake) => begin(fake));
  }

  /**
   * The live module's simulated Kalshi (a simulated run only): asked for once, shared by the catalog side, the perp reads and the order reads. Resolves to
   * undefined when there is no live module or it has none. Never rejects.
   */
  function simulatedKalshi(module: LiveWiring | undefined): Promise<SyntheticKalshi | undefined> {
    if (simulatedFake === undefined) {
      let waiting: Promise<SyntheticKalshi | undefined>;
      try {
        waiting = module ? module.simulatedRest() : Promise.resolve(undefined);
      } catch {
        waiting = Promise.resolve(undefined);
      }
      simulatedFake = waiting.catch(() => undefined);
    }
    return simulatedFake;
  }

  /**
   * Starts the order reads after a good `init`, on their own: a real run builds them at once; a simulated one waits for the live module's fake, as the
   * catalog side does (a fake that never came makes the builder refuse, and the client is not built). A quit or a failed `init` that began
   * meanwhile ends it. Never throws.
   */
  function startOrdersSide(module: LiveWiring | undefined, environment: Environment, synthetic: boolean): void {
    const begin = (fake?: SyntheticKalshi): void => {
      if (files === undefined || shuttingDown) return;
      startOrders(environment, synthetic, fake);
    };
    if (!synthetic) {
      begin();
      return;
    }
    void simulatedKalshi(module).then((fake) => begin(fake));
  }

  /**
   * Builds the order reads once, with the account keys' read key and a read limiter of their own (not the catalog's: Kalshi's Basic tier allows 200 read tokens
   * a second, the catalog's client takes 100 of them and these reads 50, so the two together stay within it, whether or not the catalog's client exists).
   * A real run reads Kalshi's address with the global `fetch`, signs with Kalshi's time, measures the core's offset from Kalshi's clock from its answers and
   * sends each exchange to the private raw recorder (step 10b; never a header; the live module is looked up at each line, and before it exists a line is dropped).
   * A simulated run reads the simulated Kalshi's address with its `fetch` (a fake that is not this run's refuses) and records nothing. A failure is logged as one
   * fixed phrase and the core goes on without them. Never throws.
   */
  function startOrders(environment: Environment, synthetic: boolean, fake: SyntheticKalshi | undefined): void {
    if (orders !== undefined) return;
    const keys = accountKeys;
    try {
      if (keys === undefined) throw new Error('no keys');
      let baseUrl: string;
      let fetchKalshi: OrderFetch;
      if (synthetic) {
        if (fake === undefined || fake === null || typeof fake.fetch !== 'function') throw new Error('a simulated run needs the simulated Kalshi');
        if (fake.environment !== environment) throw new Error('the simulated Kalshi does not belong to this run');
        baseUrl = SYNTHETIC_BASE_URL;
        fetchKalshi = (url, init) => fake.fetch(url, init as never) as ReturnType<OrderFetch>;
      } else {
        baseUrl = KALSHI_BASE_URLS[environment];
        fetchKalshi = recordingFetch(
          measuring((url, init) => fetch(url, init), kalshiClock),
          { record: (l) => live?.recordRest(l), include: () => true },
        );
      }
      const readLimiter = new TokenBucket({ tokensPerSecond: ORDER_READ_TOKENS_PER_SECOND });
      orders = (deps.createOrderClient ?? createOrderClient)({
        environment,
        synthetic,
        baseUrl,
        fetch: fetchKalshi,
        ...(synthetic ? {} : { now: () => kalshiClock.signNow() }),
        readKey: () => keys.read(),
        readLimiter,
        log: (line) => tellMain(`orders: ${line}`),
      });
      startFillCatchUp();
      startRecordsBackfill();
      startAccountView();
    } catch {
      orders = undefined;
      log('the order reads could not be set up');
    }
  }

  /** The synchronous step of stopping the catalog: abort its sync, stop its scheduler and status stream. Never throws; runs once. */
  function catalogStopSync(): void {
    if (catalogStopSyncDone) return;
    catalogStopSyncDone = true;
    try {
      catalog?.stopSync();
    } catch {
      log('the catalog could not be stopped cleanly');
    }
  }

  /** The timed step: wait (at most 1 s, inside the catalog) for a sync in flight, so the storage is not closed under it. Never rejects; runs once. */
  function catalogStop(): Promise<void> {
    return (catalogStopPromise ??= (async () => {
      try {
        await catalog?.stop();
      } catch {
        log('the catalog could not be stopped cleanly');
      }
      if (restWarnings > 0) log(`catalog: the Kalshi client skipped or trimmed ${restWarnings} records in all`);
    })());
  }

  /** The event service while it may be used: undefined before it is built, once it failed to build and from the shutdown's stop on. */
  function eventsOpen(): EventLive | undefined {
    return eventsStopped || shuttingDown ? undefined : eventLive;
  }

  /** The event views' account reads while they may be used (as `eventsOpen`). */
  function eventAccountOpen(): AccountReads | undefined {
    return eventsStopped || shuttingDown ? undefined : eventAccount;
  }

  /** The Account tab's view is subscribed (`accountBalanceWanted`): its hold on the balance reads, taken once the account reads exist. Never throws. */
  let accountBalanceWanted = false;
  let accountBalanceRelease: (() => void) | undefined;
  function holdAccountBalance(): void {
    if (!accountBalanceWanted || accountBalanceRelease !== undefined) return;
    try {
      accountBalanceRelease = eventAccountOpen()?.watchBalance?.();
    } catch {
      accountBalanceRelease = undefined;
    }
  }

  /**
   * Gives the event views' value settings a settings set (from `init`'s read, or the data channel's load or save), while the core may still be told things. Never throws:
   * the holder tells its listeners one by one, each in its own guard.
   */
  function giveValueSettings(settings: AppSettings): void {
    if (files === undefined || shuttingDown) return;
    try {
      valueSettingsHolder.apply(settings);
    } catch {
      log('events: the value settings could not be applied');
    }
  }

  /**
   * Builds the event service once, right after the live module started (a good `init`; it needs the module's hub). Its reads go through the REST client, which a real run has
   * built by now or soon and a simulated run builds when the fake arrives, so each call looks `restClient` up and the service waits (or the read fails, and is tried
   * again) until it exists. The account reads take the read key at every read, at the background priority (`createAccountReads`). Every line is prefixed `events: ` and bounded
   * by `safeText`; the service's own lines carry no ticker or Kalshi text. A failure is one fixed line, the account reads built so far are stopped, and the data channel answers
   * "live data is not available". Never throws.
   */
  function startEventService(module: LiveWiring, owner: OwnerProbabilities): void {
    if (eventLive !== undefined || eventsStopped || shuttingDown) return;
    let account: AccountReads | undefined;
    try {
      const eventsLog = (line: string): void => log(`events: ${safeText(line, 120)}`);
      const resolutions = bundledResolutions({ syntheticEvents: runSynthetic });
      const noClient = (): Promise<never> => Promise.reject(new Error('the Kalshi client is not chosen yet'));
      account = createAccountReads({
        client: {
          balance: (auth, priority) => {
            const rest = restClient;
            return rest ? rest.balance(auth, priority) : noClient();
          },
          // The positions name the primary account (decision 53). The balance read has no account to name: Kalshi gives the primary account's portfolio value.
          positions: (auth, q, priority) => {
            const rest = restClient;
            if (!rest) return noClient();
            return rest.positions(auth, { ...q, subaccount: PRIMARY_ACCOUNT }, priority);
          },
        },
        // Asked at every read, so a key that was removed is seen at once.
        readAuth: () => accountKeys?.read(),
        nowSec: () => Math.floor(Date.now() / 1000),
        log: eventsLog,
      });
      const service = new EventLive({
        hub: module.hub,
        owner,
        account,
        valueSettings: {
          get: () => valueSettingsHolder.current(),
          isRead: () => valueSettingsHolder.isRead(),
          onChange: (listener) => valueSettingsHolder.onChange(() => listener()),
        },
        reads: () => {
          const client = restClient;
          return client ? { client, now: () => Math.floor(Date.now() / 1000), nowMs: () => Date.now() } : undefined;
        },
        resolutions: () => resolutions,
        nowMs: () => Date.now(),
        log: eventsLog,
      });
      eventAccount = account;
      eventLive = service;
      // An Account tab already subscribed holds the balance reads now they exist.
      holdAccountBalance();
      // The snapshots are priced by the grid's own code, so they share its resolutions.
      eventResolutions = resolutions;
    } catch {
      eventLive = undefined;
      eventAccount = undefined;
      try {
        account?.stop();
      } catch {
        // the account reads are dropped anyway
      }
      log('events: the event service could not be started');
    }
  }

  /** Stops the event service and its account reads, synchronously and once, ahead of the hub it holds subscriptions on. Never throws. */
  function stopEventService(): void {
    if (eventsStopped) return;
    eventsStopped = true;
    try {
      eventLive?.stop();
    } catch {
      log('events: the event service could not be stopped cleanly');
    }
    try {
      eventAccount?.stop();
    } catch {
      log('events: the account reads could not be stopped cleanly');
    }
  }

  /**
   * Starts the snapshot tracking once a run (docs/track-record.md, "Wiring it into the core"): after a good `init` and before a shutdown, once the storage was started
   * and been all up (its writer and its reader), and the event service exists; whichever of the two calls comes last starts it. Its file is in the environment's market-data
   * folder, the store's own (`marketDataDir`, as the storage wiring makes it), never the shared one: the store checks the environment and the file does not. The test switch is honoured only against the simulated Kalshi. A build that throws is one fixed line,
   * and is not tried again. Never throws.
   */
  function startTracking(): void {
    if (trackingBuilt || trackingStopped || shuttingDown || files === undefined || !storageAllUp) return;
    const handle = storage;
    const events = eventsOpen();
    const resolutions = eventResolutions;
    const environment = runEnvironment;
    const dataDir = runDataDir;
    if (handle === undefined || events === undefined || resolutions === undefined || environment === undefined || dataDir === undefined) return;
    const followedStore = files.followed;
    trackingBuilt = true;
    try {
      const file = new SnapshotFile({ dir: marketDataDir(dataDir, environment), log });
      // Each store call is made inside an async function, so a call that throws is a rejection, which the tracking retries.
      const api = handle.service.api;
      tracking = (deps.startSnapshotTracking ?? startSnapshotTracking)({
        client: trackClient,
        resolutions: () => resolutions,
        store: {
          snapshotKeys: async () => api.snapshotKeys(),
          snapshotRows: async (keys) => api.snapshotRows(keys),
          insertSnapshots: async (rows) => api.insertSnapshots(rows),
        },
        file,
        followedStore,
        eventLive: events,
        // The service's own phrases are fixed ones too ("start failed" and so on); one that does not name its module gets it here.
        log: (line) => log(/^snapshots?[: ]/.test(line) ? line : `snapshots: ${line}`),
      });
      trackingFile = file;
    } catch {
      tracking = undefined;
      trackingFile = undefined;
      log('snapshots: the tracking could not be started');
    }
  }

  /** Stops the snapshot tracking, synchronously and once, ahead of the event service it listens to: no listing or read starts after this. Never throws. */
  function stopTracking(): void {
    if (trackingStopped) return;
    trackingStopped = true;
    try {
      tracking?.stop();
    } catch {
      log('snapshots: the tracking could not be stopped cleanly');
    }
  }

  /**
   * The shutdown's timed step for the snapshots, ahead of the storage's stop: `stop()` (again: it runs once), then the file's last try of the lines it refused
   * (`flush`), then the file's own queue (`append([])`), so the lines of the saves in flight are on disk, and their store rows have had their chance, before the
   * storage stops. It does not wait for the database. Never rejects; runs once. Each of the two has its own try, so a flush that fails does not skip the wait for the queue.
   */
  function flushTracking(): Promise<void> {
    return (trackingFlushPromise ??= (async () => {
      stopTracking();
      try {
        await tracking?.flush();
      } catch {
        log('snapshots: the file could not be flushed');
      }
      try {
        await trackingFile?.append([]);
      } catch {
        log('snapshots: the file could not be flushed');
      }
    })());
  }

  /**
   * The snapshots' flush with a bound of SNAPSHOT_FLUSH_WAIT_MS from its start: a snapshot file that is stuck (a virus scanner, a full disk) costs its own last lines, not the
   * database's clean close (the next start's reconcile rebuilds each copy from the other). The timer is the core's injectable one, and only the real one is cleared
   * (a test's stand-in has nothing to clear). With no tracking built there is nothing to wait for and no timer is set. Never rejects.
   */
  function flushTrackingBounded(): Promise<void> {
    const flushed = flushTracking();
    if (trackingFile === undefined) return flushed;
    let timer: unknown;
    const cut = new Promise<void>((resolve) => {
      timer = (deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms)))(resolve, SNAPSHOT_FLUSH_WAIT_MS);
    });
    return Promise.race([flushed, cut])
      .catch(() => undefined)
      .finally(() => {
        if (deps.setTimer === undefined) clearTimeout(timer as ReturnType<typeof setTimeout>);
      });
  }

  /** The track-record reader while it may be used: after a good `init`, while the storage exists, and until a shutdown begins. */
  function trackRecordOpen(): typeof trackRecordReader | undefined {
    return files !== undefined && !shuttingDown && storage !== undefined ? trackRecordReader : undefined;
  }

  /**
   * Reads something from an owner's store once and gives it to the live module (the data channel keeps the module current after that). A
   * read that fails is tried again after a growing pause, for as long as the module may be told things (`liveOpen`): a quit, or a failed
   * `init`, ends the tries. The failure is logged once, as a fixed phrase, never with what the read said.
   */
  function readAtStart<T>(module: LiveWiring, read: () => Promise<T>, give: (module: LiveWiring, value: T) => void, failed: string): void {
    let failures = 0;
    let said = false;
    const say = (): void => {
      if (said) return;
      said = true;
      log(failed);
    };
    const attempt = (): void => {
      if (liveOpen() !== module) return;
      let reading: Promise<T>;
      try {
        reading = read();
      } catch {
        reading = Promise.reject(new Error('read failed'));
      }
      reading.then(
        (value) => {
          if (liveOpen() !== module) return;
          try {
            give(module, value);
          } catch {
            say();
          }
        },
        () => {
          say();
          const timer = setTimeout(attempt, (deps.startupRetryDelayMs ?? retryDelayMs)(failures));
          failures += 1;
          // A pause that is still running must not keep the process alive; `attempt` itself ends the tries once the module is closed.
          timer.unref?.();
        },
      );
    };
    attempt();
  }

  /** The synchronous step of stopping the live module: the feed, then the hub. Never throws; runs once. */
  function liveStopSync(): void {
    if (liveStopSyncDone) return;
    liveStopSyncDone = true;
    try {
      live?.stopSync();
    } catch {
      log('the live feed could not be stopped cleanly');
    }
  }

  /** The timed step: the raw recorder's flush, then the simulated Kalshi. Never rejects; runs once, and the shutdown waits for the same run. */
  function liveStop(): Promise<void> {
    return (liveStopPromise ??= (async () => {
      try {
        await live?.stop();
      } catch {
        log('the live module could not be stopped cleanly');
      }
    })());
  }

  function closePort(port: DataPort): void {
    try {
      port.close();
    } catch {
      // a port that is already gone is what we wanted
    }
  }

  /**
   * Takes a window's end of a data channel. `page` is checked here, at the boundary: anything but `main` or `panel` closes the port and builds
   * nothing. A new port for a window means its page reloaded (or the core restarted, or the pop-out opened again): that window's old requests
   * stop, its old port closes and a fresh channel starts; the other window's channel is untouched.
   */
  function attachDataPort(page: unknown, port: DataPort | undefined): void {
    if (!port) return;
    if (shuttingDown || (page !== 'main' && page !== 'panel')) {
      if (!shuttingDown) log('a data port for an unknown page was refused');
      closePort(port);
      return;
    }
    const old = pages.get(page);
    if (old) {
      old.channel.close();
      closePort(old.port);
    }
    const entry = { port, channel: buildChannel(page, port) };
    pages.set(page, entry);
    // A message or a close from a port that a newer one has replaced reaches nothing: its channel is already closed.
    port.on('message', (pe) => {
      if (pages.get(page) === entry) entry.channel.handle(pe.data);
    });
    // The current port closing ends its channel and is forgotten, so a later `init` does not build a channel on a dead port.
    port.on('close', () => {
      if (pages.get(page) === entry) {
        entry.channel.close();
        pages.delete(page);
      }
    });
    port.start();
  }

  function buildChannel(page: DataPage, port: DataPort): DataChannel {
    return new DataChannel({
      send: (reply) => port.postMessage(reply),
      // The window it serves: the shared hubs know the pop-out's subscriptions by ids of their own (data-channel.ts, `PANEL_HUB_OFFSET`).
      page,
      live: live?.hub,
      // The event service, read at each request: built after the channel in a run whose port came before `init`, and gone from the shutdown's stop on.
      get events() {
        return eventsOpen();
      },
      // The account reads a `value-refresh` asks, looked up at each request.
      account: () => eventAccountOpen(),
      // The event ladder's reads: they need no storage and no event service, only the REST client, which each call looks up.
      ladder: ladderReads,
      // The perp reads, read at each request: built after the channel (a simulated run's wait for the fake), and gone from the shutdown on.
      get perps() {
        return perpsOpen();
      },
      perpsReady: () => perpsSettled,
      // The track record's reader, read at each request: none before a good `init` or without a storage (the channel answers its own words then), and none from the
      // shutdown on. A read before the REST client exists returns the snapshots with the outcomes `failed`.
      get trackRecord() {
        return trackRecordOpen();
      },
      // What the settings and the watchlists say about the derived recorder goes to the live module, once `init` was good and until a quit begins; the event views' value
      // settings are given the same set, whatever the live module's own call does.
      onSettings: (settings, notice) => {
        try {
          liveOpen()?.onSettings(settings, notice);
        } finally {
          giveValueSettings(settings);
        }
      },
      onRecorded: (tickers) => liveOpen()?.onRecorded(tickers),
      // The catalog's services (the store and the candle service) are undefined until the storage's writer is up, and the channel answers its
      // own error until then. `status` is a getter: the channel reads its options at each request, so a channel built before the catalog exists
      // (a simulated run's catalog starts when the fake arrives) gets the status stream once it does, without being built again.
      services: () => catalogOpen()?.services(),
      get status() {
        return catalogOpen()?.status;
      },
      // The account view (step 14), read at each request: built after the channel, and gone from the shutdown's stop on.
      get accountView() {
        return accountViewOpen();
      },
      settings: () => files?.settings,
      workspace: () => files?.workspace,
      drawings: () => files?.drawings,
      // The Records section's reads (Kenning's decisions 65 to 67), read at each request: each takes the ledger at the ask (none while it is not ready); the backfill is built once with the ledger,
      // the order reads and the REST client, and none from the shutdown's stop on.
      records: () => recordsReads,
      // The owner's fills in a market, read from the ledger (a read only); undefined while the ledger is not ready. The primary account's fills only.
      fills: (ticker, fromTs) => {
        const l = ledger;
        return l?.isReady() ? readOwnerFills((t, from, limit) => l.marketFills(t, from, limit, PRIMARY_ACCOUNT), ticker, fromTs) : undefined;
      },
      watchlists: () => files?.watchlists,
      followed: () => files?.followed,
      probabilities: () => files?.probabilities,
      // The window's subscription messages (KaDesk's decision 66) go to the live module's private recorder as `page` lines, local only: nothing in a simulated run (as the `rest` lines),
      // nothing before the live module exists, and the recorder refuses a line after it has stopped. A message that can't be recorded harms nothing.
      onPageSubscription: (message) => {
        if (runSynthetic) return;
        try {
          live?.recordPage(JSON.stringify(message));
        } catch {
          // not recorded
        }
      },
      onDrop: (reason) => {
        dropCount += 1;
        if (dropCount <= DROP_LOG_LIMIT) log(`dropped a data-channel message: ${safeText(reason, 80)}`);
      },
      onFailure: (what) => {
        failureCount += 1;
        if (failureCount <= DROP_LOG_LIMIT) log(`data-channel request failed: ${safeText(what, 80)}`);
      },
    });
  }

  let stopHeartbeat: (() => void) | undefined;
  const shutdownCore = createShutdown({
    stopChannel: () => {
      // The account view reads Kalshi and the ledger: it stops first, so no read starts after this.
      stopAccountView();
      // The snapshot tracking listens to the event service and the followed series: it stops ahead of both, so no listing or read starts after this. Its file is
      // flushed in the storage's chain below.
      stopTracking();
      // The event service holds subscriptions on the hub and watches through the account reads: it stops ahead of the hub, and its reads' timers with it.
      stopEventService();
      // The live feed and its hub stop first, in this synchronous step, so the feed's close is ahead of the raw recording's flush (the timed
      // step below). It has its own guard: a throw here must not leave the channel open.
      liveStopSync();
      // The account-records reader writes into the ledger, so it stops here, ahead of the ledger's stop in the timed step.
      stopAccountRecords();
      stopYearEnd();
      stopBackupSchedule();
      stopFillCatchUp();
      stopRecordsBackfill();
      catalogStopSync();
      for (const entry of pages.values()) entry.channel.close();
      if (dropCount > 0) log(`dropped ${dropCount} data messages in all`);
    },
    // The catalog's scheduler stops in the synchronous step above; the live module stops in the steps around this one, and the derived recorder
    // and the catalog's wait in the storage's chain below. The heartbeat's timers are the only thing to end here.
    stopScheduler: () => stopHeartbeat?.(),
    stopStorage: async () => {
      // The recorder writes through the storage, so it stops first and the storage's stop follows only once it is done. This chain does
      // not depend on the owner's files: a storage that was started is stopped whether or not `init` ended well. A recorder that fails
      // to stop must not leave the storage running.
      // The catalog's sync writes through the storage too: after the recorder, a run in flight is waited for (at most 1 s, inside the catalog)
      // before the storage stops.
      // The live module's flush is one more chain, in parallel with the storage's and the files': the raw recording writes its own file, not
      // through the storage. The derived recorder does write through it, so its stop (`stopRecorder`) runs ahead of the storage's.
      const liveChain = liveStop();
      // The ledger's writes are the owner's record: its stop runs in this same timed step (the live module's synchronous stop, in `stopChannel`, came
      // first, so no fill arrives after it), in parallel with the stores' flushes and inside the same bound.
      const ledgerChain = ledgerStop();
      // The snapshots' file is flushed beside the recorder's and the catalog's stops (it writes its own file, not through the storage), and waited for before the
      // storage stops (at most SNAPSHOT_FLUSH_WAIT_MS from the flush's start): a snapshot in flight saves its store row beside its file line, and Kalshi can't give a snapshot back.
      const storageChain = (async () => {
        const snapshots = flushTrackingBounded();
        try {
          await stopRecorder();
        } catch {
          log('the recorder could not be stopped cleanly');
        }
        await catalogStop();
        await snapshots.catch(() => undefined);
        await storage?.stop();
      })();
      const f = files;
      if (!f) {
        await Promise.allSettled([storageChain, liveChain, ledgerChain]);
        return;
      }
      try {
        f.probabilities.stop();
      } catch {
        // the four flushes below must still run
      }
      // Each file's last save finishes; one that is held up (a virus scanner) must not keep the others from finishing. The storage's
      // stop is one more chain in parallel (begun above): one that hangs holds up neither the files nor the answer, because the shutdown's
      // own bound ends the wait.
      await Promise.allSettled([
        f.settings.flush(),
        f.workspace.flush(),
        f.drawings.flush(),
        f.watchlists.flush(),
        f.followed.flush(),
        f.probabilities.flush(),
        storageChain,
        liveChain,
        ledgerChain,
      ]);
    },
  });
  /** The shutdown, begun at once; every call gets the same answer. */
  const shutdown = (): Promise<void> => {
    shuttingDown = true;
    settlePerps();
    try {
      pauseWatch?.stop();
    } catch {
      log('the pause marker could not be stopped');
    }
    try {
      marginFeed?.stop();
    } catch {
      log('perps feed: it could not be stopped');
    }
    return (shutdownPromise ??= shutdownCore());
  };

  control.on('message', (e) => {
    const msg = e.data as MainToCore | null | undefined;
    if (typeof msg !== 'object' || msg === null) return;
    try {
      switch (msg.type) {
        case 'init':
          init(msg);
          break;
        case 'ping':
          toMain({ type: 'pong', id: msg.id });
          break;
        case 'attach-data-port':
          attachDataPort(msg.page, e.ports[0]);
          break;
        case 'keys':
          // Ignored unless `init` succeeded and no shutdown has begun (see the note at `files`). The read key goes on to the live feed and to the account
          // keys; neither the message nor the key is kept or logged here. The account keys never throw, and are given the key even when the feed's call throws.
          if (files !== undefined && !shuttingDown) {
            try {
              live?.setReadKey(msg.read);
            } finally {
              accountKeys?.set({ read: msg.read });
              // The event views' account reads must not let an old key's answer stand under the new one, or none: told once the keys are in place.
              try {
                eventAccountOpen()?.keyChanged();
              } catch {
                log('events: the account reads could not be told the keys changed');
              }
              // The account view's first read may be waiting for the read key: tell it the keys changed (given a key or taken away), once they are in place.
              notifyAccountReady();
              marginFeedKeys();
            }
          }
          break;
        case 'resume':
          // Main sends it when the machine wakes: the feeds reconnect, the margin feed too. The same guards as `keys`; a throw from one leaves the other.
          if (files !== undefined && !shuttingDown) {
            try {
              live?.resume();
            } finally {
              try {
                marginFeed?.resume();
              } catch {
                log('perps feed: it could not resume');
              }
            }
          }
          break;
        case 'shutdown':
          void shutdown()
            .then(() => toMain({ type: 'shutdown-complete' }))
            .catch(() => undefined);
          break;
      }
    } catch {
      log(`a control message failed: ${typeof msg.type === 'string' ? safeText(msg.type, 20) : 'unknown'}`);
    }
  });

  // A core must not outlive the main process that started it: a clean shutdown first, but never for more than the grace.
  watchParent({
    parentPid: deps.parentPid,
    intervalMs: deps.parentWatchMs,
    probe: deps.parentProbe,
    onGone: () => {
      logLocal('the parent process is gone: ending');
      const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
      const grace = new Promise<void>((resolve) => void setTimer(resolve, deps.parentGraceMs ?? 2000));
      void Promise.race([shutdown().catch(() => undefined), grace]).finally(() => deps.exit(0));
    },
  });

  if (deps.heartbeat) stopHeartbeat = startHeartbeat({ report: (detail) => toMain({ type: 'diagnostic', detail }) });

  toMain({ type: 'ready', pid: deps.pid ?? process.pid });
}
