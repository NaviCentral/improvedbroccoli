/**
 * The core's end of the data channel: answers the UI's search, market and candle requests,
 * and stops work the UI cancels. Chart templates (saved chart, indicator and drawing settings) are not part of improvedbroccoli, so the channel has no template requests.
 *
 * Every incoming message is checked by `parseUiMessage` first. A malformed one is dropped and
 * reported to `onDrop`; it can't reach the services, and so can't crash the core. Failures are
 * reported to the UI as short messages with no Kalshi response text in them.
 */
import { answerRecordsRequest, isRecordsRequest, type RecordsReads } from './ledger/records-requests';
import { parseUiMessage, type AppSettings, type Bar, type CoreToUi, type FeedState, type MarketInfo, type OwnerFill, type Period, type PerpHit, type PerpsAlertKind, type PerpsSubaccountView, type PerpsTicketCloseResult, type PerpsTicketPosition, type PerpsTicketTakeResult, type PerpsTransferResult, type PriceOhlc, type SearchHit, type TrackOutcome, type TrackSnapshot, type UiToCore } from '@improvedbroccoli/protocol';
import type { CandleService } from './candle-service';
import type { EventLiveService } from './events/event-live';
import type { LadderReadsService } from './events/ladder-reads';
import { PERP_ERRORS, type PerpService } from './perp-service';
import type { PerpsCloseResult } from './perps/closer';
import { PERPS_MARKETS } from './perps/limits';
import type { PerpsSide, PerpsSidePlaceResult } from './perps/side';
import type { PerpsSubaccountTransfer } from './perps/subaccount-transfer';
import { KalshiHttpError } from './kalshi/client';
import { askOf, bidOf } from './kalshi/quote-sides';
import type { Candle, Ohlc } from './kalshi/types';
import { finestStep } from './pricing/ticks';
import type { MarketContext } from './storage/catalog-store';
import type { AsyncApi, StoreApi } from './storage/rpc';
import { SettingsError, type SettingsStore } from './settings-store';
import { WorkspaceError, type WorkspaceStore } from './workspace-store';
import type { AccountViewService } from './account/account-view';
import type { TicketService } from './ticket/ticket-service';
import type { AccountReads } from './value/account-reads';
import { ProbabilitiesError, notReadyMessage, type OwnerProbabilities } from './value/owner-probabilities';
import { FollowedSeriesError, MAX_FOLLOWED_SERIES, type FollowedSeriesStore } from './track/followed-series-store';
import { MAX_RECORDED, WatchlistError, type WatchlistStore } from './watchlist-store';

/** The most requests one page may have in flight. Beyond this, a request is answered with "busy". */
export const MAX_ACTIVE_REQUESTS = 32;
/** The most ticket previews one page may have in flight (KaDesk's decision 47): a pool of their own, so previews never crowd out the orders. Beyond it, an error answer. */
export const MAX_TICKET_PREVIEWS = 4;
/**
 * The most ticket order requests (place, take, cancel, move, close, put back, and the perps take and Close) one page may have in flight: a pool of
 * their own, which no other request can fill. The perps positions read is no order: it is in the general pool, one at a time.
 */
export const MAX_TICKET_ORDERS = 8;
/** The most bars one candles request may ask for on this channel; the chart needs a few thousand. */
export const MAX_BARS_PER_REQUEST_FROM_UI = 50_000;

/** The live side: the hub, as the channel sees it. */
export interface LiveService {
  subscribe(id: number, spec: { ticker: string; periodMinutes: Period; book: boolean; bars?: boolean; bookLevels?: number; record?: boolean }, push: (message: CoreToUi) => void): () => void;
  onFeedState(listener: (state: FeedState, detail: string) => void): () => void;
}

/** The status stream: the status hub, as the channel sees it. */
export interface StatusService {
  subscribe(id: number, push: (message: CoreToUi) => void): () => void;
}

/** The most status subscriptions one page may hold (the status bar has one). */
export const MAX_STATUS_SUBSCRIPTIONS = 4;

/** The most ticket-state subscriptions one page may hold (10 event tabs and the Account tab, with one to spare; the page phase raised it from 4). */
export const MAX_TICKET_SUBSCRIPTIONS = 12;
/** What the page is told when the ticket service doesn't exist (not built yet, failed to build, or a simulated run). */
const TICKET_UNAVAILABLE = 'the ticket is not available';
/**
 * The perps ticket's fixed words (decision 46): no perps side, a ticker that is no perps market, a positions read that failed, and a positions read
 * asked while the channel's one is still in flight.
 */
const PERPS_UNAVAILABLE = 'unavailable';
const NOT_A_PERPS_MARKET = 'not-a-perps-market';
const PERPS_READ_FAILED = 'read-failed';
const PERPS_READ_BUSY = 'busy';
/** The most account-view subscriptions one page may hold (step 14: the panel has one; a few more allow for a second window). */
export const MAX_ACCOUNT_SUBSCRIPTIONS = 4;
/** What the page is told when the account view doesn't exist (not built yet, failed to build, or a simulated run). */
const ACCOUNT_UNAVAILABLE = 'the account view is not available';

/**
 * The most live subscriptions one page may hold: the chart, book and depth panels (a few each), and a watchlist's rows (at most
 * 50 live rows a list, one subscription each, with no bar and no book). An event subscription counts as one of them, whatever the
 * number of its markets.
 */
export const MAX_LIVE_SUBSCRIPTIONS = 100;

export interface DataChannelServices {
  store: Pick<AsyncApi<StoreApi>, 'searchMarkets' | 'browseMarkets' | 'catalogCategories' | 'marketRows' | 'getBand' | 'seriesRef' | 'seriesOpenEvents'>;
  candles: Pick<CandleService, 'load' | 'market'>;
  /** True while the catalog in this environment has never finished a sync, or a full sync is running (a search answer says so, so a short or empty answer isn't taken for the whole truth). */
  catalogFilling: () => Promise<boolean>;
}

