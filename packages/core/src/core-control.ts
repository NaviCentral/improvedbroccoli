/**
 * The core's control channel (docs/desktop.md, "Core supervision" and "Shutting down"): what the core does with the messages
 * main sends it, and how it ends. The outside world (the control port, the parent's pid, `exit`, the timers) comes in as arguments,
 * so this is tested without Electron; `core-main.ts` is the thin entry that hands it the real ones.
 *
 * Wired so far: `init` (the owner's files, the market-data storage when a worker path is given, and the live module), `ping`, `keys` and
 * `resume` (both go to the live module, and only after a good `init`), `kill` and `kill-over` (the core's stopping state, decision 43; below), the data channel, the shutdown, the parent watch and the opt-in
 * heartbeat. The derived recorder (docs/raw-feed.md) is wired from here: the live module is given the storage's api and is told when the
 * storage's writer is up; it is given the settings and the markets flagged Record, once at start (each read is retried with a growing pause
 * until it works, or until a quit begins) and again whenever the page changes them; and its stop runs ahead of the storage's.
 * The catalog side (docs/market-data.md; KaDesk's decisions 16 and 18) is wired here too: the REST client (`rest-wiring.ts`) is built right after the live module
 * starts, and the catalog sync with the candle service (`catalog-wiring.ts`) starts once the storage was started. They give the data channel its services and
 * its status stream and the live hub its market reads, are told when the storage's writer is up, and stop in the shutdown between the recorder and the storage.
 * The status stream's list of recorded markets stays empty until the live module supplies one (a known gap: the module has no accessor for it yet).
 * The keys for orders (docs/order-entry.md; `trading-keys.ts`) and the order client are wired here too (step 4 of KaDesk's decision 21): the `keys` message gives both
 * keys to the account keys, which hold them in memory only, and the order client is built once, after
 * a good `init`, apart from the catalog and the storage, with its own read limiter and its own write queue. Orders are placed only through the gateway (below).
 * The order groups' keepers (`order-group/group-keepers.ts`, one slot per exchange index, Kenning's decision 39; step 8b-i, KaDesk's decisions 30 to 32) are built once, right after the order client, when the client was built: they are
 * given the client, the stopping state's read-only view and `init`'s `groups` and `groupIndexes`, and tell main of a new group (`order-group`) and of a trip (`order-group-tripped`). They hear the
 * private feed's group updates through a listener of its own (not the ledger's), main's `order-group-saved`, and each `keys` message; they stop in the shutdown's
 * synchronous step, ahead of the order writer. Their lines go to main as diagnostics. The gateway asks them for the group a new order carries, by the market's exchange index, and gets none while any slot is tripped.
 * The order gateway (`gateway/gateway.ts`; step 9a, KaDesk's decision 34) is built once in a real run, right after the order reconciler, when the group keeper and the
 * stopping state exist too: it checks, commits and sends every new order. It stops first in the shutdown's synchronous step, so nothing new is sent while the rest stops.
 * In production its orders are live: there is no production-orders switch (decision 41).
 * Its order keys (the client order IDs) are the gateway's own random UUIDs; the test seam `newOrderKey` (step 10c-i, the replay tests) replaces them, and left out it
 * leaves the gateway's own in place. The other test seams are `CoreDeps`' optional builders and starters, each marked "Tests give" there.
 * The never-flip guard (`gateway/flip-guard.ts`; step 9d-iii, KaDesk's decision 45 point 7) is built right after the gateway, in a real run: it is given the gateway's portfolio reads, the
 * order client, the ledger, the gateway's cancel, the same fill floor, the stopping state and the order reconciler's readiness. The private feed's events feed it through the gateway's fill-time listener
 * (looked up at each event, so the listener's registration does not depend on it): a fill, or an order update that shows a fill, calls `afterFill` for its market; a stream start or a missed message on the fill or order channel calls `recheckAll`.
 * Each call is guarded. It stops in the shutdown's synchronous step, just ahead of the gateway.
 * The one-action Close (`gateway/one-action-close.ts`; step 9e-iii, KaDesk's decision 46 point 6) is built right after the never-flip guard, in a real run, from the same pieces the guard
 * and the gateway use: the gateway, the market read, the portfolio's positions and `userDataTimestamp`, the fill floor, Kalshi's resting orders for one market (every page, the trading
 * account), an order read back by client order ID, the store, the live book and its watch, and the core's log. A failed build is one fixed line and leaves everything else standing.
 * It stops in the shutdown's synchronous step, ahead of the guard and the gateway. The ticket service reaches it.
 * The ticket service (`ticket/ticket-service.ts`; ticket-i, KaDesk's decision 47) is built right after the Close, in a real run, from the gateway, the Close, the market read and `feeOf` at the owner's
 * priority, the store, the portfolio's positions, the live book and its watch, the environment, the core's log, and `onOrdersChanged`, which the private feed's fills and order updates feed (with the
 * market's ticker). A failed build is one fixed line and leaves everything else standing. It is handed to the data channel (until the shutdown), and stopped at the start of the shutdown's synchronous step, ahead of the Close.
 * Once it is built and the ledger is ready too (whichever comes last, once a run, never after the shutdown began), the core asks it to look up the orders a past run
 * may have left open or unknown (`lookUpOpen`; step 9d-i, KaDesk's decision 45); the ledger's `ledger: ready` line is what the core waits for. A failure to start that is one fixed line.
 * **A press of the kill switch** (decision 43; docs/stopping.md, "The kill switch"). Main's `kill` (with the press's id) sets the core's stopping state, after a good
 * `init` and even after a shutdown began (the safe direction): the gateway, the never-flip guard, funding and the group keepers read it, and while it is set the
 * gateway refuses every new order, closes included (a `triggered` group is then main's own trigger, no trip). Main's `kill-over` with the newest `kill`'s id clears
 * it, only after a good `init` and before a shutdown; one with another id changes nothing. The state starts clear at every core start: main sends `kill` right
 * after `init` to a core that starts while a press is under way.
 * The kill switch's sweep (`kill-switch/sweep.ts`; step 9d-ii, KaDesk's decision 45 points 5 and 6) is built once in a real run, when the order client, its writer, the ledger,
 * the order tracker and the REST client all exist. Each `kill` asks it for a sweep that begins after that `kill`: one begins now unless one is under way, and a
 * sweep that ends done answers main `kill-swept` with the newest id only when it began after the newest `kill` (`sweepFor`); otherwise a fresh one begins.
 * Each `kill` also asks the perps side for its own sweep of the app's resting perps orders (decision 52's 143a, `pressSweep`), and `kill-swept` goes only
 * once both have ended for the newest `kill` (`eventSweptFor`, `perpsSweptFor`), once per `kill`; with no perps side, the perps part counts as done.
 * No order is committed while stopping, so a sweep begun after the press finds every order placed before it. A `kill` that comes before the sweep is built is
 * swept at its build. A simulated run places nothing, so it answers `kill-swept` at once. The state clearing halts the sweep (`halt()`). It is stopped in the
 * shutdown's synchronous step. The owner's quit waits for it: a `shutdown` with `reason: 'user'` that begins while stopping with a sweep under way nudges the sweep
 * (an armed retry runs now) and waits for its round, at most `QUIT_WAIT_MS`, before that synchronous step stops the gateway and the order writer, and says so if
 * the sweep is still going. A session end, a message with no reason and the parent-gone path don't wait (their graces are too short), and a second `shutdown` with
 * `reason: 'session-end'` ends the wait at once. Its `groupIds` are the order groups main holds (`init`'s, those the keepers reported, and every slot's saved group).
 * The hourly account-records reader (settlements, deposits, withdrawals and credits into the trade ledger; step 6b) is built once, when the ledger and the REST client
 * both exist (whether or not the market-data storage started), signing with the read key the account keys hold; it stops in the shutdown's synchronous step, ahead of the ledger's stop.
 * The ledger's daily backup schedule (step 6c) is built with the ledger, needing nothing else, and stops beside the reader, ahead of the ledger's stop.
 * So is the order tracker (step 7b), which writes the private feed's order updates into the committed orders. The order reconciler (step 7b-ii)
 * is built in a real run once the ledger, the tracker, the order client and the REST client all exist: it checks the day's orders against Kalshi
 * (again at each start of the private feed's order stream and each message it missed) and adds the orders the store lacks; it stops beside the
 * tracker. A simulated run has none (the simulated Kalshi has no orders to read).
 * The fill catch-up (`ledger/fill-catchup.ts`; step 10a-i, KaDesk's decision 48) is built and started right before the order reconciler (the same build points, in a real run only), once
 * the ledger and the order client exist: it reads Kalshi's fills over REST into the ledger, from the last good round less an overlap (the first round 30 s after the start, then hourly). The private
 * feed's listener asks it to check again (`recheck`) at each start of the fill channel's stream and each missed message on that channel or on none; the reconciler keeps its own
 * `user_orders` cases. It is built once (a build that throws is one fixed line and the core goes on), a simulated run has none, and it stops in the shutdown's synchronous step beside
 * the reconciler, and when the listener cannot be registered.
 * The order path's REST answers are recorded (step 10b, KaDesk's decision 48 point 6 and KaDesk's decision 8 point 8; `kalshi/rest-recorder.ts`): the order client's fetch is wrapped outermost in a real run, with
 * `recordingFetch` (outside the clock's `measuring`, so the offset is measured as before), and the REST client is given `recordRest` (it records its own order-path reads: positions, balance, the
 * portfolio's timestamp). A simulated run records nothing, from either client (the simulated Kalshi's exchanges are not Kalshi's). Each line (method, path, request body, status, response text; never a header) goes to `live.recordRest`, which writes it to the private raw file, local only (KaDesk's decision 17).
 * The live module is looked up at each line, as it may be built after the clients; before it exists, or when it could not start, a line is dropped without a throw.
 * The window's subscription messages (KaDesk's decision 66) are told to `live.recordPage` by every data channel's `onPageSubscription`, as the JSON text of the message the channel took in; the private recorder writes it as a `page` line (nothing in a simulated run).
 * The event service (the grid's live events, `events/event-live.ts`) is built right after the live module, from its hub, the owner's probabilities, the account's reads
 * (`value/account-reads.ts`: the portfolio value and an open event's positions, read with the read key at the background priority, asked at every read), the value settings
 * (`ValueSettingsHolder`, given every settings set `init`'s read and the data channel's loads and saves bring) and the pricing's reads through the REST client (looked up at each call).
 * The data channel reads it, and the account reads for a `value-refresh`, at each request. The `keys` message tells the account reads the key changed. A failure to build it is one fixed
 * line and the channel then answers "live data is not available". It stops in the shutdown's synchronous step ahead of the hub, with the account reads' timers.
 * The event ladder's reads (`events/ladder-reads.ts`: an event's probability history, and a series' open and upcoming events for the series panel) are built once, with the core (they hold no timers), and given to the data channel:
 * each goes to Kalshi through the REST client, looked up at each call, at the interactive priority (the owner is looking at the panel; the order path's own reads go ahead of it). Before the client
 * exists a read rejects with a fixed line and the channel answers its own words ("the request failed"). A cancel or the channel's close stops a read: its signal goes to the client, which cuts the request in flight and does not retry.
 * The track record (docs/track-record.md, "Wiring it into the core"): the snapshot tracking (`track/snapshot-wiring.ts`) is started once a run, after a good `init`
 * and before a shutdown, when the storage's writer has first reported ready and the event service exists (whichever comes last). It is given the pricing's reads and
 * the series listing through the REST client (looked up at each call, always at the background priority), the event service's resolutions and its open events, the
 * store's snapshot methods through the storage's api, a `SnapshotFile` in the environment's market-data folder (`marketDataDir`, the store's own, never the shared
 * folder), the followed series store and the core's log (fixed phrases and
 * counts). A build that throws is one fixed line and is not tried again. It stops in the shutdown's synchronous step, ahead of the event service it listens to; the
 * storage's chain then flushes it and waits for its file's queue before the storage stops. The data channel's `track-record` is answered by the reader
 * (`track/track-record-reader.ts`), given to every channel while the storage exists: the store's `snapshotsForSeries` through the storage's api, and the outcomes
 * through the REST client, looked up at each call (before it exists the outcomes read fails, and the snapshots still go out). Its line about unreadable rows names
 * no series here.
 */
import { CAPS_LIFT_MS } from '@improvedbroccoli/protocol';
import type { AppSettings, CoreToMain, CoreToUi, Environment, MainToCore, PerpsSubaccountView } from '@improvedbroccoli/protocol';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { startCatalog, type CatalogWiring } from './catalog-wiring';
import { DataChannel } from './data-channel';
import { EventLive } from './events/event-live';
import { createLadderReads } from './events/ladder-reads';
import { createSharedErrorAlarm, type SharedErrorAlarm } from './gateway/error-alarm';
import { createFlipGuard, type FlipGuard } from './gateway/flip-guard';
import { createFunding, type Funding } from './funding/funding';
import { FundingStore } from './funding/funding-store';
import { readFundingLimits } from './funding/limits';
import { createShardCash } from './funding/shard-cash';
import { createTransferClient } from './funding/transfer-client';
import { createGateway, ORDER_PAGE_LIMIT, type Gateway } from './gateway/gateway';
import { createOneActionClose, type OneActionClose } from './gateway/one-action-close';
import { createAccountView, type AccountViewService } from './account/account-view';
import { createTicketService, type TicketService } from './ticket/ticket-service';
import { createStoppingState, stoppingView, type StoppingState, type StoppingView } from './gateway/stopping-state';
import { createSweep, QUIT_WAIT_MS, type Sweep } from './kill-switch/sweep';
import { createGroupKeepers, ORDER_GROUP_EXCHANGE_INDEXES, type GroupKeepers } from './order-group/group-keepers';
import { createStartUpCheck } from './order-group/closed-trips';
import { startHeartbeat } from './heartbeat';
import { AccountRecords } from './ledger/account-records';
import { LedgerBackups } from './ledger/ledger-backup';
import { OrderTracker } from './ledger/order-tracker';
import { feeOfMarket, type MarketFee } from './ledger/order-fee';
import { OrderReconciler } from './ledger/order-reconciler';
import { FillCatchUp, type FillCatchUpOptions, type FillCatchUpStats } from './ledger/fill-catchup';
import type { OrderStepInput } from './ledger/types';
import { LedgerService } from './ledger/ledger-service';
import { YearEnd } from './ledger/year-end';
import { ledgerFile, type LedgerWorkerLike } from './ledger/types';
import type { KalshiPublicClient, ReadAuth } from './kalshi/client';
import { createRecordsBackfill, type RecordsBackfill } from './ledger/backfill';
import { createBackfillDeps } from './ledger/backfill-deps';
import { CANCEL_COST, createOrderClient, type FillReader, type KalshiOrder, type OrderAmender, type OrderClient, type OrderFetch, type OrderGroupAdmin } from './kalshi/orders';
import { BASIC_WRITE_TOKENS_PER_SECOND, createPriorityWriter, type PriorityWriter } from './kalshi/priority-writer';
import { Priority, TokenBucket } from './kalshi/rate-limiter';
import type { SyntheticKalshi } from './kalshi/synthetic';
import { safeText } from './kalshi/sanitize';
import { startLive, type LiveWiring, type PrivateEvent } from './live-wiring';
import { createPauseWatch, type PauseWatch } from './pause-watch';
import { createAuditWriter, type AuditWriter } from './ledger/audit-writer';
import type { AuditInput } from './ledger/types';
import type { PrivateOrderUpdate } from './live/private-messages';
import { watchParent } from './parent-watch';
import {
  createKalshiRest,
  createPerpsRest,
  orderTransport,
  ORDER_READ_TOKENS_PER_SECOND,
  PERPS_ORDER_READ_TOKENS_PER_SECOND,
  PERPS_WRITE_TOKENS_PER_SECOND,
} from './rest-wiring';
import { createMarginAccount, type MarginAccount, type PerpBalance } from './kalshi/margin-account';
import { createMarginClient, type MarginClient } from './kalshi/margin-client';
import { createMarginOrderClient } from './kalshi/orders-margin';
import { createPerpsAccountCheck, type PerpsAccountCheck } from './perps/account-check';
import { createPerpsReads } from './perps/reads';
import { createPerpsSide, type PerpsSide } from './perps/side';
import { createPerpsSubaccountTransfer, MAX_SUBACCOUNT_MICRO, type PerpsSubaccountTransfer } from './perps/subaccount-transfer';
import { createMarginPrivateFeed, type MarginPrivateFeed } from './live/private-margin-feed';
import { createPerpService, type PerpService } from './perp-service';
import { ClockOffset, measuring } from './kalshi/clock-offset';
import { recordingFetch, type RestLine } from './kalshi/rest-recorder';
import { bundledResolutions, type Resolutions } from './pricing/resolutions';
import { retryDelayMs, ValueSettingsHolder } from './settings-apply';
import { SettingsStore } from './settings-store';
import { WorkspaceStore } from './workspace-store';
import { readOwnerFills } from './ledger/owner-fills';
import { createRecordsReads } from './ledger/records-requests';
import { createShutdown } from './shutdown';
import { startStorage, type StorageHandle } from './storage-wiring';
import { marketDataDir } from './storage/store';
import { FollowedSeriesStore } from './track/followed-series-store';
import { SnapshotFile } from './track/snapshot-file';
import { startSnapshotTracking, type SnapshotClient } from './track/snapshot-wiring';
import { createTrackRecordReader } from './track/track-record-reader';
import { createAccountKeys, type AccountKeys } from './trading-keys';
import { balanceFigures, createAccountReads, type AccountReads } from './value/account-reads';
import { createOwnerProbabilities, type OwnerProbabilities } from './value/owner-probabilities';
import { WatchlistStore } from './watchlist-store';