export interface DataChannelOptions {
  /** Where replies go. */
  send: (message: CoreToUi) => void;
  /** The live hub, if it exists (it does as soon as the core starts). */
  live?: LiveService;
  /** Live data for whole events, if it exists. */
  events?: EventLiveService;
  /** The event ladder's reads: an event's probability history, and a series' open and upcoming events for the series panel. They need Kalshi, not storage. */
  ladder?: LadderReadsService;
  /**
   * The perp reads (the chart phase; read-only): a market with its funding estimate, its candles, its book, and the search's perps. They need Kalshi,
   * not the storage. Read at each request; undefined until the core has built them (a request is then answered with its own result and an error,
   * and a search with no perps).
   */
  perps?: Pick<PerpService, 'market' | 'candles' | 'book' | 'search'>;
  /** The services; undefined until the core has been initialized. */
  services: () => DataChannelServices | undefined;
  /** The watchlists: a file in the data folder, needing no storage worker. Undefined until the core has been initialized. */
  watchlists?: () => Pick<WatchlistStore, 'get' | 'create' | 'rename' | 'delete' | 'add' | 'remove' | 'setRecord' | 'setVisible'> | undefined;
  /** The followed series: a file in the data folder, like the watchlists. Undefined until the core has been initialized. */
  followed?: () => Pick<FollowedSeriesStore, 'get' | 'set'> | undefined;
  /**
   * The owner's probabilities and the fair-probability method: a file in the data folder. Undefined until the core has
   * been initialized. A save is answered with an error while the file is not `ready` (it could not be read yet); the Mine column is not
   * editable then either, so this is only the backstop.
   */
  probabilities?: () => Pick<OwnerProbabilities, 'state' | 'setValues' | 'setMethod'> | undefined;
  /**
   * The account's reads: a `value-refresh` asks them to read the portfolio value and the event's positions again. They need
   * Kalshi and the read key, not the storage. Undefined until the core has built them; the request is then answered with an error.
   */
  account?: () => Pick<AccountReads, 'refresh'> | undefined;
  /**
   * A series' track record: its stored snapshots and the settled outcomes of their events. It needs Kalshi and the
   * storage worker, so the core builds it (`createTrackRecordReader`); the channel only passes the cancel's signal on. A failed
   * outcomes read is the reader's to answer as `failed`; any other failure is the request's.
   */
  trackRecord?: {
    read(seriesTicker: string, signal: AbortSignal): Promise<{ snapshots: TrackSnapshot[]; truncated: boolean; outcomes: TrackOutcome[]; outcomesRead: 'read' | 'partial' | 'failed'; skipped: number }>;
  };
  /** The settings: a file in the data folder. Undefined until the core has been initialized. */
  settings?: () => Pick<SettingsStore, 'get' | 'save'> | undefined;
  /** The workspace (the page's open event tabs): a file in the environment's folder. Undefined until the core has been initialized. */
  workspace?: () => Pick<WorkspaceStore, 'get' | 'save'> | undefined;
  /**
   * The owner's fills in one market at or after a time (Unix seconds), oldest first, at most `MAX_OWNER_FILLS`: a read of the ledger. Undefined
   * until the ledger can be read (and in a simulated run with none); the request is then answered with an error. Account data: never logged.
   */
  fills?: (ticker: string, fromTs: number) => Promise<OwnerFill[]> | undefined;
  /**
   * The Records section's reads (Kenning's decisions 65 to 67; the core's `createRecordsReads`): the ledger export, the records backfill, a tax year's figures and the interest,
   * the check against Kalshi's file and the Form 8949 export. Read at each request; undefined, or a read answering undefined (the ledger not ready, the backfill not built),
   * and the request is answered with an error. Account data: never logged.
   */
  records?: () => RecordsReads | undefined;
  /** Told the settings after every load and every save that the file accepted (and the notice, if the file was damaged): the recorder takes its numbers from them. */
  onSettings?: (settings: AppSettings, notice?: 'restored-from-backup' | 'started-empty') => void;
  /** Told the markets that are recorded because of a flag, after every watchlist change that may have altered them. */
  onRecorded?: (tickers: string[]) => void;
  /** The status stream; undefined if there is none. */
  status?: StatusService;
  /**
   * The minimal ticket (KaDesk's decision 47): the core's ticket service. Undefined until the core has built it (and never in a simulated run); every ticket
   * request is then answered with an error and nothing reaches an order. Read at each request.
   */
  ticket?: TicketService;
  /**
   * The small perps ticket's side (decision 46, 99a and 100a): the core's perps side. Undefined until the core has built it (and never in a simulated
   * run); a perps take or Close is then refused `unavailable` and a position read answers that error, and nothing reaches an order. Read at each request.
   */
  perpsSide?: Pick<PerpsSide, 'place' | 'close' | 'positionsIn'>;
  /**
   * The perps cash move between the perps primary and the app's perps subaccount (decision 50, 118a): the core's transfer. Undefined until the core has
   * built it (and never in a simulated run); a `ticket-perps-transfer` is then refused `unavailable` and nothing is sent. Read at each request.
   */
  perpsTransfer?: Pick<PerpsSubaccountTransfer, 'move'>;
  /**
   * The app's perps subaccount and the cash on each side of a move (decision 50), read fresh at each ask; it rejects when the read fails. Undefined until
   * the core has built it (and never in a simulated run); a `perps-subaccount-read` is then answered `unavailable`. Read at each request.
   */
  perpsSubaccountView?: () => Promise<PerpsSubaccountView>;
  /**
   * The account-wide orders and positions panel's view (step 14): the core's account view service. Undefined until the core has built it (and never in a
   * simulated run); an `account-subscribe` is then answered with an error. Read at each request.
   */
  accountView?: AccountViewService;
  /**
   * Told each subscription message of the page (the eight types in `PAGE_SUBSCRIPTION_TYPES`, never a request, a ticket place, cancel or Close, or the status stream) the moment the channel
   * has parsed and taken it in, before it is handled: the core records it for the replay (KaDesk's decision 66). A throw from it is caught and changes nothing.
   */
  onPageSubscription?: (message: UiToCore) => void;
  /** Called with the reason for every message that was dropped. */
  onDrop?: (reason: string) => void;
  /** Called with a short description of a request that failed unexpectedly. */
  onFailure?: (description: string) => void;
}

/** A quote side's OHLC with Kalshi's empty-book placeholders (a $0 bid, a $1 ask) made null. */
function sideOhlc(o: Ohlc, side: (price: number | null) => number | null): PriceOhlc {
  return { open: side(o.open), high: side(o.high), low: side(o.low), close: side(o.close) };
}

export function barOf(c: Candle): Bar {
  return {
    time: c.openTs,
    open: c.price.open,
    high: c.price.high,
    low: c.price.low,
    close: c.price.close,
    previous: c.price.previous,
    volume: c.volume,
    bid: sideOhlc(c.yesBid, bidOf),
    ask: sideOhlc(c.yesAsk, askOf),
    openInterest: c.openInterest,
  };
}

export function infoOf(ctx: MarketContext): MarketInfo {
  const m = ctx.market;
  return {
    ticker: m.ticker,
    eventTicker: m.eventTicker,
    title: m.title,
    yesSubTitle: m.yesSubTitle,
    eventTitle: ctx.event?.title ?? null,
    seriesTitle: ctx.series?.title ?? null,
    category: ctx.event?.category || ctx.series?.category || null,
    status: m.status,
    openTs: m.openTs,
    closeTs: m.closeTs,
    expirationTs: m.expirationTs,
    settlementTs: m.settlementTs,
    result: m.result || null,
    lastPrice: m.lastPrice,
    yesBid: m.yesBid,
    yesAsk: m.yesAsk,
    volume: m.volume,
    volume24h: m.volume24h,
    openInterest: m.openInterest,
    tickStep: finestStep(m.priceRanges),
    syncedAt: ctx.syncedAt,
    stale: ctx.stale,
  };
}

/** The candle service's own RangeError messages. They contain no Kalshi text. */
const OWN_RANGE_ERRORS =
  /^(a ticker is required|period must be one of [0-9, ]+ minutes|fromTs must be an integer before toTs|more than [0-9]+ bars requested)$/;

/**
 * What the failure log says about an error: its class name, and its code when it is a plain errno code ("EPERM", "EBUSY"), so a
 * failed file write says what went wrong. Nothing else of the error goes in (its text can hold a path, a ticker or a value, and
 * other kinds of code, such as an API's own, are not errno codes).
 */
export function failureName(err: unknown): string {
  if (!(err instanceof Error)) return 'error';
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^E[A-Z]{2,14}$/.test(code) ? `${err.name} ${code}` : err.name;
}

/**
 * The read's answer, or a rejection with the signal's reason the moment the signal aborts, whichever comes first. A read that settles after that is ignored (its own rejection is
 * handled here too, so it never goes unhandled), and the listener is taken off once either has happened.
 */
function untilAborted<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      read.catch(() => undefined);
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    read.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** What a Kalshi 404 means for the request that met it, in our own fixed words. Market and candle requests (and anything else) keep the market wording. */
function describeNotFound(requestType: string | undefined): string {
  if (requestType === 'series-events' || requestType === 'event-history') return 'Kalshi has no such series or event';
  if (requestType === 'track-record') return 'Kalshi has no such series';
  return 'Kalshi has no such market or candles';
}

/** What the UI is told when a request fails: our own words, never Kalshi's response text. `requestType` is the failed request's type, which says what a 404 was about. */
export function describeError(err: unknown, requestType?: string): string {
  if (err instanceof KalshiHttpError) {
    if (err.status === 404) return describeNotFound(requestType);
    if (err.status === 429) return 'Kalshi is rate limiting requests; try again shortly';
    return `Kalshi returned an error (${err.status})`;
  }
  if (err instanceof WatchlistError || err instanceof SettingsError || err instanceof WorkspaceError || err instanceof FollowedSeriesError || err instanceof ProbabilitiesError) return err.message; // fixed phrases of our own
  // Only our own validation messages are passed on; any other RangeError (money.ts quotes values) is not.
  if (err instanceof RangeError && OWN_RANGE_ERRORS.test(err.message)) return err.message;
  if (err instanceof Error) {
    if (err.message === 'storage is unavailable') return 'storage is not running';
    if (err.message.startsWith('combo markets')) return 'combo markets are not supported';
    if (err.message.includes('fetch failed')) return 'could not reach Kalshi';
  }
  return 'the request failed';
}

/** The small perps ticket's three requests (decision 46), and the event ticket's (KaDesk's decision 47). */
type PerpsTicketRequest = Extract<UiToCore, { type: 'ticket-perps-take' | 'ticket-perps-close' | 'ticket-perps-position' }>;
/** The perps cash move (decision 50): a ticket request by its prefix, so it is in the order pool, but answered by the core's transfer. */
type PerpsTransferRequest = Extract<UiToCore, { type: 'ticket-perps-transfer' }>;
type EventTicketRequest = Exclude<Extract<UiToCore, { type: `ticket-${string}` }>, PerpsTicketRequest | PerpsTransferRequest>;

/** A perps take's outcome as the page is told it: the reason word, what filled and rests (never the order key or ID), Kalshi's code, or unknown. */
function perpsTakeResultOf(r: PerpsSidePlaceResult): PerpsTicketTakeResult {
  if (r.kind === 'refused') return { kind: 'refused', reason: r.reason };
  if (r.kind === 'placed') return { kind: 'placed', filled: r.filled, resting: r.resting };
  if (r.kind === 'not-placed') return { kind: 'not-placed', code: r.code };
  return { kind: 'unknown' };
}

/** A perps Close's outcome as the page is told it. */
function perpsCloseResultOf(r: PerpsCloseResult): PerpsTicketCloseResult {
  if (r.kind === 'closed') return { kind: 'closed' };
  if (r.kind === 'refused') return { kind: 'refused', reason: r.reason };
  return { kind: 'stopped' };
}

/** The page's subscription messages the core records (KaDesk's decision 66 point 1): the watches the window opens and ends. Nothing else (not a request). */
export const PAGE_SUBSCRIPTION_TYPES: ReadonlySet<string> = new Set([
  'live-subscribe',
  'live-unsubscribe',
  'event-subscribe',
  'event-unsubscribe',
  'account-subscribe',
  'account-unsubscribe',
  'ticket-subscribe',
  'ticket-unsubscribe',
]);

export class DataChannel {
  private readonly active = new Map<number, AbortController>();
  /** Live subscriptions, by the page's id, with the way to end each. */
  private readonly lives = new Map<number, () => void>();
  /** Status subscriptions, by the page's id, with the way to end each. */
  private readonly statuses = new Map<number, () => void>();
  /** Event subscriptions, by the page's id, with the way to end each. They share the live subscriptions' limit. */
  private readonly events = new Map<number, () => void>();
  /** Ticket-state subscriptions, by the page's id, with the way to end each. They have a limit of their own. */
  private readonly tickets = new Map<number, () => void>();
  /** Account-view subscriptions, by the page's id, with the way to end each. They have a limit of their own. */
  private readonly accounts = new Map<number, () => void>();
  /** The ticket requests in flight (they are also in `active`), by id, with the pool each counts toward. */
  private readonly ticketPools = new Map<number, 'preview' | 'order'>();
  /** The perps positions read in flight, by its controller: one at a time per channel, freed when it ends (an answer or a failure), never by a cancel. */
  private positionRead: AbortController | undefined;
  private readonly stopFeedState: (() => void) | undefined;
  private closed = false;
  /** Messages dropped so far. */
  dropped = 0;

  constructor(private readonly opts: DataChannelOptions) {
    // The page is told the state of the feed now and at every change, with or without a live subscription.
    this.stopFeedState = opts.live?.onFeedState((state, detail) => this.reply({ type: 'feed', state, detail }));
  }