/**
 * The perps subaccount's view (decision 50, step 5f-1): the app's perps subaccount, asked once, and one fresh balance read. `balance` is the subaccount's
 * `accountEquity`, 0 when the list leaves it out (a new subaccount may not be listed until it is funded), and null with no subaccount; `primaryBalance` is
 * subaccount 0's, null when the list leaves it out; `cap` is decision 30's $100. A read that fails, or a list that names either subaccount twice, rejects.
 */
export async function readPerpsSubaccountView(readBalance: () => Promise<PerpBalance>, subaccount: number | undefined): Promise<PerpsSubaccountView> {
  const b = await readBalance();
  const equityOf = (n: number): number | undefined => {
    const found = b.subaccounts.filter((s) => s.subaccount === n);
    if (found.length > 1) throw new Error('a subaccount is listed twice');
    return found[0]?.accountEquity;
  };
  const primary = equityOf(0);
  return {
    subaccount: subaccount ?? null,
    balance: subaccount === undefined ? null : (equityOf(subaccount) ?? 0),
    primaryBalance: primary ?? null,
    cap: MAX_SUBACCOUNT_MICRO,
  };
}

/** Kalshi's time of a fill or an order update is trusted within this of the PC's clock; further off, the PC's now stands (step 9b-ii). */
export const FILL_TIME_TRUST_MS = 60_000;
/** After a stream start, a missed message or a change of the private feed's state, Kalshi's portfolio must be this far past the PC's now (step 9b-ii). */
export const FEED_GAP_FLOOR_MS = 5_000;
/** The private feed's delivered fills are kept for this many of the newest order IDs (`feedFillsFor`). */
const FEED_FILLS_KEPT = 500;

/** The account view reads the trading account's resting orders over at most this many pages (step 14). More pages than that: not whole. */
const ACCOUNT_RESTING_PAGES = 10;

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

/** The one-action Close reads one market's resting orders over at most this many pages, and reads an order back over at most the second (step 9e-iii). More pages than that: not whole. */
const RESTING_ORDER_PAGES = 5;
const READ_BACK_ORDER_PAGES = 3;

/**
 * One account's orders in one market (`subaccount`, the trading account the caller read once), page by page (step 9e-iii): the resting ones (`resting`), or all of them, newest first as Kalshi lists them. An order a page repeats counts
 * once. With `clientOrderId` it stops at the first order with that client order ID and gives just it, even from a page with orders that didn't parse (or none, when the pages end without it).
 * Undefined when the list can't be read whole (a read that failed or threw, an order that didn't parse, a cursor that repeats, more pages than allowed): never a guess. For a read-back, a page
 * with orders that didn't parse counts only when it holds the order sought; otherwise the read is undefined, never "not found". Never throws.
 */