  /** Handles one raw message from the UI. Never throws. */
  handle(raw: unknown): void {
    if (this.closed) return;
    const parsed = parseUiMessage(raw);
    if (!parsed.ok) {
      this.dropped += 1;
      this.opts.onDrop?.(parsed.reason);
      // A request with a sound type and id but a bad body is answered, so the panel doesn't wait for ever.
      // (Not if the id belongs to a request in flight or a running subscription: that reply would reach the wrong listener.)
      if (parsed.id !== undefined && !this.inUse(parsed.id)) this.reply({ type: 'error', id: parsed.id, message: 'invalid request' });
      return;
    }
    const msg = parsed.message;
    if (PAGE_SUBSCRIPTION_TYPES.has(msg.type)) this.tellSubscription(msg);
    if (msg.type === 'cancel') {
      this.active.get(msg.id)?.abort();
      return;
    }
    if (msg.type === 'live-unsubscribe') {
      this.endSubscription(this.lives, msg.id, 'live-unsubscribe');
      return;
    }
    if (msg.type === 'event-unsubscribe') {
      this.endSubscription(this.events, msg.id, 'event-unsubscribe');
      return;
    }
    if (msg.type === 'status-unsubscribe') {
      this.endSubscription(this.statuses, msg.id, 'status-unsubscribe');
      return;
    }
    if (msg.type === 'ticket-unsubscribe') {
      this.endSubscription(this.tickets, msg.id, 'ticket-unsubscribe');
      return;
    }
    if (msg.type === 'ticket-subscribe') {
      if (this.inUse(msg.id)) {
        this.dropped += 1;
        this.opts.onDrop?.(`ticket-subscribe: id ${msg.id} is already in use`);
        return;
      }
      const ticket = this.opts.ticket;
      if (!ticket || this.tickets.size >= MAX_TICKET_SUBSCRIPTIONS) {
        this.reply({ type: 'error', id: msg.id, message: ticket ? 'too many ticket subscriptions' : TICKET_UNAVAILABLE });
        return;
      }
      let end: () => void;
      try {
        end = ticket.subscribe(msg.ticker, (state) => this.reply({ type: 'ticket-state', id: msg.id, state }));
      } catch (err) {
        // `handle` must not throw (it runs in the port's message handler): the page is told, as for any request that failed.
        this.opts.onFailure?.(`ticket-subscribe: ${failureName(err)}`);
        this.reply({ type: 'error', id: msg.id, message: 'the request failed' });
        return;
      }
      this.tickets.set(msg.id, end);
      return;
    }
    if (msg.type === 'account-unsubscribe') {
      this.endSubscription(this.accounts, msg.id, 'account-unsubscribe');
      return;
    }
    if (msg.type === 'account-subscribe') {
      if (this.inUse(msg.id)) {
        this.dropped += 1;
        this.opts.onDrop?.(`account-subscribe: id ${msg.id} is already in use`);
        return;
      }
      const view = this.opts.accountView;
      if (!view || this.accounts.size >= MAX_ACCOUNT_SUBSCRIPTIONS) {
        this.reply({ type: 'error', id: msg.id, message: view ? 'too many account subscriptions' : ACCOUNT_UNAVAILABLE });
        return;
      }
      let end: () => void;
      try {
        end = view.subscribe((state) => this.reply({ type: 'account-state', id: msg.id, state }));
      } catch (err) {
        this.opts.onFailure?.(`account-subscribe: ${failureName(err)}`);
        this.reply({ type: 'error', id: msg.id, message: 'the request failed' });
        return;
      }
      this.accounts.set(msg.id, end);
      return;
    }
    if (msg.type === 'status-subscribe') {
      if (this.inUse(msg.id)) {
        this.dropped += 1;
        this.opts.onDrop?.(`status-subscribe: id ${msg.id} is already in use`);
        return;
      }
      if (!this.opts.status || this.statuses.size >= MAX_STATUS_SUBSCRIPTIONS) {
        this.reply({ type: 'error', id: msg.id, message: this.opts.status ? 'too many status subscriptions' : 'the status is not available' });
        return;
      }
      let end: () => void;
      try {
        end = this.opts.status.subscribe(msg.id, (m) => this.reply(m));
      } catch (err) {
        // `handle` must not throw (it runs in the port's message handler): the page is told, as for any request that failed.
        this.opts.onFailure?.(`status-subscribe: ${failureName(err)}`);
        this.reply({ type: 'error', id: msg.id, message: 'the request failed' });
        return;
      }
      this.statuses.set(msg.id, end);
      return;
    }
    if (msg.type === 'live-subscribe') {
      if (this.inUse(msg.id)) {
        this.dropped += 1;
        this.opts.onDrop?.(`live-subscribe: id ${msg.id} is already in use`);
        return;
      }
      if (!this.opts.live || this.liveCount >= MAX_LIVE_SUBSCRIPTIONS) {
        this.reply({ type: 'error', id: msg.id, message: this.opts.live ? 'too many live subscriptions' : 'live data is not available' });
        return;
      }
      let end: () => void;
      try {
        end = this.opts.live.subscribe(
          msg.id,
          { ticker: msg.ticker, periodMinutes: msg.periodMinutes, book: msg.book, ...(msg.bars !== undefined ? { bars: msg.bars } : {}), ...(msg.record !== undefined ? { record: msg.record } : {}), ...(msg.bookLevels !== undefined ? { bookLevels: msg.bookLevels } : {}) },
          (m) => this.reply(m),
        );
      } catch (err) {
        this.opts.onFailure?.(`live-subscribe: ${failureName(err)}`);
        this.reply({ type: 'error', id: msg.id, message: 'the request failed' });
        return;
      }
      this.lives.set(msg.id, end);
      return;
    }
    if (msg.type === 'event-subscribe') {
      if (this.inUse(msg.id)) {
        this.dropped += 1;
        this.opts.onDrop?.(`event-subscribe: id ${msg.id} is already in use`);
        return;
      }
      if (!this.opts.events || this.liveCount >= MAX_LIVE_SUBSCRIPTIONS) {
        this.reply({ type: 'error', id: msg.id, message: this.opts.events ? 'too many live subscriptions' : 'live data is not available' });
        return;
      }
      let end: () => void;
      try {
        end = this.opts.events.subscribe(msg.id, { eventTicker: msg.eventTicker, record: msg.record }, (m) => this.reply(m));
      } catch (err) {
        // `handle` must not throw (it runs in the port's message handler): the page is told, as for any request that failed.
        this.opts.onFailure?.(`event-subscribe: ${failureName(err)}`);
        this.reply({ type: 'error', id: msg.id, message: 'the request failed' });
        return;
      }
      this.events.set(msg.id, end);
      return;
    }
    if (this.inUse(msg.id)) {
      this.dropped += 1;
      this.opts.onDrop?.(`${msg.type}: id ${msg.id} is already in use`);
      return;
    }
    // The perps positions read, which the page polls: one at a time per channel. A second while one runs is answered busy at once, with no read and
    // no slot held, so a hung read never piles up.
    if (msg.type === 'ticket-perps-position' && this.positionRead !== undefined) {
      this.reply({ type: 'ticket-perps-position-result', id: msg.id, positions: null, error: PERPS_READ_BUSY });
      return;
    }
    // The ticket's requests (KaDesk's decision 47) have pools of their own and never count toward the 32; the other requests can't fill those pools.
    // The perps take and Close (decision 46) are in the order pool, by their prefix. The perps positions read is not: it is a read, in the 32 with the
    // other reads, so a hung one can never crowd out a take or a Close.
    const pool = msg.type === 'ticket-preview' ? 'preview' : msg.type.startsWith('ticket-') && msg.type !== 'ticket-perps-position' ? 'order' : undefined;
    if (pool === 'preview') {
      if (this.ticketInFlight('preview') >= MAX_TICKET_PREVIEWS) {
        this.reply({ type: 'error', id: msg.id, message: 'too many previews at once' });
        return;
      }
    } else if (pool === 'order') {
      if (this.ticketInFlight('order') >= MAX_TICKET_ORDERS) {
        this.reply({ type: 'error', id: msg.id, message: 'too many ticket requests at once; try again shortly' });
        return;
      }
    } else if (this.active.size - this.ticketPools.size >= MAX_ACTIVE_REQUESTS) {
      this.reply({ type: 'error', id: msg.id, message: 'too many requests at once; try again shortly' });
      return;
    }
    if (msg.type === 'candles' && (msg.toTs - msg.fromTs) / (msg.periodMinutes * 60) > MAX_BARS_PER_REQUEST_FROM_UI) {
      this.reply({ type: 'error', id: msg.id, message: 'that range holds too many bars' });
      return;
    }
    const controller = new AbortController();
    this.active.set(msg.id, controller);
    if (pool) this.ticketPools.set(msg.id, pool);
    if (msg.type === 'ticket-perps-position') this.positionRead = controller;
    void this.run(msg, controller.signal)
      .catch((err: unknown) => {
        if (controller.signal.aborted) return; // cancelled: no reply
        this.opts.onFailure?.(`${msg.type}: ${failureName(err)}`);
        this.reply({ type: 'error', id: msg.id, message: describeError(err, msg.type), ...(err instanceof KalshiHttpError && err.status === 404 ? { code: 'not-found' as const } : {}) });
      })
      .finally(() => {
        if (this.active.get(msg.id) === controller) {
          this.active.delete(msg.id);
          this.ticketPools.delete(msg.id);
        }
        if (this.positionRead === controller) this.positionRead = undefined;
      })
      // Last resort: a failure while reporting a failure must not become an unhandled rejection.
      .catch(() => undefined);
  }

  /** Requests being worked on right now (the ticket's included). */
  get inFlight(): number {
    return this.active.size;
  }

  /** Tells the hook a subscription message before it is handled; a throw changes nothing (one fixed line at most). */
  private tellSubscription(msg: UiToCore): void {
    try {
      this.opts.onPageSubscription?.(msg);
    } catch {
      try {
        this.opts.onFailure?.('page subscription hook failed');
      } catch {
        // a failing log must not matter
      }
    }
  }

  /** The ticket requests of one pool in flight right now. */
  private ticketInFlight(pool: 'preview' | 'order'): number {
    let n = 0;
    for (const p of this.ticketPools.values()) if (p === pool) n += 1;
    return n;
  }

  /** The page's live and event subscriptions together: they share one limit. */
  private get liveCount(): number {
    return this.lives.size + this.events.size;
  }

  /** An id the page is already using, for a request in flight or a subscription of any kind. */
  private inUse(id: number): boolean {
    return this.active.has(id) || this.lives.has(id) || this.statuses.has(id) || this.events.has(id) || this.tickets.has(id) || this.accounts.has(id);
  }

  /**
   * Ends one subscription of the given kind. The id is forgotten first, so it is free again even if `end` throws, and a throw is logged,
   * never raised: `handle` runs in the port's message listener. An id that is unknown, or belongs to another kind, ends nothing.
   */
  private endSubscription(map: Map<number, () => void>, id: number, what: string): void {
    const end = map.get(id);
    if (end === undefined) return;
    map.delete(id);
    try {
      end();
    } catch {
      this.opts.onFailure?.(`${what}: ending the subscription failed`);
    }
  }

  /** Cancels everything in flight and ignores later messages (the port went away). */
  close(): void {
    this.closed = true;
    for (const c of this.active.values()) c.abort();
    this.active.clear();
    this.ticketPools.clear();
    this.positionRead = undefined;
    // Every one is ended even if one of them throws: a subscription left running would go on for a page that is gone.
    const ends = [...this.lives.values(), ...this.statuses.values(), ...this.events.values(), ...this.tickets.values(), ...this.accounts.values()];
    this.lives.clear();
    this.statuses.clear();
    this.events.clear();
    this.tickets.clear();
    this.accounts.clear();
    for (const end of ends) {
      try {
        end();
      } catch {
        this.opts.onFailure?.('close: ending a subscription failed');
      }
    }
    try {
      this.stopFeedState?.();
    } catch {
      this.opts.onFailure?.('close: ending the feed state failed');
    }
  }

  /**
   * A perps alert to the page (decisions 38 and 45): a push with no id, as the feed's state is. Nothing once the channel is closed; never throws (a send
   * that throws is one fixed line).
   */
  perpsAlert(what: PerpsAlertKind): void {
    try {
      this.reply({ type: 'perps-alert', what });
    } catch {
      try {
        this.opts.onFailure?.('perps-alert: the push failed');
      } catch {
        // a failing log must not matter
      }
    }
  }

  private reply(message: CoreToUi): void {
    if (!this.closed) this.opts.send(message);
  }

  private async run(
    m: Exclude<UiToCore, { type: 'cancel' | 'live-subscribe' | 'live-unsubscribe' | 'event-subscribe' | 'event-unsubscribe' | 'status-subscribe' | 'status-unsubscribe' | 'ticket-subscribe' | 'ticket-unsubscribe' | 'account-subscribe' | 'account-unsubscribe' }>,
    signal: AbortSignal,
  ): Promise<void> {
    // The perps ticket's requests go to the perps side, not the event ticket service, so they work without it (decision 46).
    if (m.type === 'ticket-perps-take' || m.type === 'ticket-perps-close' || m.type === 'ticket-perps-position') {
      await this.runPerpsTicket(m);
      return;
    }
    // The perps cash move and the perps subaccount's read (decision 50) go to the core's transfer and view, never the event ticket service.
    if (m.type === 'ticket-perps-transfer') {
      await this.runPerpsTransfer(m);
      return;
    }
    if (m.type === 'perps-subaccount-read') {
      await this.runPerpsSubaccountRead(m, signal);
      return;
    }
    // The ticket's requests need neither the storage nor the catalog: they go to the ticket service, which reads Kalshi itself.
    if (m.type.startsWith('ticket-')) {
      await this.runTicket(m as EventTicketRequest);
      return;
    }
    if (m.type.startsWith('watchlist-')) {
      await this.runWatchlist(m as Extract<UiToCore, { type: `watchlist-${string}` }>);
      return;
    }
    if (m.type.startsWith('settings-')) {
      await this.runSettings(m as Extract<UiToCore, { type: `settings-${string}` }>);
      return;
    }
    if (m.type === 'workspace-load' || m.type === 'workspace-save') {
      await this.runWorkspace(m);
      return;
    }
    if (m.type === 'fills') {
      await this.runFills(m, signal);
      return;
    }
    if (isRecordsRequest(m)) {
      await answerRecordsRequest(m, this.opts.records?.(), (msg) => this.reply(msg), signal);
      return;
    }
    if (m.type === 'followed-load' || m.type === 'followed-set') {
      await this.runFollowed(m);
      return;
    }
    if (m.type === 'probabilities-set' || m.type === 'probabilities-method') {
      await this.runProbabilities(m);
      return;
    }
    // The value refresh reads Kalshi through the account's reads, so it doesn't wait for the services either.
    if (m.type === 'value-refresh') {
      await this.runValueRefresh(m, signal);
      return;
    }
    // The track record reads the storage and Kalshi itself, so it doesn't wait for the services either.
    if (m.type === 'track-record') {
      await this.runTrackRecord(m, signal);
      return;
    }
    // The ladder's reads go to Kalshi and need no storage, so they don't wait for the services.
    // A series' panel (Kenning's decision 63) is read from Kalshi too, and the series' title comes from the catalog when it is up.
    if (m.type === 'series-events' || m.type === 'event-history') {
      await this.runLadder(m, signal);
      return;
    }
    // The perp reads go to Kalshi and need no storage either.
    if (m.type === 'perp-market' || m.type === 'perp-candles' || m.type === 'perp-book') {
      await this.runPerp(m, signal);
      return;
    }
    const services = this.opts.services();
    if (!services) throw new Error('storage is unavailable');
    switch (m.type) {
      case 'search': {
        const found = await services.store.searchMarkets(m.text, m.limit);
        const filling = await services.catalogFilling();
        // The series the text names (Kenning's decision 63): a failed look leaves the search whole, with no series.
        const series = await services.store.seriesRef(m.text).catch(() => null);
        if (signal.aborted) return;
        const hits: SearchHit[] = found.map((h) => ({
          ticker: h.ticker,
          eventTicker: h.eventTicker,
          title: h.title,
          yesSubTitle: h.yesSubTitle,
          status: h.status,
          volume24h: h.volume24h,
          closeTs: h.closeTs,
          eventTitle: h.eventTitle,
        }));
        this.reply({ type: 'search-result', id: m.id, hits, filling, series, perps: this.perpHits(m.text) });
        return;
      }
      case 'series-open-events': {
        // A followed series' open events in the catalog (Kenning's decision 63); `filling` tells a short answer from a complete one.
        const { known, events } = await services.store.seriesOpenEvents(m.seriesTicker.toUpperCase());
        const filling = await services.catalogFilling();
        if (signal.aborted) return;
        this.reply({ type: 'series-open-events-result', id: m.id, known, events, filling });
        return;
      }
      case 'browse': {
        const page = await services.store.browseMarkets({ text: m.text, category: m.category, status: m.status, closing: m.closing, sort: m.sort, offset: m.offset, limit: m.limit }, Math.floor(Date.now() / 1000));
        if (signal.aborted) return;
        this.reply({ type: 'browse-result', id: m.id, rows: page.rows, hasMore: page.hasMore });
        return;
      }
      case 'categories': {
        const categories = await services.store.catalogCategories();
        if (signal.aborted) return;
        this.reply({ type: 'categories-result', id: m.id, categories });
        return;
      }
      case 'market-rows': {
        const rows = await services.store.marketRows(m.tickers);
        if (signal.aborted) return;
        this.reply({ type: 'market-rows-result', id: m.id, rows });
        return;
      }
      case 'band': {
        const band = await services.store.getBand(m.ticker, m.fromTs, m.toTs, m.periodMinutes);
        if (signal.aborted) return;
        this.reply({ type: 'band-result', id: m.id, ticker: m.ticker, periodMinutes: m.periodMinutes, points: band.points, truncated: band.truncated });
        return;
      }
      case 'market': {
        const { context, refreshed } = await services.candles.market(m.ticker, { refresh: m.refresh, signal });
        if (signal.aborted) return;
        this.reply({ type: 'market', id: m.id, market: infoOf(context), refreshed });
        return;
      }
      case 'candles': {
        const candles = await services.candles.load(
          { ticker: m.ticker, periodMinutes: m.periodMinutes, fromTs: m.fromTs, toTs: m.toTs },
          undefined,
          signal,
        );
        if (signal.aborted) return;
        this.reply({ type: 'candles', id: m.id, ticker: m.ticker, periodMinutes: m.periodMinutes, bars: candles.map(barOf) });
        return;
      }
    }
  }