async function readMarketOrders(
  client: Pick<OrderClient, 'getOrders'>,
  ticker: string,
  resting: boolean,
  maxPages: number,
  subaccount: number,
  clientOrderId?: string,
): Promise<KalshiOrder[] | undefined> {
  try {
    const out: KalshiOrder[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor = '';
    for (let page = 0; page < maxPages; page++) {
      const read = await client.getOrders({
        ticker,
        ...(resting ? { status: 'resting' as const } : {}),
        subaccount,
        limit: ORDER_PAGE_LIMIT,
        ...(cursor === '' ? {} : { cursor }),
      });
      if (typeof read !== 'object' || read === null || read.kind !== 'ok' || !Array.isArray(read.orders)) return undefined;
      // The resting list must be whole, so any order that didn't parse ends it. A read-back can use a page with unparsed orders only if the order sought is on it.
      if (read.skipped > 0 && clientOrderId === undefined) return undefined;
      for (const order of read.orders) {
        if (typeof order !== 'object' || order === null) return undefined;
        if (clientOrderId !== undefined) {
          if (order.clientOrderId === clientOrderId) return [order];
          continue;
        }
        if (typeof order.orderId === 'string') {
          if (ids.has(order.orderId)) continue;
          ids.add(order.orderId);
        }
        out.push(order);
      }
      if (read.skipped > 0) return undefined; // a read-back's page with unparsed orders that doesn't hold the order sought: unreadable, not "not found"
      if (typeof read.cursor !== 'string') return undefined;
      if (read.cursor === '') return clientOrderId === undefined ? out : [];
      if (cursors.has(read.cursor)) return undefined; // it would page for ever
      cursors.add(read.cursor);
      cursor = read.cursor;
    }
    return undefined; // more pages than allowed
  } catch {
    return undefined;
  }
}

/** The part of the trade ledger's service the core uses (a test gives a stand-in through `startLedger`). */
export type LedgerServiceLike = Pick<
  LedgerService,
  | 'begin'
  | 'addAudit'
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
  | 'addOrderStep'
  | 'orderKeyFor'
  | 'getOrder'
  | 'commitOrder'
  | 'openOrders'
  | 'endedOrdersSince'
  | 'dayCost'
  | 'latestLocalDate'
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

/** What the order tracker is given (docs/order-entry.md; step 7b), and the part of it the core uses (a test gives a stand-in through `startOrderTracker`). */
export interface OrderTrackerOptions {
  ledger: LedgerServiceLike;
  log: (line: string) => void;
  /** Told of a step for an order the store doesn't hold (the reconciler adds it). */
  onNotCommitted?: (step: OrderStepInput) => void;
  /** Told when a step is dropped (the reconciler checks the day again). */
  onDropped?: () => void;
}
export interface OrderTrackerLike {
  onPrivate(e: PrivateEvent): void;
  record(steps: readonly OrderStepInput[]): void;
  /** The steps not yet written. */
  pending(): number;
  /** Whether a step for this order key is still waiting to be written (the gateway waits before acting on the order's state). */
  holds(orderKey: string): boolean;
  stop(): void;
}

/** What the order reconciler is given (docs/order-entry.md; step 7b-ii), and the part of it the core uses (a test gives a stand-in through `startOrderReconciler`). */
export interface OrderReconcilerOptions {
  ledger: LedgerServiceLike;
  orders: OrderClient;
  steps: OrderTrackerLike;
  feeOf: (ticker: string) => Promise<MarketFee | undefined>;
  /** Whether the private feed is live now. */
  feedLive: () => boolean;
  log: (line: string) => void;
}
export interface OrderReconcilerLike {
  start(): void;
  stop(): void;
  /** A step for an order the store doesn't hold (from the tracker). */
  onLacked(step: OrderStepInput): void;
  /** The private feed's order update, after the tracker has it: a held order that grew is re-priced (KaDesk's decision 28). */
  onUpdate(update: PrivateOrderUpdate): void;
  /** The order stream started again or missed a message: the day's orders are checked again. */
  recheck(): void;
  /** The day's orders are known (order-reconciler.ts): the gateway (step 9) may count the day's cost. */
  ready(): boolean;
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
  /** The wall clock in ms and the monotonic clock in ms, which shard funding's timings read (tests inject them). Default `Date.now` and `performance.now`. */
  nowMs?: () => number;
  monotonicMs?: () => number;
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
   * Tests give a stand-in for the order tracker (default: the real one, `ledger/order-tracker.ts`). Built once, right after the ledger, whenever the ledger
   * exists; it hears the private feed's order updates through the same listener as the fills.
   */
  startOrderTracker?: (o: OrderTrackerOptions) => OrderTrackerLike;
  /**
   * Tests give a stand-in for the order reconciler (default: the real one, `ledger/order-reconciler.ts`). Built once the ledger, the order tracker, the order
   * client and the REST client all exist.
   */
  startOrderReconciler?: (o: OrderReconcilerOptions) => OrderReconcilerLike;
  /**
   * Tests give a stand-in for the fill catch-up (default: the real one, `ledger/fill-catchup.ts`; step 10a-i, KaDesk's decision 48). Built once, in a real run only, once the
   * ledger and the order client exist (right before the order reconciler's build), and started.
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
  /**
   * Tests give a stand-in for the margin (perps) order client's builder (default: the real one, `kalshi/orders-margin.ts`; step 5e-2, decision 46), so no test sends to
   * Kalshi. Built once, in a real run only, right after the margin feed, with the perps side.
   */
  createMarginOrderClient?: typeof createMarginOrderClient;
  /** Tests give a stand-in for the perps reads (default: the real ones, `perps/reads.ts`). Built once, right after the margin order client. */
  createPerpsReads?: typeof createPerpsReads;
  /** Tests give a stand-in for the perps side (default: the real one, `perps/side.ts`; step 5e-2, decision 46). Built once, in a real run only, right after the perps reads. */
  createPerpsSide?: typeof createPerpsSide;
  /**
   * Tests give a stand-in for the perps cash move (default: the real one, `perps/subaccount-transfer.ts`; decision 50, step 5f-1), so no test sends to Kalshi.
   * Built once, in a real run only, with the perps side.
   */
  createPerpsSubaccountTransfer?: typeof createPerpsSubaccountTransfer;
  /** Tests give a stand-in for the catalog's start (default: the real one, `catalog-wiring.ts`). */
  startCatalog?: typeof startCatalog;
  /** Tests give stand-ins for the order client's builder and its writer (defaults: the real ones, in `kalshi/`). */
  createOrderClient?: typeof createOrderClient;
  createPriorityWriter?: typeof createPriorityWriter;
  /** Tests give a stand-in for the order groups' keepers, one per exchange index (default: the real one, `order-group/group-keepers.ts`). Built once, right after the order client. */
  createGroupKeepers?: typeof createGroupKeepers;
  /** The exchange indexes the keepers hold a group for (Kenning's decision 39); absent, the default list. The replay harness gives its own. */
  orderGroupIndexes?: readonly number[];
  /** Tests give a stand-in for the ticket service (default: the real one, `ticket/ticket-service.ts`; ticket-i, KaDesk's decision 47). Built once, right after the one-action Close, in a real run. */
  createTicketService?: typeof createTicketService;
  /** Tests give a stand-in for the account view (default: the real one, `account/account-view.ts`; step 14). Built once, right after the ticket service, in a real run. */
  createAccountView?: typeof createAccountView;
  /** Tests give a stand-in for the never-flip guard (default: the real one, `gateway/flip-guard.ts`; step 9d-iii, KaDesk's decision 45 point 7). Built once, right after the gateway, in a real run. */
  createFlipGuard?: typeof createFlipGuard;
  /** Tests give a stand-in for the one-action Close (default: the real one, `gateway/one-action-close.ts`; step 9e-iii, KaDesk's decision 46 point 6). Built once, right after the never-flip guard, in a real run. */
  createOneActionClose?: typeof createOneActionClose;
  /** Tests give a stand-in for the kill switch's sweep (default: the real one, `kill-switch/sweep.ts`; step 9d-ii, KaDesk's decision 45 point 5). Built once, in a real run. */
  createSweep?: typeof createSweep;
  /** Tests give a stand-in for the order gateway (default: the real one, `gateway/gateway.ts`). Built once, right after the order reconciler. */
  createGateway?: typeof createGateway;
  /** Tests give a stand-in for the shard funding (default: the real one, `funding/funding.ts`; Kenning's decision 42). Built once, in a real run with a data folder, just before the gateway. */
  createFunding?: typeof createFunding;
  /**
   * Test seam (step 10c-i, the replay tests): draws the gateway's order keys (the client order IDs), so a replay knows them in advance. Given, it goes to the
   * gateway as its `newOrderKey`; not given, the gateway gets none and draws its own (a random UUID).
   */
  newOrderKey?: () => string;
  /**
   * Given a read-only view of the core's stopping state once, after a good `init` (decision 43): tests take it to see what `kill` and `kill-over` did. The view
   * has no `set`: only this module changes the state.
   */
  onStoppingState?: (state: StoppingView) => void;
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
  watchlists: WatchlistStore;
  followed: FollowedSeriesStore;
  probabilities: OwnerProbabilities;
}

/** How many dropped messages, and how many failed requests, are logged one by one; the dropped ones are counted at shutdown. */
const DROP_LOG_LIMIT = 10;

/** How long the shutdown waits for the snapshots' flush, from its start, before the storage stops without it (inside the shutdown's own 4 s bound). */
const SNAPSHOT_FLUSH_WAIT_MS = 2000;
/** The most groups the core remembers reporting to main for the sweep's list (main holds one or two; the re-arm check takes at most 100 in all). */
const REPORTED_GROUPS_MAX = 50;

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
  // (the data channel's stores now, the keys, the feed and the orders later) must check `files` itself.
  let initDecided = false;
  let shuttingDown = false;
  // The gateway's order lookup (step 9d-i) has been asked for: it starts once a run.
  let lookUpStarted = false;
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
  // The ledger's lines (fixed phrases starting `ledger: `) go to main. A ledger that could not be built leaves `ledger` undefined and the core goes on; the
  // order gateway (step 9) must refuse every order while the ledger is not there or not ready (`ledger?.isReady()`), as the ledger is the owner's record.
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
  // The order tracker (step 7b): built right after the ledger, and stopped with the reader, ahead of the ledger's stop.
  let orderTracker: OrderTrackerLike | undefined;
  let orderTrackerStopped = false;
  // The order reconciler (step 7b-ii): built once its four parts exist, stopped with the tracker. The REST client it prices orders with is kept here.
  let orderReconciler: OrderReconcilerLike | undefined;
  let orderReconcilerStopped = false;
  // The fill catch-up (step 10a-i, KaDesk's decision 48): built once (`fillCatchUpBuilt` is set before the build, so a build that throws is not tried again), stopped beside the reconciler.
  let fillCatchUp: { start(): void; recheck(): void; stop(): void; stats(): FillCatchUpStats } | undefined;
  let fillCatchUpBuilt = false;
  let fillCatchUpStopped = false;
  // The start-up check (Kenning's decision 62), built with the fill catch-up; the shard funding reads whether it has settled (none built: never).
  let startUpCheck: { settled(): boolean } | undefined;
  // The records backfill (the records phase's step 2): built once beside the fill catch-up, in a real run only; it reads only when the owner starts it, and stops with the catch-up.
  let recordsBackfill: RecordsBackfill | undefined;
  let recordsBackfillBuilt = false;
  // The Records section's requests' reads (Kenning's decisions 65 to 67): the ledger and the backfill are looked up at each ask.
  const recordsReads = createRecordsReads({ ledger: () => ledger, backfill: () => recordsBackfill });
  let restForOrders: KalshiPublicClient | undefined;
  // The perp reads (the chart phase; read-only): their own REST client and bucket, built once after a good `init`, gone from the shutdown on.
  let perpService: PerpService | undefined;
  const perpsOpen = (): PerpService | undefined => (shuttingDown ? undefined : perpService);
  // The perps account check (the perps phase's step 2, decision 32): built with the perp reads, on their client; it reads at each keys message.
  let perpsAccountCheck: PerpsAccountCheck | undefined;
  // The margin private feed (the perps phase's step 3): the account's perps fills, orders and order groups. Real runs only (the simulated Kalshi has no
  // margin feed). Until the perps order path reads them, it logs fixed phrases only: its state, and that a fill or an order update came.
  let marginFeed: MarginPrivateFeed | undefined;
  /** Gives the margin feed the read key held now (none: it stops and waits). Never throws. */
  const marginFeedKeys = (): void => {
    try {
      marginFeed?.setKey(accountKeys?.read() ?? null);
    } catch {
      log('perps feed: the read key could not be given to it');
    }
  };
  // The error alarm both gateways share (decision 44's 82a, decision 46): made in a good `init`, given to the event gateway and the perps side.
  let errorAlarm: SharedErrorAlarm | undefined;
  // `init`'s margin group, as received (the perps side judges them; the owner's 96a).
  let runMarginGroup: unknown;
  let runMarginGroupUnknown: unknown;
  // The perps side (step 5e-2, decision 46): a real run only, built once with the margin order client, its own writer and the perps reads; stopped once.
  let perpsSide: PerpsSide | undefined;
  let perpsSideStopped = false;
  let perpsWriter: PriorityWriter | undefined;
  let perpsWriterStopped = false;
  // The perps cash move and the perps subaccount's view (decision 50, step 5f-1): a real run only, built once with the perps side; closed from the shutdown on.
  let perpsTransfer: PerpsSubaccountTransfer | undefined;
  let perpsSubaccountView: (() => Promise<PerpsSubaccountView>) | undefined;
  /** Hands the perps side one event, unless it is stopped or not built. The side never throws; a throw here is one fixed line. */
  const toPerpsSide = (fn: (side: PerpsSide) => void, line: string): void => {
    const side = perpsSide;
    if (side === undefined || perpsSideStopped) return;
    try {
      fn(side);
    } catch {
      tellMain(line);
    }
  };
  // The margin parser's warnings are fixed phrases (a record and a field, never a value): the first few are logged, the rest only counted.
  let perpWarnings = 0;
  const perpWarning = (line: string): void => {
    perpWarnings += 1;
    if (perpWarnings <= DROP_LOG_LIMIT) log(`perps: ${safeText(line, 120)}`);
  };
  // The event ladder's reads, given to every data channel: the REST client is looked up at each call (as the event service's reads do), and until it exists a read rejects with a fixed line (the
  // channel answers "the request failed"; nothing Kalshi said is in it). Interactive priority: the owner is looking at the panel, behind the order path's tier. No timers, so no stop: the channel's
  // close (`stopChannel`) aborts what is in flight.
  const ladderReads = createLadderReads(
    {
      eventsWithMarkets: (q, priority, signal) => {
        const rest = restForOrders;
        return rest ? rest.eventsWithMarkets(q, priority, signal) : Promise.reject(new Error('the Kalshi client is not chosen yet'));
      },
      eventCandles: (seriesTicker, eventTicker, q, priority, signal) => {
        const rest = restForOrders;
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
      const rest = restForOrders;
      return rest ? rest.eventWithMarkets(eventTicker, Priority.Background) : noKalshiYet();
    },
    series: (seriesTicker) => {
      const rest = restForOrders;
      return rest ? rest.series(seriesTicker, Priority.Background) : noKalshiYet();
    },
    seriesFeeChanges: (q) => {
      const rest = restForOrders;
      return rest ? rest.seriesFeeChanges(q, Priority.Background) : noKalshiYet();
    },
    eventFeeChanges: (q) => {
      const rest = restForOrders;
      return rest ? rest.eventFeeChanges(q, Priority.Background) : noKalshiPages();
    },
    eventsWithMarkets: (q) => {
      const rest = restForOrders;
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
        const rest = restForOrders;
        return rest ? rest.markets(q, priority) : noKalshiPages();
      },
      historicalMarkets: (q, priority) => {
        const rest = restForOrders;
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
  let dataChannel: DataChannel | undefined;
  let dataPort: DataPort | undefined;
  let dropCount = 0;
  let failureCount = 0;
  // A press of the kill switch under way, as main last said it (decision 43): built clear by a good `init`, set by `kill` and cleared by `kill-over`. The order
  // gateway refuses every new order while it is set. The STOPPING chip reads main's own press, which holds when the core is hung or dead; the core only
  // reports, as lines in main's terminal, what it has applied.
  let stoppingState: StoppingState | undefined;
  // The newest `kill`'s id, and its count in this run (`killSeq`); `sweepFor` is the count a sweep under way, or the last one, began for (see the header).
  let killId: number | undefined;
  let killSeq = 0;
  let sweepFor = 0;
  // The newest `kill` count the event sweep, and the perps side's sweep, have ended for, and the one `kill-swept` answered (decision 52's 143a).
  let eventSweptFor = 0;
  let perpsSweptFor = 0;
  let answeredFor = 0;
  /**
   * The audit log's writer (step 9c-iii, KaDesk's decision 43 point 6): built with the ledger, stopped with the order tracker. Rows that come before it
   * exists (main's, sent at the core's `ready`) wait here, up to `AUDIT_EARLY_MAX`, and go to it once it is built.
   */
  let auditWriter: AuditWriter | undefined;
  let auditWriterStopped = false;
  const auditEarly: AuditInput[] = [];
  let auditEarlyDropSaid = false;
  let auditLateSaid = false;
  const AUDIT_EARLY_MAX = 100;
  /** One row for the audit log. Never throws. A row that comes after the writer stopped is not written; the first is said to main, once. */
  const audit = (row: AuditInput): void => {
    try {
      if (auditWriterStopped) {
        if (!auditLateSaid) {
          auditLateSaid = true;
          tellMain('ledger: audit rows came after the shutdown began and were not written');
        }
        return;
      }
      if (auditWriter !== undefined) {
        auditWriter.add(row);
        return;
      }
      if (auditEarly.length < AUDIT_EARLY_MAX) {
        auditEarly.push(row);
      } else if (!auditEarlyDropSaid) {
        auditEarlyDropSaid = true;
        log('audit rows came before the ledger was up and were dropped');
      }
    } catch {
      log('an audit row could not be queued');
    }
  };
  /** The pause marker's watch (step 9c-iii, KaDesk's decision 43 point 5): built with the REST client, stopped at the shutdown. */
  let pauseWatch: PauseWatch | undefined;
  /** A status read starting on the gateway's path: its sequence for the pause marker (undefined without a watch). Never throws. */
  const pauseReadBegins = (): number | undefined => {
    try {
      return pauseWatch?.begin();
    } catch {
      return undefined;
    }
  };
  /** That read's answer (undefined: it failed) handed to the pause marker. Never throws: the marker is display only. */
  const pauseReadAnswered = (status: Parameters<PauseWatch['observe']>[0], seq: number | undefined): void => {
    if (seq === undefined) return;
    try {
      pauseWatch?.observe(status, seq);
    } catch {
      // the marker is display only: an order's read is never touched by it
    }
  };
  /** The trading lock as main last told it (step 9c-iii); undefined until told, which counts as locked. */
  let tradingLocked: boolean | undefined;
  /** The caps' lift (KaDesk's decision 59 points 5 to 7) as main last told it: when it ends, in Unix ms; null while the caps hold. Never saved: a run starts with the caps on. */
  let capsLiftedUntilMs: number | null = null;
  /** When the caps' lift ends, or null while the caps hold (and once the time has come: the lift ends by itself, whatever main has said). Read fresh by each consumer. */
  const capsLiftedUntil = (): number | null => {
    const until = capsLiftedUntilMs;
    return until !== null && Date.now() < until ? until : null;
  };
  /** The timer that ends the lift at its time (KaDesk's decision 59 point 6), so Kalshi's group limit is lowered even if main's own `until: null` is late or lost. At most one. */
  let capsTimer: ReturnType<typeof setTimeout> | undefined;
  /** Stops the lift's timer, if one is armed. Never throws. */
  const clearCapsTimer = (): void => {
    if (capsTimer === undefined) return;
    clearTimeout(capsTimer);
    capsTimer = undefined;
  };
  /** Arms the lift's timer for `until`, replacing any earlier one; at its time the caps are restored and the keeper is told. The wait never keeps the core's process alive. */
  const armCapsTimer = (until: number): void => {
    clearCapsTimer();
    const timer = setTimeout(
      () => {
        if (capsTimer !== timer) return;
        capsTimer = undefined;
        capsLiftedUntilMs = null;
        tellMain('caps: restored (expired)');
        capsChanged();
      },
      Math.max(0, until - Date.now()),
    );
    (timer as { unref?: () => void }).unref?.();
    capsTimer = timer;
  };
  // The keys for orders (the read key and the trading key, memory only), made by a good `init` for the run's environment. The order client reads
  // them through functions, at each call, so a key that changes or is removed is the one the next call uses.
  let accountKeys: AccountKeys | undefined;
  // The order client and its write queue: built once, after a good `init`, on their own (not through the catalog or the storage). The writer is stopped by the shutdown.
  // Held with the group admin calls (trigger, reset, delete), which nothing in the core uses yet: everything else gets it as `OrderClient`.
  // It also carries the fill reads (`FillReader`, step 10a), which only the fill catch-up is given, and the amend (`OrderAmender`, fluffyfiesta's decision 29 point 1),
  // which only the gateway is given, for a move.
  let orders: (OrderClient & OrderGroupAdmin & FillReader & OrderAmender) | undefined;
  let orderWriter: PriorityWriter | undefined;
  let orderWriterStopped = false;
  // The order groups' keepers (step 8b-i), one slot per exchange index (Kenning's decision 39): built once, right after the order client, and only when the client was built.
  // The gateway asks them for the group a new order carries, by the market's index. `runGroups` is `init`'s `groups`, as received (the keepers check it).
  let groupKeeper: GroupKeepers | undefined;
  let groupKeeperStopped = false;
  // The order gateway (step 9a): built once in a real run, right after the order reconciler; stopped first in the shutdown's synchronous step.
  let gateway: Gateway | undefined;
  let gatewayStopped = false;
  // The shard funding (Kenning's decision 42): built once in a real run with a data folder, just before the gateway; it gets the gateway's own stops and reads (`buildFunding`),
  // starts once the ledger is ready and the read key is held, hears the fills, and stops in the shutdown's synchronous step right after the gateway. Its journal is
  // flushed in the shutdown's timed step. `orderSend` is what the order client sends through (a real run's), which the transfer client shares.
  let funding: Funding | undefined;
  let fundingStore: FundingStore | undefined;
  let fundingStarted = false;
  let fundingStopped = false;
  let orderSend: { baseUrl: string; fetch: OrderFetch; readLimiter: TokenBucket } | undefined;
  // The never-flip guard (step 9d-iii, KaDesk's decision 45 point 7): built once, right after the gateway, in a real run; fed by the private feed's fills and order
  // updates (looked up at each event: the listener is registered before it exists); stopped in the shutdown's synchronous step, with the gateway.
  let flipGuard: FlipGuard | undefined;
  let flipGuardStopped = false;
  // The one-action Close (step 9e-iii, KaDesk's decision 46 point 6): built once, right after the never-flip guard, in a real run; stopped in the shutdown's synchronous
  // step, ahead of the guard and the gateway. The ticket service is given it.
  let oneClose: OneActionClose | undefined;
  let oneCloseStopped = false;
  // The minimal ticket's service (ticket-i, KaDesk's decision 47): built once, right after the one-action Close, in a real run; handed to the data channel (until it is stopped);
  // stopped in the shutdown's synchronous step, ahead of the Close. It hears the private feed's fills and order updates through `ordersChangedListeners`.
  let ticket: TicketService | undefined;
  let ticketStopped = false;
  const ordersChangedListeners = new Set<(ticker: string | undefined) => void>();
  // The account-wide panel's view (step 14): built once, right after the ticket service, from the same pieces; handed to the data channel (until it is stopped);
  // stopped with the ticket. It hears the same `ordersChangedListeners`.
  let accountView: AccountViewService | undefined;
  let accountViewStopped = false;
  // The view's `onReady` listeners: told when the ledger says it is ready (again) and after each `keys` message, so its first read waits for both.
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
  // The kill switch's sweep (step 9d-ii): built once in a real run, once its parts exist; begun for each `kill` (and at its build while stopping);
  // stopped in the shutdown's synchronous step, after the quit's wait. `sweepUnlisten` removes its stopping-state listener.
  let sweep: Sweep | undefined;
  let sweepStopped = false;
  let sweepUnlisten: (() => void) | undefined;
  let shutdownPromise: Promise<void> | undefined;
  // The wall clock and the monotonic clock in ms (tests inject them through `nowMs` and `monotonicMs`).
  const wallMs = (): number => (deps.nowMs ?? Date.now)();
  const monoMs = (): number => (deps.monotonicMs ?? (() => performance.now()))();
  let runGroups: unknown;
  // `init`'s `groupIndexes` (each held ID's exchange index), as received: the keepers judge it (Kenning's decision 39).
  let runGroupIndexes: unknown;
  // The groups the keepers have reported to main in this run, oldest first (the newest `REPORTED_GROUPS_MAX`): with `runGroups` and every slot's saved
  // group, the order groups main holds, which the sweep counts as improvedbroccoli's (step 9d-ii fixes, C4).
  let reportedGroups: string[] = [];
  // What `init` decided.
  let runEnvironment: Environment | undefined;
  let runSynthetic = true;
  // The latest fill the private feed delivered this run (Kalshi's time), for the gateway's check that the portfolio has caught up (step 9b-ii,
  // KaDesk's decision 36 point 3); and whether the listener that keeps it is registered (without it the gateway can't know, and refuses).
  let lastFillMs: number | undefined;
  // What the private feed has delivered per Kalshi order ID this run, in 0.01-contract units (the newest `FEED_FILLS_KEPT` orders): the sum of its fills (each
  // trade ID once) and the largest fill count its order updates showed. The take's end waits for it (`feedFillsFor`). Filled by `listenForFillTimes`, after the floor is raised.
  const feedFilled = new Map<string, { fills: number; trades: Set<string>; ordered: number }>();
  // improvedbroccoli's offset from Kalshi's clock, measured from the `Date` header of both REST clients' answers in a real run (step 9c-i).
  const kalshiClock = new ClockOffset();
  // Main signs its own requests (the kill switch's triggers and resets, the key setup) with Kalshi's time too: it is told the offset when it is
  // first measured and whenever it moves by a quarter of a second (step 9c-i, KaDesk's decision 40 point 2).
  kalshiClock.onMove((offsetMs) => toMain({ type: 'clock-offset', offsetMs: Math.round(offsetMs) }));
  // The netting setting the gateway last read, to say it when it is first read and whenever it changes (docs/order-entry.md, check 6).
  let nettingSaid: boolean | undefined;
  let fillTimesHeard = false;
  // The live module's simulated Kalshi, asked for once and shared by the catalog side and the order client (a simulated run only).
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
    const stopping = createStoppingState(false);
    runEnvironment = msg.environment;
    runSynthetic = msg.synthetic;
    runGroups = msg.groups;
    runGroupIndexes = msg.groupIndexes;
    runDataDir = msg.dataDir;
    // The margin group main holds, and whether it could read its file (96a): kept as received, for the perps side to judge.
    runMarginGroup = msg.marginGroup;
    runMarginGroupUnknown = msg.marginGroupUnknown;
    // One error alarm for both gateways (decision 46): its on and off lines go to main's terminal, as the gateway's own did.
    errorAlarm = createSharedErrorAlarm({ now: () => performance.now(), log: (line) => tellMain(line) });
    // The key holder's lines (fixed phrases) go to main's terminal, as the kill switch's do.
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
          // Both feeds sign their connection with Kalshi's time (step 9c-i): the PC's until the offset is measured, and always in a simulated run.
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
        // The order group's keeper hears the feed's group updates through a listener of its own: it does not depend on the ledger.
        listenForGroups(live);
        // The gateway's latest fill, through a listener of its own too.
        listenForFillTimes(live);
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
      startPerpsSide(live, msg.environment, msg.synthetic, stopping);
      // A page's port that came before `init` has a channel built without the hub (a channel takes the hub once, when it is built, to hear
      // the feed's state), so it is built again now, on the same port.
      if (dataPort && live) {
        dataChannel?.close();
        dataChannel = buildChannel(dataPort);
      }
      stoppingState = stopping;
      try {
        deps.onStoppingState?.(stoppingView(stopping)); // read-only: only this module may set the state
      } catch {
        log('the stopping state could not be handed on');
      }
      log(`init: ${msg.environment}`);
      // The order client, last: after everything that can fail the `init` (so a failed `init` builds none), and with no dependence on the storage
      // or the catalog (never throws).
      startOrdersSide(live, msg.environment, msg.synthetic);
    } catch {
      files = undefined;
      // A backstop: the live module starts after the last step that can throw, but if it had started, it stops too: the synchronous step,
      // then the timed one (each runs once; the shutdown shares them).
      stopSweep();
      stopTicket();
      stopOneClose();
      stopFlipGuard();
      stopGateway();
      stopPerpsSide();
      stopPerpsWriter();
      stopGroupKeeper();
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
      stopReconciler();
      stopTracker();
      stopAuditWriter();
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
    const said = line.startsWith('ledger: ') ? line : `ledger: ${line}`;
    tellMain(said);
    // The ledger says it is ready (or ready again) once its worker is up: the order lookup waits for that (step 9d-i), and starts at most once a run.
    if (said === 'ledger: ready' || said === 'ledger: ready again') {
      startLookUp();
      startFunding();
      notifyAccountReady();
    }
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

  /** Builds the order tracker once, with the ledger. A failure is one fixed line to main and the core goes on. Never throws. */
  function startTracker(target: LedgerServiceLike): void {
    if (orderTracker !== undefined || shuttingDown) return;
    try {
      orderTracker = (deps.startOrderTracker ?? ((o: OrderTrackerOptions) => new OrderTracker(o)))({
        ledger: target,
        log: ledgerLog,
        onNotCommitted: (step) => {
          if (step.orderId !== undefined) orderReconciler?.onLacked(step);
        },
        onDropped: () => orderReconciler?.recheck(),
      });
    } catch {
      tellMain('ledger: the order tracker could not be started');
    }
  }

  /**
   * Builds and begins the fill catch-up once, in a real run only, when the ledger and the order client exist (called right before the reconciler's build, at
   * both places it is built). A build or start that throws is one fixed line to main and the core goes on; it is not tried again. Never throws.
   */
  function startFillCatchUp(): void {
    if (fillCatchUpBuilt || shuttingDown || runSynthetic) return;
    const target = ledger;
    const client = orders;
    if (target === undefined || client === undefined) return;
    fillCatchUpBuilt = true;
    // The start-up check (Kenning's decision 62): the fills the ledger held before this run's first round, read now, and the run's start, so the
    // first round's fills that arrived while improvedbroccoli was closed are told apart from those it already had or heard live.
    let runStartMs = Date.now();
    try {
      runStartMs = kalshiClock.kalshiNow() ?? runStartMs;
    } catch {
      // the PC's clock stands
    }
    const startUp = createStartUpCheck({
      ledger: target,
      runStartMs,
      indexes: deps.orderGroupIndexes ?? ORDER_GROUP_EXCHANGE_INDEXES,
      tripWhileClosed: (exchangeIndex) => {
        // A slot that took the trip tells main itself. When none did (no slot for that index, or its slot threw), the core tells main, so main runs a press and the funding stops.
        if (groupKeeper?.tripWhileClosed) {
          if (groupKeeper.tripWhileClosed(exchangeIndex) !== true) toMain({ type: 'order-group-tripped', why: 'while-closed' });
        } else toMain({ type: 'order-group-tripped', why: 'while-closed' });
      },
      clean: () => {
        // A trip seen live in the run's first seconds, or a press under way, keeps the groups as they are: the press's own resets cover them.
        if (groupKeeper?.isTripped() !== false || stoppingState?.isStopping() !== false) return;
        toMain({ type: 'order-groups-clean' });
      },
      log: (line) => tellMain(line),
    });
    startUpCheck = startUp;
    try {
      const built = (deps.startFillCatchUp ?? ((o: FillCatchUpOptions) => new FillCatchUp(o)))({
        ledger: target,
        fills: client,
        log: ledgerLog,
        // The start-up check (Kenning's decision 62): its snapshot once the ledger is ready, before the first round records; then the check.
        beforeFirstRound: () => startUp.beforeFirstRound(),
        onFirstRound: (fills) => startUp.onFirstRound(fills),
        // Kalshi's time by the core's clock offset (step 9c-i); undefined before the offset is measured, when the catch-up uses the PC's clock and does not store its mark.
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
   * Builds the records backfill once, in a real run only, when the ledger, the order client (its fill reads) and the REST client exist (called beside the fill catch-up's
   * build). It is not started: it reads only when the owner asks (`records-backfill` `start`). A build that throws is one fixed line to main and the core goes on. Never throws.
   */
  function startRecordsBackfill(): void {
    if (recordsBackfillBuilt || shuttingDown || runSynthetic) return;
    const target = ledger;
    const fills: FillReader | undefined = orders;
    const rest = restForOrders;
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

  /** Each order group's state for the status line (Kenning's decision 62), sent at every change; main keeps the latest. Never throws. */
  function sendGroupStatus(): void {
    try {
      const shards = groupKeeper?.statuses?.();
      if (shards !== undefined) toMain({ type: 'order-group-status', status: { shards } });
    } catch {
      // the status line keeps its last word; the next change sends again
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

  /** Builds and begins the order reconciler once its four parts exist, in a real run only. A failure is one fixed line to main and the core goes on. Never throws. */
  function startReconciler(): void {
    if (orderReconciler !== undefined || shuttingDown || runSynthetic) return;
    const target = ledger;
    const tracker = orderTracker;
    // The reconciler gets the narrow type: it never holds the group admin calls.
    const client: OrderClient | undefined = orders;
    const rest = restForOrders;
    if (target === undefined || tracker === undefined || client === undefined || rest === undefined) return;
    try {
      const built = (deps.startOrderReconciler ?? ((o: OrderReconcilerOptions) => new OrderReconciler(o)))({
        ledger: target,
        orders: client,
        steps: tracker,
        feeOf: (ticker) => feeOfMarket(rest, ticker),
        feedLive: () => live?.privateLive() === true,
        log: ledgerLog,
      });
      orderReconciler = built;
      built.start();
    } catch {
      tellMain('ledger: the order check could not be started');
      stopReconciler();
      return;
    }
    startGateway();
  }

  /**
   * Builds the order gateway once (step 9a; gateway/gateway.ts), in a real run only, right after the order reconciler (so the ledger, the tracker,
   * the order client and the REST client exist), when the group keeper and the stopping state exist too. A failure is one fixed line to main and the
   * core goes on with no gateway: no order can then be placed. Never throws.
   */
  function startGateway(): void {
    if (gateway !== undefined || shuttingDown || runSynthetic) return;
    const target = ledger;
    const tracker = orderTracker;
    const client: OrderClient | undefined = orders;
    // The same client's amend and order read, for a move (fluffyfiesta's decision 29 point 1).
    const amender: (OrderAmender & Pick<OrderClient, 'getOrder'>) | undefined = orders;
    const rest = restForOrders;
    const keeper = groupKeeper;
    const stopState = stoppingState;
    const reconciler = orderReconciler;
    const environment = runEnvironment;
    if (target === undefined || tracker === undefined || client === undefined || rest === undefined) return;
    if (keeper === undefined || stopState === undefined || reconciler === undefined || environment === undefined) return;
    // The portfolio of the account each caller names (the trading account it read once), signed with the read key at each read (a read with none
    // rejects, and the gateway refuses); the never-flip guard and the Close read it too (the ticket has its own, at a lower priority).
    const portfolio = {
      positions: async (eventTicker: string, subaccount: number) => {
        const auth = accountKeys?.read();
        if (auth === undefined) throw new Error('no read key');
        return rest.positions(auth, { eventTicker, subaccount }, Priority.Orders);
      },
      userDataTimestamp: async () => {
        const auth = accountKeys?.read();
        if (auth === undefined) throw new Error('no read key');
        return rest.userDataTimestamp(auth, Priority.Orders);
      },
    };
    // The fill floor: the gateway's, and the never-flip guard's. Throws while the fills aren't heard.
    const fillFloor = (): number | undefined => {
      if (!fillTimesHeard) throw new Error('the fills are not heard');
      return lastFillMs;
    };
    // The shard funding (Kenning's decision 42), in a real run with a data folder: built before the gateway, which asks it about cash. Its own failure leaves the gateway as it was before funding.
    const fund = buildFunding({ rest, client, ledger: target, keeper, stopState, fillFloor });
    funding = fund;
    try {
      const built = (deps.createGateway ?? createGateway)({
        environment,
        synthetic: runSynthetic,
        orders: client,
        ...(amender === undefined ? {} : { amender }),
        stopping: stoppingView(stopState),
        // The audit log (step 9c-iii): each intent and each cancel, with its outcome.
        audit,
        // The trading lock (step 9c-iii): set until main has told the core otherwise (fail closed).
        tradingLocked: () => tradingLocked !== false,
        // The keepers, with the one question the gateway asks before it reads the market: is there any group at all (Kenning's decision 39). While any index's group is
        // tripped (or the keepers can't say), no index's group is handed out: a trip on one index stops new orders on every index at once, as the one keeper's did.
        groups: {
          orderGroupId: (exchangeIndex: number) => {
            try {
              return keeper.isTripped() ? undefined : keeper.orderGroupId(exchangeIndex);
            } catch {
              return undefined;
            }
          },
          hasGroup: () => keeper.orderGroupIds().length > 0,
          onOrderRefused: (orderGroupId: string, code: string) => keeper.onOrderRefused(orderGroupId, code),
          isTripped: () => keeper.isTripped(),
        },
        // A trading key held for cancels only places no order (the cancels-only contract, 2026-11-23): the gateway asks the keys' own answer.
        ordersAllowed: () => accountKeys?.ordersAllowed() === true,
        // The caps' 24-hour lift (KaDesk's decision 59 points 5 to 7): the caps hold until main has told the core otherwise, and again once the lift's time has come.
        capsLifted: () => capsLiftedUntil() !== null,
        ledger: target,
        steps: tracker,
        ordersChecked: () => reconciler.ready(),
        // The trading account (KaDesk's decision 57), asked by the gateway once per order: undefined (no subaccount from main in production) refuses the order.
        account: () => accountKeys?.account(),
        privateLive: () => live?.privateLive() === true,
        // The live-feed guard's freshness and the market's book (step 9c-ii, KaDesk's decision 41), read from the live side at each check.
        privateSilentMs: () => live?.privateSilentMs(),
        book: (ticker) => live?.bookForOrders(ticker),
        market: (ticker) => rest.market(ticker, Priority.Orders),
        feeOf: (ticker) => feeOfMarket(rest, ticker, Date.now, Priority.Orders),
        portfolio,
        // Checks 5 to 7 (step 9c-i): the exchange status, the netting setting and the clock, read fresh at each order.
        exchangeStatus: async () => {
          // Each read the gateway makes also tells the pause marker, so a pause shows at once after an order meets it. The marker's part runs
          // in a guard of its own, outside the read's: the read answers or rejects exactly as before, whatever the marker does.
          const seq = pauseReadBegins();
          let status: Awaited<ReturnType<typeof rest.exchangeStatus>>;
          try {
            status = await rest.exchangeStatus(Priority.Orders);
          } catch (err) {
            pauseReadAnswered(undefined, seq);
            throw err;
          }
          pauseReadAnswered(status, seq);
          return status;
        },
        netting: async (subaccount: number) => {
          const auth = accountKeys?.read();
          if (auth === undefined) throw new Error('no read key');
          const own = (await rest.nettingConfigs(auth, Priority.Orders)).filter((c) => c.subaccount === subaccount);
          // Said when first read and whenever it changes: off only when the trading account has entries and none is on (the gateway judges each
          // market's shard; no entry counts as on).
          const off = own.length > 0 && own.every((c) => !c.enabled);
          if (nettingSaid !== !off) {
            nettingSaid = !off;
            tellMain(off ? 'gateway: netting is off for the trading account' : 'gateway: netting is on for the trading account on a shard, or not listed: no order goes in an event it holds no position in there');
          }
          return own.map((c) => ({ exchangeIndex: c.exchangeIndex, enabled: c.enabled }));
        },
        clock: kalshiClock,
        lastFillMs: fillFloor,
        // The error alarm the perps side shares (decision 46): 5 failed order requests within 60 s, in either market, stop new orders in both.
        ...(errorAlarm === undefined ? {} : { alarm: errorAlarm }),
        log: (line) => tellMain(line),
        // The test seam for the order keys (step 10c-i); left out when not given, so the gateway draws its own.
        ...(deps.newOrderKey === undefined ? {} : { newOrderKey: deps.newOrderKey }),
        ...(fund === undefined ? {} : { funding: fund }),
      });
      gateway = built;
      // Step 9d-iii (KaDesk's decision 45 point 7): the never-flip guard, right after the gateway. Its own failure leaves the gateway as it is.
      try {
        flipGuard = (deps.createFlipGuard ?? createFlipGuard)({
          portfolio,
          // The trading account, asked at each check (KaDesk's decision 57): undefined checks nothing.
          account: () => accountKeys?.account(),
          orders: client,
          ledger: target,
          cancel: (orderKey) => built.cancel(orderKey),
          // Undefined before any fill is heard: nothing to wait for (the guard asks only after a fill, a start or a reconnect).
          lastFillMs: () => fillFloor() ?? 0,
          // Fails closed: with no stopping state the guard counts a press as under way.
          stopping: () => stoppingState?.isStopping() !== false,
          ordersChecked: () => reconciler.ready(),
          log: (line) => tellMain(line),
        });
      } catch {
        flipGuard = undefined;
        tellMain('gateway: the never-flip guard could not be started');
      }
      // Step 9e-iii (KaDesk's decision 46 point 6): the one-action Close, right after the guard, from the same pieces. Its own failure leaves everything else standing.
      try {
        oneClose = (deps.createOneActionClose ?? createOneActionClose)({
          gateway: built,
          market: (ticker) => rest.market(ticker, Priority.Orders),
          positions: portfolio.positions,
          userDataTimestamp: portfolio.userDataTimestamp,
          // The gateway's own fill floor: it throws while the fills aren't heard (the Close fails closed on that), and is undefined before any fill.
          lastFillMs: fillFloor,
          // The trading account, read by the Close once per action (KaDesk's decision 57) and passed to each read; undefined refuses the action.
          account: () => accountKeys?.account(),
          restingOrders: (ticker, subaccount) => readMarketOrders(client, ticker, true, RESTING_ORDER_PAGES, subaccount),
          readOrder: async (ticker, clientOrderId, subaccount) => (await readMarketOrders(client, ticker, false, READ_BACK_ORDER_PAGES, subaccount, clientOrderId))?.[0],
          ledger: target,
          book: (ticker) => live?.bookForOrders(ticker),
          watchBook: (ticker) => live?.watchBook(ticker) ?? ((): void => {}),
          log: (line) => tellMain(line),
        });
      } catch {
        oneClose = undefined;
        tellMain('gateway: the one-action Close could not be started');
      }
      // Ticket-i (KaDesk's decision 47): the ticket service, right after the Close, from the same pieces. Without a Close there is no ticket. Its own failure leaves everything else standing.
      try {
        const close = oneClose;
        if (close === undefined) throw new Error('no Close');
        ticket = (deps.createTicketService ?? createTicketService)({
          gateway: built,
          oneClose: close,
          // The take's read-back (Kenning's decision 46), the Close's own: one order by its client order ID.
          readOrder: async (ticker, clientOrderId, subaccount) => (await readMarketOrders(client, ticker, false, READ_BACK_ORDER_PAGES, subaccount, clientOrderId))?.[0],
          // The tracker the gateway and the feed write through: the take's read-back ends its order in the store at once (Kenning's decision 46).
          steps: tracker,
          // A filled or partly filled take's end is recorded only once the private feed has delivered its fills (the floor already covers them).
          feedFills: feedFillsFor,
          // The owner's interactive priority, behind the order path's own reads: the ticket's previews (every 2 s while it is open) and its state
          // (positions every 5 s) are display reads that gate no order (its place goes through the gateway, whose own reads stay at the order path's
          // tier), so the 12 open tickets the page may hold (10 event tabs and the Account tab, with one to spare) must not take the whole read
          // budget from the panels.
          market: (ticker) => rest.market(ticker, Priority.Interactive),
          feeOf: (ticker) => feeOfMarket(rest, ticker, Date.now, Priority.Interactive),
          ledger: target,
          // The same account and read key as the portfolio's, asked at each read (rejecting without a key), but at the interactive priority.
          positions: async (eventTicker: string, subaccount: number) => {
            const auth = accountKeys?.read();
            if (auth === undefined) throw new Error('no read key');
            return rest.positions(auth, { eventTicker, subaccount }, Priority.Interactive);
          },
          // The trading account, asked at each use (KaDesk's decision 57): the position read and the store's open orders shown are its own.
          account: () => accountKeys?.account(),
          book: (ticker) => live?.bookForOrders(ticker),
          watchBook: (ticker) => live?.watchBook(ticker) ?? ((): void => {}),
          // The caps' lift, read fresh at each preview (KaDesk's decision 59): when it ends, or null while the caps hold.
          capsLiftedUntil,
          // The private feed's fills and order updates (`feedTicket`), registered here and removed by the service's release.
          onOrdersChanged: (listener) => {
            ordersChangedListeners.add(listener);
            return () => {
              ordersChangedListeners.delete(listener);
            };
          },
          log: (line) => tellMain(line),
        });
      } catch {
        ticket = undefined;
        tellMain('gateway: the ticket could not be started');
      }
      // Step 14: the account view, right after the ticket, from the same pieces (it reads, never places). Its own failure leaves everything else standing.
      try {
        accountView = (deps.createAccountView ?? createAccountView)({
          ledger: target,
          // The trading account, read at each read (KaDesk's decision 57): undefined shows no lists.
          account: () => accountKeys?.account(),
          // The panel's positions read runs every 10 s whatever the user does: background priority, so the ticket's own reads go first.
          positions: async (account) => {
            const auth = accountKeys?.read();
            if (auth === undefined) throw new Error('no read key');
            return rest.positionsAll(auth, account, Priority.Background);
          },
          restingOrders: (account) => readAccountResting(client, account),
          // What is ready now, asked at each use: the ledger as the gateway judges it, and the read key present.
          ready: () => {
            let ledgerReady = false;
            try {
              ledgerReady = target.isReady() === true;
            } catch {
              ledgerReady = false;
            }
            return { ledger: ledgerReady, readKey: accountKeys?.read() !== undefined };
          },
          // Told when the ledger is ready (again) and after the keys change; the release takes the listener out.
          onReady: (listener) => {
            accountReadyListeners.add(listener);
            return () => {
              accountReadyListeners.delete(listener);
            };
          },
          onOrdersChanged: (listener) => {
            const wrapped = (): void => listener();
            ordersChangedListeners.add(wrapped);
            return () => {
              ordersChangedListeners.delete(wrapped);
            };
          },
          // The figures' cash and portfolio value: the event views' balance read (`eventAccount`, built after this, so asked at each use), good reads
          // no older than the read interval and a minute (the owner's choice, 2026-11-24). While the view is subscribed it holds the balance reads
          // itself, so the figures stay current with no event tab open; one built later is held as soon as it exists (`holdAccountBalance`).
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
          log: (line) => tellMain(line),
          // The funding line (Kenning's decision 42): its status at each read, and a fresh read whenever it may have changed. None in a simulated run.
          ...(fund === undefined ? {} : { funding: () => fund.status(), onFundingChanged: (listener: () => void) => fund.onChange(listener) }),
        });
      } catch {
        accountView = undefined;
        tellMain('gateway: the account view could not be started');
      }
      // Step 9d-i: the gateway looks up the orders this run may have left open or unknown (KaDesk's decision 45), once the ledger is ready too: now if it
      // already is, otherwise when the ledger says it is (`ledgerLog`). It never throws.
      startLookUp();
      startFunding();
    } catch {
      gateway = undefined;
      // No gateway asks the funding anything, so it moves no cash: stopped, and never started later.
      stopFunding();
      funding = undefined;
      tellMain('gateway: the order gateway could not be started');
    }
  }

  /** The shard cash's two read tiers as the REST client's priorities. */
  function fundingPriority(priority: 'orders' | 'background'): Priority {
    return priority === 'background' ? Priority.Background : Priority.Orders;
  }

  /**
   * Builds the shard funding (Kenning's decision 42; funding/funding.ts) from the gateway's own sources: its stops (a press, the trading lock, tripped groups) and its
   * reads (the fees, the fill floor, the resting orders and the ledger's open orders). A real run with a data folder only; a simulated run gets none. The money key is
   * asked at each use (`accountKeys.moneyKey()`): keys that come later, or go, change what funding does, not whether it exists. A failure is one fixed line to main and the
   * gateway goes on without funding. Never throws.
   */
  function buildFunding(o: {
    rest: KalshiPublicClient;
    client: OrderClient;
    ledger: LedgerServiceLike;
    keeper: GroupKeepers;
    stopState: StoppingState;
    fillFloor: () => number | undefined;
  }): Funding | undefined {
    const keys = accountKeys;
    const send = orderSend;
    const environment = runEnvironment;
    const dataDir = runDataDir;
    if (runSynthetic || keys === undefined || send === undefined || environment === undefined || dataDir === undefined) return undefined;
    try {
      const { rest, client, ledger: target, keeper, stopState, fillFloor } = o;
      const store = new FundingStore({ dir: path.join(dataDir, 'funding'), log: tellMain });
      const built = (deps.createFunding ?? createFunding)({
        client: createTransferClient({
          environment,
          synthetic: false,
          baseUrl: send.baseUrl,
          fetch: send.fetch,
          moneyKey: () => keys.moneyKey(),
          readKey: () => keys.read(),
          readLimiter: send.readLimiter,
          now: () => kalshiClock.signNow(),
          log: tellMain,
        }),
        store,
        cash: createShardCash({
          // The order path's reads go at its own priority; the floor's and the funding line's at the background one (the cash module says which each read is).
          balance: async (shard, priority) => {
            const auth = keys.read();
            if (auth === undefined) throw new Error('no read key');
            return (await rest.shardBalance(auth, shard, fundingPriority(priority))).balance;
          },
          // Every resting order of the primary account, all pages; undefined when the list isn't whole (the gateway's rule). The order client's reads
          // have no priority of their own, so the one asked for changes nothing here.
          restingOrders: async () => {
            try {
              return await readAccountResting(client, 0);
            } catch {
              return undefined;
            }
          },
          openOrders: () => target.openOrders(),
          // The move journal's cash on its way out of a shard (a move sent, or complete moments ago), read at each call.
          pendingOutMicro: (shard) => store.pendingOutMicro(shard, Date.now()),
          feeOf: (ticker, priority) => feeOfMarket(rest, ticker, Date.now, fundingPriority(priority)),
          lastFillMs: fillFloor,
          now: () => Date.now(),
          // Once the core is shutting down a read cut off by it must not say the cash can't be read.
          log: (line) => {
            if (!shuttingDown) tellMain(line);
          },
        }),
        limits: readFundingLimits(process.env, tellMain),
        // The floors are none while the caps are lifted (Kenning's decision 61): the lift read fresh at each use, as the gateway's.
        capsLifted: () => capsLiftedUntil() !== null,
        canMove: () => keys.canMove(),
        account: () => keys.account(),
        stopping: () => stopState.isStopping(),
        locked: () => tradingLocked !== false,
        // The start-up check (Kenning's decision 62) not yet settled: a group may have tripped while improvedbroccoli was closed (fluffyfiesta's decision 27 point 1).
        // Undone, the check never settles and no cash moves this run; funding names the wait 'start-up-check' (fluffyfiesta's decision 28 point 6).
        startUpSettled: () => startUpCheck?.settled() === true,
        // The keeper's own trip, as the gateway's look at the groups; funding reads anything but a plain false as tripped.
        groupTripped: () => keeper.isTripped(),
        shuttingDown: () => shuttingDown,
        exchangeStatus: () => rest.exchangeStatus(Priority.Orders),
        now: wallMs,
        monoNow: monoMs,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
        sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
        newId: () => randomUUID(),
        log: tellMain,
      });
      fundingStore = store;
      return built;
    } catch {
      tellMain('funding: could not be set up');
      return undefined;
    }
  }

  /** Tells the shard funding one of the core's own stops changed (a press, the trading lock, a tripped group): its floor checks now. Never throws. */
  function fundingStopsChanged(): void {
    try {
      funding?.onStopsChanged();
    } catch {
      // the funding never throws; its floor checks at its next turn anyway
    }
  }

  /** Starts the shard funding once: the ledger is ready and the read key is held (whichever comes last), never after a shutdown began. A failure is one fixed line. Never throws. */
  function startFunding(): void {
    const target = funding;
    if (target === undefined || fundingStarted || shuttingDown) return;
    let ready = false;
    try {
      ready = ledger?.isReady() === true && accountKeys?.read() !== undefined;
    } catch {
      ready = false;
    }
    if (!ready) return;
    fundingStarted = true;
    try {
      target.start();
    } catch {
      tellMain('funding: could not be started');
    }
  }

  /** Stops the shard funding, synchronously and once. Never throws. */
  function stopFunding(): void {
    if (fundingStopped) return;
    fundingStopped = true;
    try {
      funding?.stop();
    } catch {
      log('the funding could not be stopped cleanly');
    }
  }

  /**
   * Step 9d-i: asks the gateway to look up the orders a past run may have left open or unknown, once a run, at the later of two moments: the gateway
   * is built and the ledger is ready (the lookup's first read is of the ledger's open orders). Called at each of the two; does nothing until both
   * hold, never again after the first start, never once a shutdown has begun. The gateway's lookup never throws or rejects; the guard here is belt and
   * braces, and a failure is one fixed line. Never throws.
   */
  function startLookUp(): void {
    if (lookUpStarted || shuttingDown) return;
    const target = gateway;
    const store = ledger;
    if (target === undefined || store === undefined) return;
    let ready = false;
    try {
      ready = store.isReady() === true;
    } catch {
      ready = false;
    }
    if (!ready) return;
    lookUpStarted = true;
    try {
      void Promise.resolve(target.lookUpOpen()).catch(() => tellMain('gateway: the order lookup could not be started'));
    } catch {
      tellMain('gateway: the order lookup could not be started');
    }
  }

  /** Stops the ticket service (and the account view with it), synchronously and once, ahead of the Close it places through: no request starts after it. Never throws. */
  function stopTicket(): void {
    if (ticketStopped) return;
    ticketStopped = true;
    try {
      ticket?.stop();
    } catch {
      log('the ticket could not be stopped cleanly');
    }
    ordersChangedListeners.clear();
    // The account view (step 14) only reads and stops with the ticket, so no read starts after this; its own guard and its own failure line.
    stopAccountView();
  }

  /** Stops the account view, synchronously and once. Never throws. */
  function stopAccountView(): void {
    if (accountViewStopped) return;
    accountViewStopped = true;
    accountReadyListeners.clear();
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

  /** The ticket service while it may be used: undefined before it is built, once it failed to build and from the shutdown's stop on. */
  function ticketOpen(): TicketService | undefined {
    return ticketStopped || shuttingDown ? undefined : ticket;
  }

  /**
   * Feeds the ticket (ticket-i, KaDesk's decision 47) one event of the private feed (called from the fill-time listener): a fill, or an order update, tells the service's
   * listeners, with the market's ticker when the event has one. Each call is guarded: a throw never escapes. Nothing after the service is stopped.
   */
  function feedTicket(e: PrivateEvent): void {
    try {
      if (ticketStopped) return;
      let ticker: string | undefined;
      if (e.kind === 'fill') ticker = e.fill.ticker;
      else if (e.kind === 'order') ticker = e.order.ticker;
      else return;
      const told = typeof ticker === 'string' && ticker.length > 0 ? ticker : undefined;
      for (const listener of [...ordersChangedListeners]) {
        try {
          listener(told);
        } catch {
          // the service never throws; a listener that does harms no one else
        }
      }
    } catch {
      // the next event, or the service's own poll, reads again
    }
  }

  /** Stops the one-action Close, synchronously and once: no close starts after it (it places through the gateway, so it stops ahead of it). Never throws. */
  function stopOneClose(): void {
    if (oneCloseStopped) return;
    oneCloseStopped = true;
    try {
      oneClose?.stop();
    } catch {
      log('the one-action Close could not be stopped cleanly');
    }
  }

  /** Stops the never-flip guard, synchronously and once: no check or cancel starts after it. Never throws. */
  function stopFlipGuard(): void {
    if (flipGuardStopped) return;
    flipGuardStopped = true;
    try {
      flipGuard?.stop();
    } catch {
      log('the never-flip guard could not be stopped cleanly');
    }
  }

  /**
   * Feeds the never-flip guard (step 9d-iii, KaDesk's decision 45 point 7) one event of the private feed (called from the fill-time listener, which also hears
   * every fill): a fill, or an order update that shows a fill, in a market calls `afterFill`; a stream start or a missed message on the fill or order
   * channel calls `recheckAll`. The guard is looked up at each event (it is built later, with the gateway) and the call is guarded: a throw never escapes.
   */
  function feedFlipGuard(e: PrivateEvent): void {
    try {
      const guard = flipGuard;
      if (guard === undefined || flipGuardStopped) return;
      if (e.kind === 'fill') guard.afterFill(e.fill.ticker);
      else if (e.kind === 'order') {
        if (e.order.fillCount > 0) guard.afterFill(e.order.ticker);
      } else if (e.kind === 'stream-start') {
        if (e.channel === 'fill' || e.channel === 'user_orders') guard.recheckAll();
      } else if (e.kind === 'missed') {
        // A message missed on no known channel might have been a fill (as for the order reconciler), so it counts too.
        if (e.channel === 'fill' || e.channel === 'user_orders' || e.channel === undefined) guard.recheckAll();
      }
    } catch {
      // the guard never throws; the next fill or reconnect checks again
    }
  }

  /** Stops the order gateway, synchronously and once: no new order from now on. Never throws. */
  function stopGateway(): void {
    if (gatewayStopped) return;
    const target = gateway;
    if (target === undefined) return;
    gatewayStopped = true;
    try {
      target.stop();
    } catch {
      log('the order gateway could not be stopped cleanly');
    }
  }

  /** The perps side while it may be used: undefined before it is built (and always in a simulated run), once it failed to build, once it is stopped, and from the shutdown on. */
  function perpsSideOpen(): PerpsSide | undefined {
    return perpsSideStopped || shuttingDown ? undefined : perpsSide;
  }

  /** Stops the perps side, synchronously and once (step 5e-2): no perps order from now on, and none is built after. Never throws. */
  function stopPerpsSide(): void {
    if (perpsSideStopped) return;
    perpsSideStopped = true;
    const target = perpsSide;
    if (target === undefined) return;
    try {
      target.stop();
    } catch {
      log('perps: the perps side could not be stopped cleanly');
    }
  }

  /** Stops the perps order client's write queue, once, after the side. Never throws. */
  function stopPerpsWriter(): void {
    if (perpsWriterStopped) return;
    perpsWriterStopped = true;
    try {
      perpsWriter?.stop();
    } catch {
      log('perps: the perps order writer could not be stopped cleanly');
    }
  }

  /**
   * Builds the kill switch's sweep once (step 9d-ii, KaDesk's decision 45 point 5; kill-switch/sweep.ts), in a real run only, once the order client, its writer, the
   * ledger, the order tracker, the REST client and the stopping state all exist (called wherever one of them may come last). It is begun for each `kill`
   * (`sweepForKill`), and now if a press is under way already. A failure is one fixed line to main and the core goes on without one. Never throws.
   */
  function startSweep(): void {
    if (sweep !== undefined || sweepStopped || shuttingDown || runSynthetic) return;
    const client: OrderClient | undefined = orders;
    const writer = orderWriter;
    const target = ledger;
    const tracker = orderTracker;
    const rest = restForOrders;
    const stopState = stoppingState;
    if (client === undefined || writer === undefined || target === undefined || tracker === undefined || rest === undefined || stopState === undefined) return;
    try {
      const built = (deps.createSweep ?? createSweep)({
        orders: client,
        ledger: target,
        // The trading account, asked at each round (KaDesk's decision 57): the resting list names it when it is an account, else every subaccount.
        account: () => accountKeys?.account(),
        record: (steps) => tracker.record(steps),
        // Kalshi's portfolio clock, signed with the read key at each read (a read with none rejects: the round is not caught up).
        userDataTimestamp: async () => {
          const auth = accountKeys?.read();
          if (auth === undefined) throw new Error('no read key');
          return rest.userDataTimestamp(auth, Priority.Orders);
        },
        offsetMs: () => kalshiClock.offsetMs(),
        // Half the write bucket: each entry costs CANCEL_COST, and a batch must fit the bucket.
        batchSize: () => Math.max(1, Math.floor(writer.capacity() / CANCEL_COST)),
        // Fails closed: anything but a plain false is a press under way.
        stopping: () => stopState.isStopping() !== false,
        // The order groups main holds: `init`'s `groups` and `groupIndexes`, those the keepers reported, and every slot's saved group.
        groupIds: heldGroupIds,
        // A sweep that ended done: it answers the newest `kill` only if it began after it (see the header).
        onDone: () => sweepDone(),
        log: (line) => tellMain(line),
      });
      sweep = built;
      sweepUnlisten = stopState.onChange((on) => {
        if (sweepStopped || on) return;
        // The press ended: the sweep halts (its timer is cleared and a round under way is the last), and the next `kill` begins a fresh one.
        try {
          built.halt();
        } catch {
          log('the sweep could not be halted cleanly');
        }
      });
      if (stopState.isStopping() !== false) sweepForKill();
    } catch {
      sweep = undefined;
      tellMain('kill switch: the sweep could not be set up');
    }
  }

  /**
   * Asks for a sweep that begins after the newest `kill` (decision 43): one begins now unless one is under way (then its end begins another, `sweepDone`), and
   * the count it began for is kept in `sweepFor`. A `kill` with an unusable id sweeps too, but nothing answers it. A simulated run answers at once: it places
   * nothing. With no sweep built yet, its build begins one. Never throws.
   */
  function sweepForKill(): void {
    if (killSeq === 0 || stoppingState?.isStopping() === false) return;
    if (runSynthetic) {
      answerKill();
      return;
    }
    const s = sweep;
    if (s === undefined || sweepStopped) {
      // Its build begins it; until then main's press waits at the cancels, and says so in its terminal.
      if (s === undefined && !sweepStopped) tellMain('kill switch: no sweep yet; the cancels wait for it');
      return;
    }
    let fresh = false;
    try {
      fresh = s.sweeping() !== true;
      s.start();
    } catch {
      tellMain('kill switch: the sweep could not be started');
      return;
    }
    if (fresh) sweepFor = killSeq;
  }

  /** A sweep ended done: `kill-swept` for the newest `kill` when it began after it, else a fresh sweep. Never throws. */
  function sweepDone(): void {
    try {
      if (sweepStopped || killSeq === 0 || stoppingState?.isStopping() === false) return;
      // Answered only for a usable id (`answerKill` says nothing without one), once the perps side's sweep has ended too.
      if (sweepFor === killSeq) {
        eventSweptFor = killSeq;
        answerIfSwept();
      } else sweepForKill();
    } catch {
      log('the end of a sweep could not be handled');
    }
  }

  /**
   * Asks the perps side for its sweep for the newest `kill` (decision 52's 143a); with no perps side (a simulated run, or none built),
   * nothing of the app's perps can rest from this run, so the perps part is done at once. Never throws.
   */
  function perpsSweepForKill(): void {
    const seq = killSeq;
    if (seq === 0) return;
    const side = perpsSide;
    if (side === undefined || perpsSideStopped) {
      perpsSweptFor = seq;
      answerIfSwept();
      return;
    }
    try {
      side.pressSweep(() => {
        if (seq !== killSeq) return; // a later `kill` began its own
        perpsSweptFor = seq; // the side's own sweep says so in its line
        answerIfSwept();
      });
    } catch {
      tellMain("kill switch: the perps side's sweep could not be started; the cancels wait for it");
    }
  }

  /** Answers the newest `kill` once both sweeps have ended for it, once. Never throws. */
  function answerIfSwept(): void {
    try {
      if (killSeq === 0 || answeredFor === killSeq || stoppingState?.isStopping() === false) return;
      if (eventSweptFor !== killSeq || perpsSweptFor !== killSeq) return;
      answeredFor = killSeq;
      answerKill();
    } catch {
      log('the end of a sweep could not be handled');
    }
  }

  /** Tells main the newest `kill`'s sweep is done. Never throws. */
  function answerKill(): void {
    const id = killId;
    if (id === undefined) return;
    try {
      toMain({ type: 'kill-swept', id });
      tellMain("kill switch: nothing of improvedbroccoli's rests; main resets the order groups");
    } catch {
      log('the kill switch could not be answered');
    }
  }

  /** The order groups main holds, for the sweep (C4): `init`'s groups, those the keepers reported in this run, and every slot's saved group (Kenning's decision 39); IDs only, no repeats, at most 100. Never throws. */
  function heldGroupIds(): readonly string[] {
    const out: string[] = [];
    const add = (g: unknown): void => {
      if (typeof g === 'string' && g.length > 0 && !out.includes(g)) out.push(g);
    };
    try {
      if (Array.isArray(runGroups)) for (const g of runGroups as unknown[]) add(g);
      for (const g of reportedGroups) add(g);
      for (const g of groupKeeper?.orderGroupIds() ?? []) add(g);
    } catch {
      // what was read so far stands
    }
    return out.slice(-100);
  }

  /** Stops the sweep, synchronously and once: no round, timer or step after this. Never throws. */
  function stopSweep(): void {
    if (sweepStopped) return;
    sweepStopped = true;
    try {
      sweepUnlisten?.();
    } catch {
      // the listener is dropped anyway
    }
    try {
      sweep?.stop();
    } catch {
      log('the sweep could not be stopped cleanly');
    }
  }

  /**
   * The quit's wait for the sweep (KaDesk's decision 45 point 6): when a press is under way and a sweep with it, the shutdown waits for its round, at most
   * `QUIT_WAIT_MS`, before its synchronous step stops the gateway and the order writer; a sweep still going then is said. Resolves in every case, never
   * rejects. Without a press or with no sweep it is not called (`quitWaitsForSweep`), so nothing waits.
   */
  let endSweepWait: (() => void) | undefined;
  function quitWaitsForSweep(): boolean {
    try {
      return !sweepStopped && sweep !== undefined && stoppingState?.isStopping() !== false && sweep.sweeping() === true;
    } catch {
      return false;
    }
  }
  async function waitForSweepAtQuit(): Promise<void> {
    try {
      // A sweep armed between rounds gets its retry now (C2), before the wait.
      try {
        sweep?.nudge();
      } catch {
        // the wait goes on without it
      }
      const current = sweep?.current();
      if (current !== undefined) {
        let timer: unknown;
        const cut = new Promise<void>((resolve) => {
          timer = (deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms)))(resolve, QUIT_WAIT_MS);
          // A session end that arrives during the wait ends it at once (C3).
          endSweepWait = resolve;
        });
        try {
          await Promise.race([current.catch(() => undefined), cut]);
        } finally {
          endSweepWait = undefined;
          // Only the real timer is cleared: a test's `setTimer` stand-in has nothing to clear.
          if (deps.setTimer === undefined) clearTimeout(timer as ReturnType<typeof setTimeout>);
        }
      }
      if (sweep?.sweeping() === true) tellMain('kill switch: the sweep was cut short by the quit; check Kalshi for resting orders');
    } catch {
      // the shutdown goes on whatever the sweep does
    }
  }

  /** Stops the order reconciler, synchronously and once. Never throws. */
  function stopReconciler(): void {
    if (orderReconcilerStopped) return;
    const target = orderReconciler;
    if (target === undefined) return;
    orderReconcilerStopped = true;
    try {
      target.stop();
    } catch {
      log('the order check could not be stopped cleanly');
    }
  }

  /** Builds the audit log's writer once, with the ledger, and hands it the rows that came first. A failure is one fixed line to main. Never throws. */
  function startAuditWriter(target: LedgerServiceLike): void {
    if (auditWriter !== undefined || auditWriterStopped || shuttingDown) return;
    try {
      const built = createAuditWriter({ ledger: target, log: ledgerLog });
      auditWriter = built;
      for (const row of auditEarly.splice(0)) built.add(row);
    } catch {
      tellMain('ledger: the audit log could not be started');
    }
  }

  /** Stops the audit log's writer, synchronously and once; its unwritten rows are said. Never throws. */
  function stopAuditWriter(): void {
    if (auditWriterStopped) return;
    auditWriterStopped = true;
    const target = auditWriter;
    if (target === undefined) return;
    try {
      const left = target.pending();
      target.stop();
      if (left > 0) tellMain(`ledger: ${left} audit rows not yet written at shutdown`);
    } catch {
      log('the audit log could not be stopped cleanly');
    }
  }

  /** Stops the order tracker, synchronously and once. Never throws. */
  function stopTracker(): void {
    if (orderTrackerStopped) return;
    const target = orderTracker;
    if (target === undefined) return;
    orderTrackerStopped = true;
    try {
      target.stop();
    } catch {
      log('the order tracker could not be stopped cleanly');
    }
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
      startTracker(built);
      startAuditWriter(built);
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
        // The fill catch-up's cases (step 10a-i) come first, in their own statement and guarded alone: the fill channel's stream start, and a message missed on it or on no known
        // channel (a fill may have been missed). A channel-less missed message is also the reconciler's case below, so a throw from one must not keep the other from being asked.
        if ((e.kind === 'stream-start' && e.channel === 'fill') || (e.kind === 'missed' && (e.channel === 'fill' || e.channel === undefined))) {
          try {
            fillCatchUp?.recheck();
          } catch {
            // the catch-up never throws; its hourly round reads the fills anyway
          }
        }
        if (e.kind === 'fill') target.record({ source: 'feed', receivedAtMs: Date.now(), fill: e.fill, raw: e.raw });
        else if (e.kind === 'order') {
          // The tracker first, so its steps are queued ahead of an amended row; each on its own, so a fault in one doesn't keep the update from the other.
          try {
            orderTracker?.onPrivate(e);
          } catch {
            // the tracker never throws; the next check reads the order
          }
          try {
            orderReconciler?.onUpdate(e.order);
          } catch {
            // the reconciler never throws; the next check reads the order
          }
        }
        else if (e.kind === 'stream-start' && e.channel === 'user_orders') orderReconciler?.recheck();
        else if (e.kind === 'missed' && (e.channel === 'user_orders' || e.channel === undefined)) orderReconciler?.recheck();
      });
    } catch {
      tellMain('ledger: could not listen to the private feed');
      stopAccountRecords(); // the reader writes into the ledger, so it stops first
      stopYearEnd(); // and so does the year-end recorder
      stopBackupSchedule(); // and the backup schedule asks it for backups
      stopFillCatchUp(); // and the fill catch-up adds fills to it
      stopRecordsBackfill();
      stopReconciler(); // and the reconciler adds orders to it
      stopTracker(); // and the order tracker writes order steps into it
      stopAuditWriter(); // and the audit log's rows
      void ledgerStop(); // takes the ledger it is to stop before the line below drops it
      ledger = undefined;
    }
  }

  /**
   * Gives the order group's keeper every group update the private feed hears. Its own listener, so it works with no ledger. The keeper is looked up at each
   * event: it is built later (after the order client, which a simulated run waits for). A fault in it harms nothing. Never throws.
   */
  function listenForGroups(module: LiveWiring): void {
    try {
      module.onPrivate((e) => {
        if (e.kind !== 'group') return;
        try {
          groupKeeper?.onUpdate(e.update);
        } catch {
          // the keeper never throws; a missed update changes nothing (KaDesk's decision 31)
        }
      });
    } catch {
      tellMain('order group: could not listen to the private feed');
    }
  }

  /**
   * Notes what the private feed delivered for an order (`feedFilled`): a fill's count (each trade ID once) and an order update's fill count. Only an event that
   * carries a fill (a fill message, or an order update with a fill count above 0) makes or refreshes an entry, so a burst of resting or cancelled updates can't push
   * a take's entry out. Bounded to the newest `FEED_FILLS_KEPT` order IDs. Never throws.
   */
  function noteFeedFills(e: PrivateEvent): void {
    try {
      let orderId: string | undefined;
      if (e.kind === 'fill') orderId = e.fill.orderId;
      else if (e.kind === 'order' && e.order.fillCount > 0) orderId = e.order.orderId;
      if (orderId === undefined) return;
      let entry = feedFilled.get(orderId);
      if (entry === undefined) {
        entry = { fills: 0, trades: new Set<string>(), ordered: 0 };
        feedFilled.set(orderId, entry);
        while (feedFilled.size > FEED_FILLS_KEPT) {
          const oldest = feedFilled.keys().next().value;
          if (oldest === undefined) break;
          feedFilled.delete(oldest);
        }
      }
      if (e.kind === 'fill') {
        if (!entry.trades.has(e.fill.tradeId) && Number.isSafeInteger(e.fill.count) && e.fill.count > 0) {
          entry.trades.add(e.fill.tradeId);
          entry.fills += e.fill.count;
        }
      } else if (e.kind === 'order' && Number.isSafeInteger(e.order.fillCount) && e.order.fillCount > entry.ordered) entry.ordered = e.order.fillCount;
    } catch {
      // a missed note leaves the take counted open (the safe side)
    }
  }

  /** The units the private feed has delivered for an order this run (the larger of its fills' sum and its updates' fill count); 0 when none. Never throws. */
  function feedFillsFor(orderId: string): number {
    const entry = feedFilled.get(orderId);
    return entry === undefined ? 0 : Math.max(entry.fills, entry.ordered);
  }

  /**
   * Also feeds the never-flip guard (`feedFlipGuard`). Keeps, for the gateway (step 9b-ii, KaDesk's decision 36 point 3), how far Kalshi's portfolio must have been brought up to date before an order counts
   * on it. It only moves forward:
   * - a fill the private feed delivers moves it to the fill's time (`ts_ms`), and so does an order update that shows a fill (its last update's
   *   time), since the order channel can be heard before the fill's;
   * - Kalshi's time is taken only within `FILL_TIME_TRUST_MS` of the PC's clock; a time further off (a bad value) counts as the PC's now;
   * - a stream start, a missed message or a change of the feed's state may hide a fill Kalshi never replays, so each raises it to the PC's now
   *   plus the 5 s that improvedbroccoli's clock may be off Kalshi's (`FEED_GAP_FLOOR_MS`, the clock check's tolerance, docs/order-entry.md).
   * If the listener can't be registered, the gateway is told it can't know (its `lastFillMs` throws), and refuses orders. Never throws.
   */
  function listenForFillTimes(module: LiveWiring): void {
    const raise = (t: number): void => {
      if (lastFillMs === undefined || t > lastFillMs) lastFillMs = t;
    };
    const kalshiTime = (t: number | undefined): number => {
      const nowMs = Date.now();
      return typeof t === 'number' && Number.isFinite(t) && Math.abs(t - nowMs) <= FILL_TIME_TRUST_MS ? t : nowMs;
    };
    try {
      module.onPrivate((e) => {
        // The never-flip guard hears the same events (step 9d-iii), after the floor is raised (its check waits for the floor), even if raising throws.
        try {
          if (e.kind === 'fill') raise(kalshiTime(e.fill.tsMs));
          else if (e.kind === 'order') {
            if (e.order.fillCount > 0) raise(kalshiTime(e.order.lastUpdatedTsMs));
          } else if (e.kind === 'stream-start' || e.kind === 'missed' || e.kind === 'state') raise(Date.now() + FEED_GAP_FLOOR_MS);
          // What the feed delivered for an order is noted after the floor covers it, so a take's end never waits on less than the floor.
          noteFeedFills(e);
        } finally {
          // The shard funding drops its cash views at each fill (after the floor was raised), in its own guard.
          if (e.kind === 'fill') {
            try {
              funding?.onFill();
            } catch {
              // the funding never throws; its views age out anyway
            }
            // The event views' account reads (positions, `holdsAny`, the balance) are read again soon, in their own guard: a fill leaves them old otherwise.
            try {
              eventAccountOpen()?.onFill();
            } catch {
              log('events: the account reads could not be told of a fill');
            }
          }
          feedFlipGuard(e);
          feedTicket(e);
        }
      });
      fillTimesHeard = true;
    } catch {
      tellMain('gateway: could not listen to the private feed for fills; orders are refused');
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
        // The REST client's order-path reads go to the private raw recorder (step 10b); the live module is looked up at each line.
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
        restForOrders = rest.client;
        // The order side's call (where the order client is built) is the one that builds the catch-up in a real run; this one is for when the order client is already there. Built once either way.
        startFillCatchUp();
        startRecordsBackfill();
        startReconciler();
        startSweep();
        // The pause marker (step 9c-iii, KaDesk's decision 43 point 5): Kalshi's status read every 60 s at the background priority, and every read the
        // gateway makes; main is told the pause it means when it changes. Display only: the gateway reads the status itself at each order.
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
   * Builds the perp reads once (the chart phase; read-only, nothing on the order path): the perps REST client with its own bucket (`createPerpsRest`), the
   * margin client on it with the warnings logged as above, and the service the data channel asks, whose list of perps for the search is read at once. A real run
   * builds them at once; a simulated one on the simulated Kalshi, once the live module's fake arrives (none came: the builder refuses, and nothing falls back to a
   * real address). A quit or a failed `init` that began meanwhile ends it. Never throws; a failure is one fixed line, and the channel answers that perps are not available.
   */
  function startPerpsSide(module: LiveWiring | undefined, environment: Environment, synthetic: boolean, stopping: StoppingState): void {
    const begin = (fake?: SyntheticKalshi): void => {
      if (files === undefined || shuttingDown || perpService !== undefined) return;
      try {
        // A real run's account reads (the perps reads' positions, fills and balance, which the side sizes its closes by) are signed with Kalshi's time.
        const rest = (deps.createPerpsRest ?? createPerpsRest)(
          synthetic ? { environment, synthetic, fake, log } : { environment, synthetic, signNow: () => kalshiClock.signNow(), log },
        );
        const marginClient = createMarginClient(rest.client, { onWarning: perpWarning });
        perpService = createPerpService({ client: marginClient, log });
        void perpService.refreshList();
        // Signed with the read key held at each run; the keys may have come before this was built, so it runs once now.
        const marginAccount = createMarginAccount(rest.client);
        perpsAccountCheck = createPerpsAccountCheck({ account: marginAccount, auth: () => accountKeys?.read(), log });
        perpsAccountCheck.keysChanged();
        // Never in a simulated run: it would open a production connection with the owner's read key; nor the perps side, which sends orders.
        if (!synthetic) {
          startMarginFeed();
          startSide(marginClient, marginAccount);
        }
      } catch {
        log('the perp reads could not be set up');
      }
    };
    /**
     * Builds the perps side once (step 5e-2, decision 46), a real run only, right after the margin feed: the margin order client (Kalshi's address and the global
     * `fetch`, as the event order client's in a real run; its own writer at Kalshi's perps write budget and its own read bucket), the perps reads over the perps REST
     * client and the order client, and the side. `createPerpsSide` throws outside a real production run: one fixed line, no side, and the writer made for it stops.
     * Never throws.
     */
    const startSide = (marginClient: MarginClient, marginAccount: MarginAccount): void => {
      if (perpsSide !== undefined || perpsSideStopped) return;
      let writer: PriorityWriter | undefined;
      try {
        const alarm = errorAlarm;
        if (alarm === undefined) throw new Error('no error alarm');
        // The run's own `synthetic`: a simulated run (never here, but a slip) is refused by the transport first, with no simulated Kalshi given.
        const transport = orderTransport({ environment, synthetic });
        writer = createPriorityWriter({ tokensPerSecond: PERPS_WRITE_TOKENS_PER_SECOND });
        const orders = (deps.createMarginOrderClient ?? createMarginOrderClient)({
          environment,
          synthetic,
          baseUrl: transport.baseUrl,
          fetch: transport.fetch,
          // Signed with Kalshi's time, as the event order client's requests (step 9c-i).
          now: () => kalshiClock.signNow(),
          tradingKey: () => accountKeys?.trading(),
          readKey: () => accountKeys?.read(),
          // A trading key held for cancels only places nothing (cancels and groups still go).
          ordersAllowed: () => accountKeys?.ordersAllowed() === true,
          writer,
          readLimiter: new TokenBucket({ tokensPerSecond: PERPS_ORDER_READ_TOKENS_PER_SECOND }),
          log: (line) => tellMain(`perps orders: ${line}`),
        });
        const reads = (deps.createPerpsReads ?? createPerpsReads)({
          market: marginClient,
          account: marginAccount,
          orders,
          auth: () => accountKeys?.read(),
          // The app's perps subaccount (decision 50): with none, every limit read rejects, so no entry goes.
          subaccount: () => accountKeys?.perpsAccount(),
        });
        perpsSide = (deps.createPerpsSide ?? createPerpsSide)({
          environment,
          synthetic,
          orders,
          reads,
          // `init`'s own state: it is published only after this side is built.
          stopping: stoppingView(stopping),
          // The trading lock: set until main has told the core otherwise (fail closed).
          tradingLocked: () => tradingLocked !== false,
          ordersKeyAllows: () => accountKeys?.ordersAllowed() === true,
          // The app's perps subaccount (decisions 49 and 50): every perps part's orders, stops, groups and cancels name it.
          subaccount: () => accountKeys?.perpsAccount(),
          alarm,
          feedLive: () => marginFeed?.isLive() === true,
          heldGroup: runMarginGroup,
          heldUnknown: runMarginGroupUnknown,
          report: (id, replaces) => toMain({ type: 'margin-group', id, ...(replaces === undefined ? {} : { replaces }) }),
          // The margin group tripped outside a press: main runs one (decision 52's 142a), as for an event group (63a).
          tripped: () => toMain({ type: 'order-group-tripped' }),
          // One fixed line to main's terminal, and the page's alert (decision 50's 120a and decision 45) on the data channel attached now: none attached,
          // only the line goes. The channel never throws; one that does anyway changes nothing.
          alert: (what) => {
            tellMain(
              what === 'outside-subaccount'
                ? "perps: alert: a position is outside the app's subaccount"
                : what === 'close-not-filling'
                  ? 'perps: alert: a close is not filling'
                  : 'perps: alert',
            );
            try {
              dataChannel?.perpsAlert(what);
            } catch {
              // the line has gone; the page misses this alert
            }
          },
          log: (line) => tellMain(`perps: ${line}`),
        });
        perpsWriter = writer;
      } catch {
        perpsSide = undefined;
        try {
          writer?.stop();
        } catch {
          // the writer is dropped anyway
        }
        tellMain('perps: the perps side could not be set up');
      }
      startTransfer(marginAccount);
    };
    /**
     * Builds the perps cash move and the perps subaccount's view once (decision 50, step 5f-1), a real run only, with the perps side and whether or not
     * it was built: cash must come back out of the subaccount even when no order can go. The move goes to Kalshi's address with the global `fetch`
     * (`orderTransport`, as the margin order client's), signed with the money key and Kalshi's time; a move in reads the balance fresh with the read key.
     * Never throws; a failure is one fixed line, and the channel refuses a move `unavailable`.
     */
    const startTransfer = (marginAccount: MarginAccount): void => {
      if (perpsTransfer !== undefined || shuttingDown) return;
      const readBalance = (): Promise<PerpBalance> => {
        const auth = accountKeys?.read();
        return auth === undefined ? Promise.reject(new Error('no read key')) : marginAccount.balance(auth);
      };
      try {
        const transport = orderTransport({ environment, synthetic });
        perpsTransfer = (deps.createPerpsSubaccountTransfer ?? createPerpsSubaccountTransfer)({
          environment,
          synthetic,
          baseUrl: transport.baseUrl,
          fetch: transport.fetch,
          now: () => kalshiClock.signNow(),
          moneyKey: () => accountKeys?.trading(),
          transferAllowed: () => accountKeys?.perpsTransferAllowed() === true,
          readBalance,
          subaccount: () => accountKeys?.perpsAccount(),
          // The move writes its own `perps transfer: ` prefix.
          log: (line) => tellMain(line),
        });
        perpsSubaccountView = () => readPerpsSubaccountView(readBalance, accountKeys?.perpsAccount());
      } catch {
        perpsTransfer = undefined;
        perpsSubaccountView = undefined;
        tellMain('perps transfer: the perps cash move could not be set up');
      }
    };
    /** Builds the margin feed (a real run only) and gives it the read key held now. A failure is its own fixed line; the perp reads stay up. */
    const startMarginFeed = (): void => {
      try {
        marginFeed = (deps.createMarginFeed ?? createMarginPrivateFeed)({
          environment,
          signNow: () => kalshiClock.signNow(),
          log: (line) => log(`perps feed: ${safeText(line, 200)}`),
          // Each state goes to the perps side as live or not (`isLive()` turns true only where the feed says `live` here). The feed's events go to it too.
          onState: (state, detail) => {
            log(`perps feed ${state}: ${safeText(detail, 200)}`);
            toPerpsSide((side) => side.onFeedState(marginFeed?.isLive() === true), 'perps: the feed state could not be handed on');
          },
          onFill: (fill) => {
            log('perps feed: a fill');
            toPerpsSide((side) => side.onFill(fill), 'perps: a fill could not be handed on');
          },
          onOrder: (update) => {
            log('perps feed: an order update');
            toPerpsSide((side) => side.onOrderUpdate(update), 'perps: an order update could not be handed on');
          },
          onGroup: (update) => {
            log('perps feed: an order group update');
            toPerpsSide((side) => side.onGroupUpdate(update), 'perps: an order group update could not be handed on');
          },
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
   * The live module's simulated Kalshi (a simulated run only): asked for once, shared by the catalog side and the order client. Resolves to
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
   * Starts the order client after a good `init`, on its own: a real run builds it at once; a simulated one waits for the live module's fake, as the
   * catalog side does (a fake that never came makes the transport refuse, and the client is not built). A quit or a failed `init` that began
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
   * Builds the order client once, with the account keys, its own write queue and its own read limiter. A real run gets Kalshi's address and the
   * global `fetch`; a simulated one gets the simulated Kalshi's (the client refuses every call in a simulated run anyway). A failure is logged as one
   * fixed phrase and the core goes on without an order client. Never throws.
   */
  function startOrders(environment: Environment, synthetic: boolean, fake: SyntheticKalshi | undefined): void {
    if (orders !== undefined) return;
    const keys = accountKeys;
    let writer: PriorityWriter | undefined;
    try {
      if (keys === undefined) throw new Error('no keys');
      const transport = orderTransport(synthetic ? { environment, synthetic, fake } : { environment, synthetic });
      writer = (deps.createPriorityWriter ?? createPriorityWriter)({ tokensPerSecond: BASIC_WRITE_TOKENS_PER_SECOND });
      // Its own read bucket, not the catalog's: Kalshi's Basic tier allows 200 read tokens a second, the catalog's client takes 100 of them and the
      // order reads 50, so the two together stay within it, and the order client doesn't depend on whether the catalog's REST client exists.
      const readLimiter = new TokenBucket({ tokensPerSecond: ORDER_READ_TOKENS_PER_SECOND });
      // The order path's send: a real run's answers measure improvedbroccoli's offset from Kalshi's clock too, and go to the private raw recorder (step 10b). The shard funding's
      // transfer client sends through the same one (and reads at the same bucket), in a real run only.
      const orderFetch: OrderFetch = synthetic
        ? transport.fetch
        : recordingFetch(measuring(transport.fetch, kalshiClock), {
            record: (l) => live?.recordRest(l),
            include: () => true,
          });
      orderSend = synthetic ? undefined : { baseUrl: transport.baseUrl, fetch: orderFetch, readLimiter };
      orders = (deps.createOrderClient ?? createOrderClient)({
        environment,
        synthetic,
        baseUrl: transport.baseUrl,
        // A real run's answers measure improvedbroccoli's offset from Kalshi's clock too, and its requests are signed with Kalshi's time (step 9c-i).
        // Outermost in a real run: each exchange (the order client sends only order-path calls) goes to the private raw recorder (step 10b,
        // KaDesk's decision 48 point 6; never a header). A simulated run records nothing (as the REST client's). The live module is looked up at each line,
        // as it may be built after this client; before it exists a line is dropped.
        fetch: orderFetch,
        ...(synthetic ? {} : { now: () => kalshiClock.signNow() }),
        tradingKey: () => keys.trading(),
        readKey: () => keys.read(),
        // The order client's second guard for a create: a key held for cancels only places nothing (cancels and groups still go).
        ordersAllowed: () => keys.ordersAllowed(),
        // The trading account (KaDesk's decision 57): the order group is made in it; undefined refuses the group.
        account: () => keys.account(),
        writer,
        readLimiter,
        log: (line) => tellMain(`orders: ${line}`),
      });
      orderWriter = writer;
      startGroupKeeper();
      startFillCatchUp();
      startRecordsBackfill();
      startReconciler();
      startSweep();
    } catch {
      orders = undefined;
      try {
        writer?.stop();
      } catch {
        // the writer is dropped anyway
      }
      log('the order client could not be set up');
    }
  }

  /**
   * Builds the order groups' keepers (one slot per exchange index, Kenning's decision 39) once, right after the order client was built (`orders` is set). They are given the
   * client, the stopping state's read-only view, and `init`'s `groups` and `groupIndexes` as received; a report to main names the group's exchange index. A failure is one fixed line to main and the core goes on without a keeper (the gateway, step 9, will then have no group to
   * carry and place only an immediate close). Never throws.
   */
  function startGroupKeeper(): void {
    const client = orders;
    const stopState = stoppingState;
    if (groupKeeper !== undefined || client === undefined || stopState === undefined || shuttingDown) return;
    try {
      groupKeeper = (deps.createGroupKeepers ?? createGroupKeepers)({
        orders: client,
        stopping: stoppingView(stopState),
        held: runGroups,
        heldIndexes: runGroupIndexes,
        indexes: deps.orderGroupIndexes,
        // The caps' lift (KaDesk's decision 59 point 6): the group's limit follows it; read fresh, and `capsChanged()` tells the keeper at each change.
        capsLifted: () => capsLiftedUntil() !== null,
        report: (id: string, exchangeIndex: number, replaces?: string[]) => {
          // The groups reported to main join the sweep's list of groups main holds (`heldGroupIds`).
          reportedGroups = [...reportedGroups.filter((g) => g !== id), id].slice(-REPORTED_GROUPS_MAX);
          toMain(replaces !== undefined && replaces.length > 0 ? { type: 'order-group', id, exchangeIndex, replaces } : { type: 'order-group', id, exchangeIndex });
        },
        // A trip found by the start-up check carries its reason to main (Kenning's decision 62); one seen live carries none, as before.
        tripped: (why) => {
          toMain(why === 'while-closed' ? { type: 'order-group-tripped', why } : { type: 'order-group-tripped' });
          fundingStopsChanged();
        },
        onStatus: () => sendGroupStatus(),
        log: (line) => tellMain(line),
      });
      // The keepers' first state (Kenning's decision 62): told once here, then at every change.
      sendGroupStatus();
    } catch {
      groupKeeper = undefined;
      tellMain('order group: the keeper could not be started');
    }
  }

  /** Tells the order group's keeper the caps' lift changed (KaDesk's decision 59 point 6), after the state is set: it raises or lowers the group's limit. Never throws. */
  function capsChanged(): void {
    try {
      groupKeeper?.capsChanged();
    } catch {
      // the keeper never throws; it acts at the next change
    }
    // The floors follow the lift (Kenning's decision 61): the funding looks again at once, so the top-ups resume as a lift ends.
    fundingStopsChanged();
  }

  /** Stops the order group's keeper, synchronously and once. Never throws. */
  function stopGroupKeeper(): void {
    clearCapsTimer(); // the lift's timer tells the keeper, so it ends with it
    if (groupKeeperStopped) return;
    const target = groupKeeper;
    if (target === undefined) return;
    groupKeeperStopped = true;
    try {
      target.stop();
    } catch {
      log('the order group keeper could not be stopped cleanly');
    }
  }

  /** Stops the order client's write queue, once. Never throws. */
  function stopOrderWriter(): void {
    if (orderWriterStopped) return;
    orderWriterStopped = true;
    try {
      orderWriter?.stop();
    } catch {
      log('the order writer could not be stopped cleanly');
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
   * built by now or soon and a simulated run builds when the fake arrives, so each call looks `restForOrders` up and the service waits (or the read fails, and is tried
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
            const rest = restForOrders;
            return rest ? rest.balance(auth, priority) : noClient();
          },
          // The positions are the trading account's (asked at this read, as the keys may change), not Kalshi's default, the primary account; with no trading account
          // none is named, as before. The balance read has no account to name: Kalshi gives the primary account's portfolio value.
          positions: (auth, q, priority) => {
            const rest = restForOrders;
            if (!rest) return noClient();
            const subaccount = accountKeys?.account();
            return rest.positions(auth, subaccount === undefined ? q : { ...q, subaccount }, priority);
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
          const client = restForOrders;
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

  function attachDataPort(port: DataPort | undefined): void {
    if (!port) return;
    if (shuttingDown) {
      closePort(port);
      return;
    }
    // A new port means the page reloaded (or the core restarted): stop the old page's requests, close its port and start a fresh channel.
    dataChannel?.close();
    if (dataPort) closePort(dataPort);
    dataPort = port;
    dataChannel = buildChannel(port);
    // A message or a close from a port that a newer one has replaced reaches nothing: its channel is already closed.
    port.on('message', (pe) => {
      if (dataPort === port) dataChannel?.handle(pe.data);
    });
    // The current port closing ends its channel and is forgotten, so a later `init` does not build a channel on a dead port.
    port.on('close', () => {
      if (dataPort === port) {
        dataChannel?.close();
        dataChannel = undefined;
        dataPort = undefined;
      }
    });
    port.start();
  }

  function buildChannel(port: DataPort): DataChannel {
    return new DataChannel({
      send: (reply) => port.postMessage(reply),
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
      // The ticket service, read at each request: built with the gateway (after the channel), and gone from the shutdown's stop on.
      get ticket() {
        return ticketOpen();
      },
      // The perps side (decision 46), read at each request: a real run's only, built after the channel at a good `init`, and gone once it is stopped or the shutdown has begun.
      get perpsSide() {
        return perpsSideOpen();
      },
      // The perps cash move and the perps subaccount's view (decision 50), read at each request: a real run's only, built with the perps side, and gone from the shutdown on.
      get perpsTransfer() {
        return shuttingDown ? undefined : perpsTransfer;
      },
      get perpsSubaccountView() {
        return shuttingDown ? undefined : perpsSubaccountView;
      },
      // The account view (step 14), read at each request as the ticket is.
      get accountView() {
        return accountViewOpen();
      },
      settings: () => files?.settings,
      workspace: () => files?.workspace,
      // The Records section's reads (Kenning's decisions 65 to 67), read at each request: each takes the ledger at the ask (none while it is not ready); the backfill is built once with the ledger,
      // the order client and the REST client, and none from the shutdown's stop on.
      records: () => recordsReads,
      // The owner's fills in a market, read from the ledger (a read only); undefined while the ledger is not ready.
      // The trading account's fills only (as the ticket reads only it): with no valid account, none.
      fills: (ticker, fromTs) => {
        const l = ledger;
        const account = accountKeys?.account();
        return l?.isReady() && account !== undefined ? readOwnerFills((t, from, limit) => l.marketFills(t, from, limit, account), ticker, fromTs) : undefined;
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
      // The sweep ends first (the quit's wait for it, `waitForSweepAtQuit`, is over by now): no round or cancel starts after this.
      stopSweep();
      // The ticket (ticket-i) places and closes through the Close and the gateway: it stops ahead of them, so no request starts after this.
      stopTicket();
      // The one-action Close (step 9e-iii) places through the gateway: it stops ahead of the guard and the gateway, so no close starts after this.
      stopOneClose();
      // The never-flip guard cancels through the gateway, so it stops with it, first: no check or cancel starts after this.
      stopFlipGuard();
      // No new order from here on: the gateway stops before anything it relies on.
      stopGateway();
      // The perps side too (it stopped at the shutdown's start, ahead of the margin feed; this is a backstop, and runs once).
      stopPerpsSide();
      // The shard funding moves no more cash: it stops right after the gateway, ahead of everything it reads through.
      stopFunding();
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
      stopReconciler();
      stopTracker();
      stopAuditWriter();
      catalogStopSync();
      stopGroupKeeper(); // no more makes or reports once the writer is going
      stopOrderWriter();
      stopPerpsWriter(); // after the perps side, above
      dataChannel?.close();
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
      // The funding journal's last write finishes beside the ledger's (the funding stopped in the synchronous step, so no new move starts).
      const fundingChain = Promise.resolve(fundingStore?.flush()).catch(() => undefined);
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
        await Promise.allSettled([storageChain, liveChain, ledgerChain, fundingChain]);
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
        f.watchlists.flush(),
        f.followed.flush(),
        f.probabilities.flush(),
        storageChain,
        liveChain,
        ledgerChain,
        fundingChain,
      ]);
    },
  });
  // `reason` is the owner's quit (`'user'`) or anything else; only the owner's quit waits for the sweep (C3): a session end, a message with no reason and the
  // parent-gone path have graces (1.5 s, 2 s) too short for the wait and the storage step.
  const shutdown = (reason?: 'user'): Promise<void> => {
    shuttingDown = true;
    try {
      pauseWatch?.stop();
    } catch {
      log('the pause marker could not be stopped');
    }
    perpsAccountCheck?.stop();
    // The perps side stops ahead of the margin feed it hears and the writer it sends through (decision 46): no perps order from here on.
    stopPerpsSide();
    try {
      marginFeed?.stop();
    } catch {
      log('perps feed: it could not be stopped');
    }
    // The quit's wait (KaDesk's decision 45 point 6): with a press and a sweep under way, the sweep gets up to QUIT_WAIT_MS before the synchronous step
    // stops the gateway and the order writer. Without either, or for any quit but the owner's, the shutdown begins at once (not a tick later). Every call gets the same answer.
    return (shutdownPromise ??= reason === 'user' && quitWaitsForSweep() ? waitForSweepAtQuit().then(() => shutdownCore()) : shutdownCore());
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
          attachDataPort(e.ports[0]);
          break;
        case 'keys':
          // Ignored unless `init` succeeded and no shutdown has begun (see the note at `files`). The read key goes on to the live feed, and both
          // keys and the subaccount (the trading account; KaDesk's decision 56) to the account keys (the order client's); neither the message nor a key is
          // kept or logged here. The account keys never throw, and are given the keys even when the feed's call throws.
          if (files !== undefined && !shuttingDown) {
            try {
              live?.setReadKey(msg.read);
            } finally {
              accountKeys?.set({
                read: msg.read,
                trading: msg.trading,
                subaccount: msg.subaccount,
                canMove: msg.canMove,
                cancelsOnly: msg.cancelsOnly,
                // The app's perps subaccount (decision 50, step 5f-1): the perps reads' limits and the perps cash move ask it.
                perpsSubaccount: msg.perpsSubaccount,
              });
              // The event views' account reads must not let an old key's answer stand under the new one, or none: told once the keys are in place.
              try {
                eventAccountOpen()?.keyChanged();
              } catch {
                log('events: the account reads could not be told the keys changed');
              }
              // The order group's keeper may be waiting for a trading key: tell it the keys changed, after the order client has them.
              try {
                groupKeeper?.keysChanged();
              } catch {
                // the keeper never throws; it tries again at the next change of the keys
              }
              // The account view's first read may be waiting for the read key: tell it the keys changed (given a key or taken away), once they are in place.
              notifyAccountReady();
              // The perps account check reads again for the key held now (decision 32); it never throws.
              perpsAccountCheck?.keysChanged();
              marginFeedKeys();
              // The perps side's keeper and start-up may be waiting for the trading key (decision 46); it never throws.
              toPerpsSide((side) => side.onKeysChanged(), 'perps: a key change could not be handed on');
              // The shard funding starts once the ledger is ready and the read key is held: the keys may be the last of the two to come.
              startFunding();
            }
          }
          break;
        case 'order-group-saved':
          // Main has saved the group the core reported. The same guards as `keys`: a good `init` and no shutdown begun.
          if (files !== undefined && !shuttingDown) groupKeeper?.onSaved(msg.id);
          break;
        case 'margin-group-saved':
          // Main has saved the margin group the perps side reported (decision 46). The same guards as `order-group-saved`.
          if (files !== undefined && !shuttingDown) toPerpsSide((side) => side.onSaved(msg.id), 'perps: a saved group could not be handed on');
          break;
        case 'margin-group-known':
          // Main has read its order groups file (the owner's 96a). Only after an `init` that said the group was unknown, with the same guards as `keys`. The
          // side is built inside `init`, so it is there by now; with none (not a real run, or its build failed) the message is ignored.
          if (files !== undefined && !shuttingDown && runMarginGroupUnknown !== false && runMarginGroupUnknown !== undefined) {
            toPerpsSide((side) => side.onHeldKnown(msg.id), 'perps: the held group could not be handed on');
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
        case 'kill':
          // A press of the kill switch (decision 43). The state exists only after a good `init`. Stopping is the safe direction, so `kill` applies even after a
          // shutdown began (an order could still be in flight while the core stops). An id that isn't a safe integer still stops, but can't be answered.
          if (stoppingState !== undefined) {
            stoppingState.set(true);
            killSeq++;
            if (typeof msg.id !== 'number' || !Number.isSafeInteger(msg.id)) {
              // It still cancels; with no id to name, no sweep answers it, and no `kill-over` can clear it.
              killId = undefined;
              tellMain('kill switch: a press with an unusable id; the core stops taking orders and cancels all the same');
            } else {
              killId = msg.id;
              tellMain('kill switch: stopping; cancelling the resting orders');
            }
            sweepForKill();
            perpsSweepForKill();
            fundingStopsChanged();
          }
          break;
        case 'kill-over':
          // The press ended (main reset every group): only after a good `init`, before a shutdown, and only for the newest `kill`'s id.
          if (stoppingState !== undefined && files !== undefined && !shuttingDown && typeof msg.id === 'number' && killId !== undefined && msg.id === killId) {
            stoppingState.set(false);
            tellMain('kill switch: the press is over; orders go again');
            fundingStopsChanged();
          }
          break;
        case 'audit':
          // One of main's rows for the audit log (step 9c-iii, KaDesk's decision 43 point 6). The ledger checks it; one it refuses is dropped with a line.
          if (typeof msg.atMs === 'number' && typeof msg.kind === 'string' && typeof msg.outcome === 'string') {
            audit({
              atMs: msg.atMs,
              source: 'main',
              kind: msg.kind,
              outcome: msg.outcome,
              ...(typeof msg.code === 'string' ? { code: msg.code } : {}),
            });
          } else {
            log('an audit row from main could not be read');
          }
          break;
        case 'trading-lock':
          // The trading lock (step 9c-iii, KaDesk's decision 43 point 4). Locking is the safe direction, so a `locked: true`, or a value that is not a
          // boolean, always applies; `locked: false` only after a good `init` and while no shutdown has begun, as for `kill-over`.
          if (typeof msg.locked !== 'boolean') {
            tradingLocked = true;
            tellMain('trading lock refused: the value is not a boolean, so trading is locked');
          } else if (msg.locked) {
            tradingLocked = true;
            tellMain('trading lock: locked');
          } else if (files !== undefined && !shuttingDown) {
            tradingLocked = false;
            tellMain('trading lock: unlocked');
          }
          fundingStopsChanged();
          break;
        case 'caps-lift': {
          // The caps' 24-hour lift (KaDesk's decision 59 points 5 to 7). The caps holding is the safe direction, so `until: null`, or anything that is not a
          // safe integer after now and within a lift's length (plus a minute) of it (a time past, a fraction, NaN, text, a far-off time), always
          // applies, even after a shutdown began; a good time lifts only after a good `init` and while no shutdown has begun, as the trading lock's
          // unlock. Only a change of the stored value says so and tells the group keeper (main sends a null at every core ready); a lift also
          // arms the timer that ends it (replacing the earlier one), and a restore or a refusal stops it.
          const until: unknown = msg.until;
          const was = capsLiftedUntilMs;
          const nowMs = Date.now();
          if (until === null) {
            clearCapsTimer();
            capsLiftedUntilMs = null;
            if (was !== null) {
              tellMain('caps: restored');
              capsChanged();
            }
          } else if (typeof until !== 'number' || !Number.isSafeInteger(until) || until <= nowMs || until > nowMs + CAPS_LIFT_MS + 60_000) {
            clearCapsTimer();
            capsLiftedUntilMs = null;
            tellMain('caps lift refused: the time is not one to come, so the caps hold');
            if (was !== null) capsChanged();
          } else if (files !== undefined && !shuttingDown) {
            capsLiftedUntilMs = until;
            armCapsTimer(until);
            if (was !== until) {
              tellMain('caps: lifted');
              capsChanged();
            }
          }
          break;
        }
        case 'shutdown': {
          // Read defensively: only the exact strings count. A session end that comes during the sweep's wait ends the wait at once.
          const reason = (msg as { reason?: unknown }).reason;
          if (reason === 'session-end') {
            try {
              endSweepWait?.();
            } catch {
              // the wait ends by its own bound
            }
          }
          void shutdown(reason === 'user' ? 'user' : undefined)
            .then(() => toMain({ type: 'shutdown-complete' }))
            .catch(() => undefined);
          break;
        }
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