  /**
   * The ticket's seven requests (KaDesk's decision 47; the move, fluffyfiesta's decision 29 point 1), each answered with its own `*-result`. The service never rejects; if it does anyway, the page is told the request's own
   * "unknown" result (a place, a take, a move or a close `unknown`, a cancel `not-confirmed`, a put-back `refused`, a preview `unavailable`) and the failure is logged without its text. A `cancel` from the page does not drop the answer: a place, a cancel, a move or a close that went to Kalshi is
   * told to the page whatever it asked meanwhile (the order is not undone by it). A take and a Close are each the owner's one press (fluffyfiesta's decision 15,
   * cut 1): the parser refuses either message while it still carries `press`.
   */
  private async runTicket(m: EventTicketRequest): Promise<void> {
    const ticket = this.opts.ticket;
    if (!ticket) {
      this.reply({ type: 'error', id: m.id, message: TICKET_UNAVAILABLE });
      return;
    }
    try {
      switch (m.type) {
        case 'ticket-preview':
          this.reply({ type: 'ticket-preview-result', id: m.id, preview: await ticket.preview(m.intent, m.take === true) });
          return;
        case 'ticket-place':
          // The post-only toggle as the validator let it through (fluffyfiesta's decision 15, cut 4): absent is undefined, which the service sends post-only.
          this.reply({ type: 'ticket-place-result', id: m.id, result: await ticket.place(m.intent, m.postOnly) });
          return;
        case 'ticket-take':
          this.reply({ type: 'ticket-take-result', id: m.id, result: await ticket.take(m.intent) });
          return;
        case 'ticket-cancel':
          this.reply({ type: 'ticket-cancel-result', id: m.id, result: await ticket.cancel(m.orderKey) });
          return;
        case 'ticket-amend':
          // The move's three fields as the validator let them through (fluffyfiesta's decisions 29 point 1 and 30): the market and the book side are the stored order's.
          this.reply({ type: 'ticket-amend-result', id: m.id, result: await ticket.amend(m.orderKey, m.price, m.count) });
          return;
        case 'ticket-close':
          this.reply({ type: 'ticket-close-result', id: m.id, result: await ticket.close(m.ticker) });
          return;
        case 'ticket-put-back':
          this.reply({ type: 'ticket-put-back-result', id: m.id, result: await ticket.putBack(m.ticker) });
          return;
        default:
          // Not reachable (the parser knows no other ticket request): fail closed all the same.
          this.reply({ type: 'error', id: (m as { id: number }).id, message: 'invalid request' });
      }
    } catch (err) {
      try {
        this.opts.onFailure?.(`${m.type}: ${failureName(err)}`);
      } catch {
        // A logger that throws must not turn the answer below into the run's bare error, which the page would read as "not sent".
      }
      // Answered with the request's own result, never a bare error: a place or a close that threw may have gone out, so the page must be told "unknown".
      switch (m.type) {
        case 'ticket-place':
          this.reply({ type: 'ticket-place-result', id: m.id, result: { kind: 'unknown' } });
          return;
        case 'ticket-close':
          this.reply({ type: 'ticket-close-result', id: m.id, result: { kind: 'unknown', putBack: 0 } });
          return;
        case 'ticket-take':
          this.reply({ type: 'ticket-take-result', id: m.id, result: { kind: 'unknown' } });
          return;
        case 'ticket-cancel':
          this.reply({ type: 'ticket-cancel-result', id: m.id, result: { kind: 'not-confirmed' } });
          return;
        case 'ticket-amend':
          // A move that threw may have gone out: unknown, never refused.
          this.reply({ type: 'ticket-amend-result', id: m.id, result: { kind: 'unknown' } });
          return;
        case 'ticket-put-back':
          this.reply({ type: 'ticket-put-back-result', id: m.id, result: { kind: 'refused', reason: 'unknown' } });
          return;
        case 'ticket-preview':
          this.reply({ type: 'ticket-preview-result', id: m.id, preview: { kind: 'unavailable', reason: 'failed' } });
          return;
        default:
          this.reply({ type: 'error', id: (m as { id: number }).id, message: 'the request failed' });
      }
    }
  }

  /**
   * The small perps ticket's three requests (decision 46: takes only until step 6, 100a), each answered with its own `*-result`, with or without the
   * event ticket service. The take and the Close count toward the ticket's order pool (by their prefix); the positions read is in the general pool, one
   * at a time per channel (a second meanwhile is answered `busy` in `handle`). A `cancel` from the page never drops their answer: a take or a Close that
   * went to Kalshi is told to the page whatever it asked meanwhile. A ticker that is no perps market is refused here, before the side. The side never
   * rejects a take or a Close; if one throws or rejects anyway, the page is told `unknown` (it may have gone) and the failure is logged without its text.
   * A positions read that fails, or a stopped side's, is answered `read-failed`, with the same line.
   */
  private async runPerpsTicket(m: PerpsTicketRequest): Promise<void> {
    const side = this.opts.perpsSide;
    const ticker = m.type === 'ticket-perps-take' ? m.intent.ticker : m.ticker;
    if (!side) {
      this.refusePerps(m, PERPS_UNAVAILABLE);
      return;
    }
    if (!PERPS_MARKETS.includes(ticker)) {
      this.refusePerps(m, NOT_A_PERPS_MARKET);
      return;
    }
    if (m.type === 'ticket-perps-take') {
      const i = m.intent;
      let result: PerpsTicketTakeResult;
      try {
        result = perpsTakeResultOf(await side.place({ ticker: i.ticker, side: i.side, count: i.count, price: i.price, take: true, stop: { kind: 'bracket', stopLossPrice: i.stopLossPrice, takeProfitPrice: null } }));
      } catch (err) {
        this.perpsFailure(m.type, err);
        result = { kind: 'unknown' };
      }
      this.reply({ type: 'ticket-perps-take-result', id: m.id, result });
      return;
    }
    if (m.type === 'ticket-perps-close') {
      let result: PerpsTicketCloseResult;
      try {
        result = perpsCloseResultOf(await side.close(ticker));
      } catch (err) {
        this.perpsFailure(m.type, err);
        result = { kind: 'unknown' };
      }
      this.reply({ type: 'ticket-perps-close-result', id: m.id, result });
      return;
    }
    let positions: PerpsTicketPosition[] | null;
    let error: string | null = null;
    try {
      positions = (await side.positionsIn(ticker)).map((p) => ({ position: p.position, subaccountType: p.subaccountType }));
    } catch (err) {
      this.perpsFailure(m.type, err);
      positions = null;
      error = PERPS_READ_FAILED;
    }
    this.reply({ type: 'ticket-perps-position-result', id: m.id, positions, error });
  }

  /**
   * A perps cash move (decision 50, 118a), answered with `ticket-perps-transfer-result`. In the ticket's order pool (by its prefix), and never dropped by
   * a `cancel` from the page: a move that went to Kalshi is told whatever the page asked meanwhile. With no transfer it is refused `unavailable` and
   * nothing is sent. The transfer never rejects; if it throws or rejects anyway, the page is told `unknown` (it may have gone) and the failure is logged
   * without its text.
   */
  private async runPerpsTransfer(m: PerpsTransferRequest): Promise<void> {
    const transfer = this.opts.perpsTransfer;
    if (!transfer) {
      this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result: { kind: 'refused', reason: PERPS_UNAVAILABLE } });
      return;
    }
    let result: PerpsTransferResult;
    try {
      result = await transfer.move(m.direction, m.amountCents);
    } catch (err) {
      this.perpsFailure(m.type, err);
      result = { kind: 'unknown' };
    }
    this.reply({ type: 'ticket-perps-transfer-result', id: m.id, result });
  }

  /**
   * The app's perps subaccount and the cash on each side (decision 50), answered with `perps-subaccount-read-result`. A read: in the general pool, and a
   * cancel ends it with no reply, as the other reads. With no view it answers `unavailable`; a read that fails answers `read-failed`, with a fixed line.
   */
  private async runPerpsSubaccountRead(m: Extract<UiToCore, { type: 'perps-subaccount-read' }>, signal: AbortSignal): Promise<void> {
    const read = this.opts.perpsSubaccountView;
    if (!read) {
      this.reply({ type: 'perps-subaccount-read-result', id: m.id, view: null, error: PERPS_UNAVAILABLE });
      return;
    }
    let view: PerpsSubaccountView | null;
    let error: string | null = null;
    try {
      view = await untilAborted(read(), signal);
    } catch (err) {
      if (signal.aborted) return;
      this.perpsFailure(m.type, err);
      view = null;
      error = PERPS_READ_FAILED;
    }
    if (signal.aborted) return;
    this.reply({ type: 'perps-subaccount-read-result', id: m.id, view, error });
  }

  /** A perps ticket request refused before the side (no side, or no perps market): a take or a Close `refused` with the word, a positions read its error. */
  private refusePerps(m: PerpsTicketRequest, word: string): void {
    if (m.type === 'ticket-perps-take') this.reply({ type: 'ticket-perps-take-result', id: m.id, result: { kind: 'refused', reason: word } });
    else if (m.type === 'ticket-perps-close') this.reply({ type: 'ticket-perps-close-result', id: m.id, result: { kind: 'refused', reason: word } });
    else this.reply({ type: 'ticket-perps-position-result', id: m.id, positions: null, error: word });
  }

  /** A perps ticket request's failure line: the request's type and the error's class, never its text; a logger that throws changes nothing. */
  private perpsFailure(type: PerpsTicketRequest['type'] | PerpsTransferRequest['type'] | 'perps-subaccount-read', err: unknown): void {
    try {
      this.opts.onFailure?.(`${type}: ${failureName(err)}`);
    } catch {
      // A logger that throws must not turn the answer into the run's bare error, which the page would read as "not sent".
    }
  }

  /**
   * The event ladder's reads, and a series' panel's (Kenning's decision 63). A cancel stops the read through its signal, and the request ends at once, whether or not the read has noticed: its place among the requests in flight is freed
   * then, not when the read returns (a read waiting on Kalshi's retries could hold it for over a minute). A read that answers later is dropped. A failure is described with our own words
   * (`describeError`), never Kalshi's.
   */
  private async runLadder(m: Extract<UiToCore, { type: 'series-events' | 'event-history' }>, signal: AbortSignal): Promise<void> {
    const ladder = this.opts.ladder;
    if (!ladder || (m.type === 'series-events' && !ladder.seriesEvents)) {
      this.reply({ type: 'error', id: m.id, message: 'live data is not available' });
      return;
    }
    if (m.type === 'series-events') {
      // Kalshi's series tickers are upper case; the validator lets lower case through, so it is put right here (review, 2026-11-25).
      const { events, truncated, skipped } = await untilAborted(ladder.seriesEvents!(m.seriesTicker.toUpperCase(), signal), signal);
      // The series' catalog title, when the storage is up; a failed or missing look gives none (Kenning's decision 63).
      const series = await this.opts.services()?.store.seriesRef(m.seriesTicker).catch(() => null);
      if (signal.aborted) return;
      this.reply({ type: 'series-events-result', id: m.id, series: series ?? null, events, truncated, skipped });
      return;
    }
    const { markets, incomplete } = await untilAborted(ladder.eventHistory(m.seriesTicker, m.eventTicker, m.periodMinutes, m.fromTs, m.toTs, signal), signal);
    if (signal.aborted) return;
    this.reply({ type: 'event-history-result', id: m.id, eventTicker: m.eventTicker, periodMinutes: m.periodMinutes, markets, incomplete });
  }

  /**
   * The perp reads (the chart phase; read-only), each answered with its own result; a cancel ends the request at once, as the ladder's does, with no
   * reply. The service answers its failures as fixed phrases and never rejects but for the cancel.
   */
  private async runPerp(m: Extract<UiToCore, { type: 'perp-market' | 'perp-candles' | 'perp-book' }>, signal: AbortSignal): Promise<void> {
    const perps = this.opts.perps;
    const error = PERP_ERRORS.unavailable;
    if (m.type === 'perp-market') {
      const r = perps ? await untilAborted(perps.market(m.ticker, signal), signal) : { market: null, funding: null, error };
      if (!signal.aborted) this.reply({ type: 'perp-market-result', id: m.id, market: r.market, funding: r.funding, error: r.error });
    } else if (m.type === 'perp-candles') {
      const q = { ticker: m.ticker, periodMinutes: m.periodMinutes, fromTs: m.fromTs, toTs: m.toTs };
      const r = perps ? await untilAborted(perps.candles(q, signal), signal) : { bars: null, error };
      if (!signal.aborted) this.reply({ type: 'perp-candles-result', id: m.id, bars: r.bars, error: r.error });
    } else {
      const r = perps ? await untilAborted(perps.book(m.ticker, signal), signal) : { book: null, error };
      if (!signal.aborted) this.reply({ type: 'perp-book-result', id: m.id, book: r.book, error: r.error });
    }
  }

  /** The search's perps, from the service's list: none without the service, or if it throws, so the event hits are answered as they are. */
  private perpHits(text: string): PerpHit[] {
    try {
      return this.opts.perps?.search(text) ?? [];
    } catch {
      this.opts.onFailure?.('search: the perp list failed');
      return [];
    }
  }

  /**
   * The followed-series requests. Both are answered with the whole list. A follow is not cancelled once it has begun: it
   * is one small write, and half-applying it would leave the page asking again.
   */
  private async runFollowed(m: Extract<UiToCore, { type: 'followed-load' | 'followed-set' }>): Promise<void> {
    const store = this.opts.followed?.();
    if (!store) throw new FollowedSeriesError('followed series are not available yet');
    const all = m.type === 'followed-load' ? await store.get() : await store.set(m.seriesTicker, m.follow, Math.floor(Date.now() / 1000));
    this.reply({ type: 'followed', id: m.id, series: all.series, limit: MAX_FOLLOWED_SERIES, ...(all.notice ? { notice: all.notice } : {}) });
  }

  /**
   * The owner's probabilities and method. Neither waits for the services, like a follow. Nothing is saved while the file is not
   * `ready`: writing then could replace a file that only failed to be read. Not cancelled once begun, for the same reason as a follow:
   * one small write, and the page would only ask again. The new values reach the page through the event's push, not this answer.
   */
  private async runProbabilities(m: Extract<UiToCore, { type: 'probabilities-set' | 'probabilities-method' }>): Promise<void> {
    const store = this.opts.probabilities?.();
    if (!store) throw new ProbabilitiesError('your probabilities are not available yet');
    const state = store.state();
    if (state !== 'ready') throw new ProbabilitiesError(notReadyMessage(state));
    if (m.type === 'probabilities-set') await store.setValues(m.eventTicker, m.values);
    else await store.setMethod(m.eventTicker, m.method);
    this.reply({ type: 'probabilities-saved', id: m.id });
  }

  /**
   * Reads the portfolio value and the event's positions again, and answers when both have answered, with how each read
   * ended. A read that failed is not a failed request: the answer says so, and the event's push does too. A cancel drops
   * the answer; the reads themselves (a Refresh starts its own) are not stopped and finish anyway.
   */
  private async runValueRefresh(m: Extract<UiToCore, { type: 'value-refresh' }>, signal: AbortSignal): Promise<void> {
    const account = this.opts.account?.();
    if (!account) {
      this.reply({ type: 'error', id: m.id, message: 'the account reads are not available yet' });
      return;
    }
    const { portfolio, positions } = await account.refresh(m.eventTicker);
    if (signal.aborted) return;
    this.reply({ type: 'value-refreshed', id: m.id, portfolio, positions });
  }

  /** A series' track record. A cancel aborts the read; a failure is described with our own words (`describeError`), never Kalshi's. */
  private async runTrackRecord(m: Extract<UiToCore, { type: 'track-record' }>, signal: AbortSignal): Promise<void> {
    const reader = this.opts.trackRecord;
    if (!reader) {
      this.reply({ type: 'error', id: m.id, message: 'the track record is not available' });
      return;
    }
    const r = await reader.read(m.seriesTicker, signal);
    if (signal.aborted) return;
    this.reply({ type: 'track-record-result', id: m.id, seriesTicker: m.seriesTicker, snapshots: r.snapshots, truncated: r.truncated, outcomes: r.outcomes, outcomesRead: r.outcomesRead, skipped: r.skipped });
  }

  /** The settings requests. A save is not cancelled once it has begun. */
  private async runSettings(m: Extract<UiToCore, { type: `settings-${string}` }>): Promise<void> {
    const store = this.opts.settings?.();
    if (!store) throw new SettingsError('settings are not available yet');
    const snap = m.type === 'settings-load' ? await store.get() : await store.save(m.settings);
    // Applied after a load too: the start-up read may have failed, and what the page shows must be what the recorder uses (applying is idempotent).
    try {
      this.opts.onSettings?.(snap.settings, snap.notice);
    } catch {
      this.opts.onFailure?.('settings: applying the settings failed'); // the settings are saved; the request is not failed for it
    }
    this.reply({ type: 'settings', id: m.id, settings: snap.settings, ...(snap.notice ? { notice: snap.notice } : {}) });
  }

  /** The workspace requests. A save is not cancelled once it has begun. */
  private async runWorkspace(m: Extract<UiToCore, { type: 'workspace-load' | 'workspace-save' }>): Promise<void> {
    const store = this.opts.workspace?.();
    if (!store) throw new WorkspaceError('the workspace is not available yet');
    if (m.type === 'workspace-load') {
      const snap = await store.get();
      this.reply({ type: 'workspace', id: m.id, workspace: snap.workspace, ...(snap.notice ? { notice: snap.notice } : {}) });
      return;
    }
    await store.save(m.workspace);
    this.reply({ type: 'workspace-saved', id: m.id });
  }

  /** The owner's fills in a market, read from the ledger. A cancel drops the answer; the failure is described in our own words, and the fills are never logged. */
  private async runFills(m: Extract<UiToCore, { type: 'fills' }>, signal: AbortSignal): Promise<void> {
    const read = this.opts.fills?.(m.ticker, m.fromTs);
    if (!read) {
      this.reply({ type: 'error', id: m.id, message: 'the fills are not available' });
      return;
    }
    const fills = await read;
    if (signal.aborted) return;
    this.reply({ type: 'fills-result', id: m.id, ticker: m.ticker, fills });
  }

  /** The watchlist requests. Every one is answered with all the lists; a change that may alter what is recorded tells `onRecorded`. */
  private async runWatchlist(m: Extract<UiToCore, { type: `watchlist-${string}` }>): Promise<void> {
    const store = this.opts.watchlists?.();
    if (!store) throw new WatchlistError('watchlists are not available yet');
    let all: Awaited<ReturnType<typeof store.get>>;
    switch (m.type) {
      case 'watchlist-load':
        all = await store.get();
        break;
      case 'watchlist-create':
        all = await store.create(m.name);
        break;
      case 'watchlist-rename':
        all = await store.rename(m.name, m.newName);
        break;
      case 'watchlist-delete':
        all = await store.delete(m.name);
        break;
      case 'watchlist-add':
        all = await store.add(m.list, m.ticker);
        break;
      case 'watchlist-remove':
        all = await store.remove(m.list, m.ticker);
        break;
      case 'watchlist-record':
        all = await store.setRecord(m.list, m.ticker, m.record);
        break;
      case 'watchlist-visible':
        all = await store.setVisible(m.name, m.visible);
        break;
    }
    // What is recorded because of a flag may have changed (a flag, a removed market, a deleted list): the core is told every time, and
    // after a load too (the start-up read may have failed, and what the page shows ticked must be what is recorded; applying is idempotent).
    if (m.type !== 'watchlist-create' && m.type !== 'watchlist-rename' && m.type !== 'watchlist-visible') {
      try {
        this.opts.onRecorded?.(all.recorded);
      } catch {
        this.opts.onFailure?.('watchlist: applying the recorded markets failed'); // the change is saved; the request is not failed for it
      }
    }
    this.reply({ type: 'watchlists', id: m.id, lists: all.lists, recorded: all.recorded, recordLimit: MAX_RECORDED, ...(all.notice ? { notice: all.notice } : {}) });
  }
}
