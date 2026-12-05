/**
 * The window's data client: the requests and live subscriptions of phase 2's panels (the event grid, the ladder and the track
 * record) and the settings, over the page's one request client (docs/desktop.md, "The page's data client").
 *
 * - **A request waits for the core.** One made before the core has answered on the current port (the channel is `waiting` or
 *   `no-answer`) is held, and sent, in the order made, as soon as the channel is `connected` or `error` (`error`: the port is attached
 *   and the core answered the page's own `settings-load` with an error), so a panel that mounts before the port arrives still gets its
 *   answer. A request held for `HOLD_MS` without being sent fails with `no-port` and is never sent later.
 * - **Each request waits as long as its read needs** (`WAIT_MS`), counted from when it is sent, then fails with the request client's
 *   `timeout`: a store's answer, one read from Kalshi (a market, the value), or several Kalshi reads one after the other
 *   (an event's history, the track record).
 * - **`cancel` ends a request in the page:** its promise rejects with `RequestCancelled`, and a reply that comes later is dropped. A
 *   read that was sent is cancelled on the core too (the request client sends `cancel`): the reads that take the core's cancel (a market
 *   lookup, an event's history, the track record) stop at their next step; the others finish there, and their answer is
 *   dropped. A write is not cancelled on the core: one the core has begun is finished there.
 * - **`onCoreReset`** tells a listener when the channel moves into `waiting` from another status, which is each new port after an
 *   earlier one (a restarted core): what a panel read from the old core may be old, and a request in flight on the old port failed with
 *   `reset`. It is told when the new port arrives, before the new core answers, so it can't wipe a view the new core pushed first; a
 *   request a listener makes is held and sent once the new core has answered. It isn't told at the first port.
 *
 * It takes the request client and the channel's status as arguments, so it runs in Node tests; `data.ts` makes the page's one.
 */
import type {
  AccountReadState,
  AppSettings,
  Bar,
  ChartInterval,
  CoreToUi,
  EventHistoryMarket,
  EventHistoryPeriod,
  FairMethod,
  FollowedSeries,
  MarketInfo,
  OwnerFill,
  OwnerProbability,
  PerpBar,
  PerpBookView,
  PerpFunding,
  PerpPremium,
  PerpFundingView,
  PerpHit,
  PerpView,
  TrackOutcome,
  TrackSnapshot,
  Workspace,
  Drawing,
  DrawingAlert,
} from '@improvedbroccoli/protocol';
import { PERP_NOT_FOUND } from '@improvedbroccoli/protocol';
import type { ChannelStatus, Timers } from './data-port';
import { REQUEST_TIMEOUT_MS, RequestFailed, type EventLiveListener, type EventSpec, type RequestClient } from './request-client';

/** What a request ended by `cancel` rejects with. */
export class RequestCancelled extends Error {
  constructor() {
    super('The request was cancelled.');
    this.name = 'RequestCancelled';
  }
}

export const isCancelled = (err: unknown): boolean => err instanceof RequestCancelled;

/** A request on its way: its answer, and the way to stop waiting for it (safe to call at any time, and twice). */
export interface Pending<T> {
  promise: Promise<T>;
  cancel(): void;
}

/**
 * How long each kind of request waits for its reply, counted from when it is sent. A store's answer is quick. One Kalshi read can take
 * about 82 s in the worst case (5 tries of 15 s with a pause between them), so `kalshi` (a market, which reads Kalshi on a catalog miss
 * even without a refresh, the value refresh) gets 90 s. `long` is for a request that reads Kalshi more than once one
 * after the other: an event's history (up to two reads) and the track record (its outcomes in up to 100 requests).
 */
export const WAIT_MS = { store: REQUEST_TIMEOUT_MS, kalshi: 90_000, long: 180_000 } as const;

/** How long a request may be held, waiting for the core, before it fails with `no-port` (and is never sent later). */
export const HOLD_MS = 30_000;

/** The part of the request client the data client uses. */
export type DataRequests = Pick<RequestClient, 'request' | 'eventLive'>;

/** The channel's status, now and at every change (`channel.ts`'s `channelSnapshot` and `subscribeChannel`). */
export interface ChannelWatch {
  snapshot(): ChannelStatus;
  subscribe(listener: () => void): () => void;
}

type Draft = Parameters<RequestClient['request']>[0];
type ReplyOf<K extends CoreToUi['type']> = Extract<CoreToUi, { type: K }>;
type Notice = 'restored-from-backup' | 'started-empty';

/** What an event-history read answers: the period, each market's points, and whether some bars couldn't be read (the history may have holes). */
export interface EventHistoryReply {
  periodMinutes: EventHistoryPeriod;
  markets: EventHistoryMarket[];
  incomplete: boolean;
}

/** The followed series, oldest first, and how many may be followed. `notice`: the saved file was damaged. */
export interface FollowedReply {
  series: FollowedSeries[];
  limit: number;
  notice?: Notice;
}

/** What a track-record read answers: the stored snapshots, newest first, and the settled outcomes of their events (docs/track-record.md). */
export interface TrackRecordReply {
  seriesTicker: string;
  snapshots: TrackSnapshot[];
  /** More snapshots were stored than sent (the oldest are left out). */
  truncated: boolean;
  outcomes: TrackOutcome[];
  /** `failed`: Kalshi couldn't be read for the outcomes, so none is known; `partial`: some were read, older ones may be missing. */
  outcomesRead: 'read' | 'partial' | 'failed';
  /** Stored snapshots that couldn't be read and are left out. */
  skipped: number;
}

/** A perp's market read (the perp tab's `PerpTabData`): `market` null is "no such perp"; `funding` null when the estimate couldn't be read. */
export interface PerpMarketReply {
  market: PerpView | null;
  funding: PerpFundingView | null;
}

/** The settings, with the notice when the saved file was damaged. */
export interface SettingsReply {
  settings: AppSettings;
  notice?: Notice;
}

/** The saved workspace (null: none saved), with the notice when the saved file was damaged. */
export interface WorkspaceReply {
  workspace: Workspace | null;
  notice?: Notice;
}

/** An instrument's drawings and alerts, and the core's notice when its file was damaged or gone (until a save puts one back). */
export interface DrawingsReply {
  drawings: Drawing[];
  alerts: DrawingAlert[];
  notice?: Notice;
}

export interface DataClient {
  /** One market by exact ticker; with `refresh`, its quote is brought up to date from Kalshi. */
  getMarket(ticker: string, refresh: boolean): Pending<{ market: MarketInfo; refreshed: boolean }>;
  /** An event's probability history for the ladder's chart: each market's mid, one point per period slot in [fromTs, toTs). */
  getEventHistory(seriesTicker: string, eventTicker: string, periodMinutes: EventHistoryPeriod, fromTs: number, toTs: number): Pending<EventHistoryReply>;
  /** A market's candles for the chart: the bars that opened in [fromTs, toTs), oldest first (raw: `chart/bar-grid.ts` lays them on the grid). */
  getCandles(ticker: string, periodMinutes: ChartInterval, fromTs: number, toTs: number): Pending<Bar[]>;
  /** The owner's fills in one market since `fromTs` (at most 2,000, oldest first), from the core's ledger. Account data: the page shows it and never logs it. */
  getOwnerFills(ticker: string, fromTs: number): Pending<OwnerFill[]>;
  /** A perp's market and its funding estimate, read from Kalshi now; rejects with the core's fixed phrase when the read failed. */
  getPerpMarket(ticker: string): Pending<PerpMarketReply>;
  /** A perp's bars that opened in [fromTs, toTs) (Unix seconds), oldest first; rejects with the core's fixed phrase when the read failed. */
  getPerpCandles(ticker: string, periodMinutes: ChartInterval, fromTs: number, toTs: number): Pending<PerpBar[]>;
  /** A perp's book, each side best first; rejects with the core's fixed phrase when the read failed. */
  getPerpBook(ticker: string): Pending<PerpBookView>;
  /** A perp's fundings paid in [fromTs, toTs) (Unix seconds, at most 400 days), oldest first (decision 58); rejects with the core's fixed phrase when the read failed. */
  getPerpFunding(ticker: string, fromTs: number, toTs: number): Pending<PerpFunding[]>;
  /** A perp's premium index over [fromTs, toTs) (Unix seconds, at most an hour), each minute's last value, oldest first (decision 58, 184a); rejects with the core's fixed phrase when the read failed. */
  getPerpPremium(ticker: string, fromTs: number, toTs: number): Pending<PerpPremium[]>;
  /**
   * Every perp in the core's list (the fresh start's), active ones first, then by ticker; `[]` while the core's list can't be read. From the list
   * the core holds, or its first read from Kalshi (the core waits at most 10 s for it), so it waits as a Kalshi read.
   */
  getPerpList(): Pending<PerpHit[]>;
  followedLoad(): Pending<FollowedReply>;
  /** Follows or unfollows a series; the core refuses a follow beyond its limit (the promise rejects with its reason). */
  followedSet(seriesTicker: string, follow: boolean): Pending<FollowedReply>;
  /**
   * Saves the owner's probabilities for an event's markets (each in tenths of a percent, or null to clear it). Resolves when saved (the
   * event's push then carries them); rejects with the core's reason when they couldn't be (nothing is saved).
   */
  setOwnerProbabilities(eventTicker: string, values: OwnerProbability[]): Pending<void>;
  /** Chooses the event's fair-probability method; resolves when saved, rejects with the core's reason. */
  setFairMethod(eventTicker: string, method: FairMethod): Pending<void>;
  /** Reads the portfolio value and this event's positions again now; resolves once both have answered (a failed read included), with how each ended. */
  refreshValue(eventTicker: string): Pending<{ portfolio: AccountReadState; positions: AccountReadState }>;
  /** A series' track record: its snapshots and its settled events' outcomes, read from Kalshi now. */
  trackRecord(seriesTicker: string): Pending<TrackRecordReply>;
  loadSettings(): Pending<SettingsReply>;
  saveSettings(settings: AppSettings): Pending<SettingsReply>;
  /** The page's saved workspace: its open event tabs (docs/screen.md, "Settings"). */
  getWorkspace(): Pending<WorkspaceReply>;
  /** Saves the workspace whole; resolves when the core has kept it, rejects with its reason. */
  saveWorkspace(workspace: Workspace): Pending<void>;
  /** An instrument's drawings (decision 57, 177a), by its ticker, in the order drawn, and its alerts. */
  getDrawings(ticker: string): Pending<DrawingsReply>;
  /** Saves an instrument's drawings and alerts whole; resolves when the core has kept them, rejects with its reason. */
  saveDrawings(ticker: string, drawings: readonly Drawing[], alerts: readonly DrawingAlert[]): Pending<void>;
  /** Live data for a whole event (the request client's `eventLive`). Returns the way to stop. */
  liveEvent(spec: EventSpec, listener: EventLiveListener): () => void;
  /** Tells `listener` each time the core answers on a new port after an earlier one. Returns the way to stop. */
  onCoreReset(listener: () => void): () => void;
}

const withNotice = (notice: Notice | undefined): { notice?: Notice } => (notice ? { notice } : {});

function map<A, B>(p: Pending<A>, f: (a: A) => B): Pending<B> {
  return { promise: p.promise.then(f), cancel: p.cancel };
}

/** A perp read's value, or its failure: the reply's `error` (a fixed phrase of the core's) as a refusal, a value missing with no phrase as unexpected. */
function perpValue<T>(value: T | null, error: string | null): T {
  if (error !== null) throw new RequestFailed('refused', error);
  if (value === null) throw new RequestFailed('unexpected', 'The core sent an unexpected reply.');
  return value;
}

export function createDataClient(requests: DataRequests, channel: ChannelWatch, timers: Timers): DataClient {
  /** Requests made before the core answered, in the order made; each is sent at the next `connected` or `error`. */
  const held = new Set<() => void>();
  const resetListeners = new Set<() => void>();
  let kind = channel.snapshot().kind;
  const canSend = (): boolean => kind === 'connected' || kind === 'error';

  // The status listener runs at every change of the channel's status or the feed's, so it acts only on a change of the status's kind.
  // Each new port starts at `waiting` (and the first port's `waiting` repeats the snapshot, so it is no move): a move into `waiting`
  // from another status is a new port after an earlier one, and so a new core.
  channel.subscribe(() => {
    const was = kind;
    kind = channel.snapshot().kind;
    if (kind === was) return;
    if (kind === 'waiting') {
      for (const l of [...resetListeners]) {
        try {
          l();
        } catch {
          // A listener's own failure must not keep the others from hearing.
        }
      }
    } else if (canSend()) {
      for (const start of [...held]) start();
    }
  });

  /**
   * `read`: a cancel of a sent request is also sent to the core, which stops its work. A write is never cancelled on the core: one it has
   * begun is finished there (a cancel ends only the page's wait for it), so the page's state and the core's can't be left half done.
   */
  function send<K extends CoreToUi['type']>(draft: Draft, expect: K, waitMs: number, kind: 'read' | 'write'): Pending<ReplyOf<K>> {
    let settled = false;
    const abort = kind === 'read' ? new AbortController() : undefined;
    let resolve!: (reply: ReplyOf<K>) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<ReplyOf<K>>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      finish();
    };
    let holdTimer: unknown = null;
    const stopHold = (): void => {
      held.delete(start);
      if (holdTimer !== null) timers.clearTimeout(holdTimer);
      holdTimer = null;
    };
    function start(): void {
      stopHold();
      if (settled) return;
      let sent: Promise<ReplyOf<K>>;
      try {
        sent = requests.request(draft, expect, waitMs, abort?.signal);
      } catch (err) {
        settle(() => reject(err));
        return;
      }
      sent.then(
        (reply) => settle(() => resolve(reply)),
        (err: unknown) => settle(() => reject(err)),
      );
    }
    if (canSend()) start();
    else {
      held.add(start);
      holdTimer = timers.setTimeout(() => {
        holdTimer = null;
        held.delete(start);
        settle(() => reject(new RequestFailed('no-port', 'The core is not connected.')));
      }, HOLD_MS);
    }
    return {
      promise,
      cancel: () => {
        stopHold();
        if (settled) return;
        settle(() => reject(new RequestCancelled()));
        abort?.abort(); // the request client sends the core a `cancel` if the request was sent and is still waited for
      },
    };
  }

  const followed = (r: ReplyOf<'followed'>): FollowedReply => ({ series: r.series, limit: r.limit, ...withNotice(r.notice) });
  const settingsOf = (r: ReplyOf<'settings'>): SettingsReply => ({ settings: r.settings, ...withNotice(r.notice) });
  const nothing = (): void => undefined;

  return {
    getMarket: (ticker, refresh) =>
      map(send({ type: 'market', ticker, refresh }, 'market', WAIT_MS.kalshi, 'read'), (r) => ({ market: r.market, refreshed: r.refreshed })),
    getEventHistory: (seriesTicker, eventTicker, periodMinutes, fromTs, toTs) =>
      map(send({ type: 'event-history', seriesTicker, eventTicker, periodMinutes, fromTs, toTs }, 'event-history-result', WAIT_MS.long, 'read'), (r) => ({
        periodMinutes: r.periodMinutes,
        markets: r.markets,
        incomplete: r.incomplete,
      })),
    getCandles: (ticker, periodMinutes, fromTs, toTs) =>
      map(send({ type: 'candles', ticker, periodMinutes, fromTs, toTs }, 'candles', WAIT_MS.kalshi, 'read'), (r) => r.bars),
    // The core's phrase for a perp Kalshi doesn't have (`PERP_NOT_FOUND`) is answered as `market: null`, which the tab shows as "no such
    // perp"; every other phrase is a failed read.
    getPerpMarket: (ticker) =>
      map(send({ type: 'perp-market', ticker }, 'perp-market-result', WAIT_MS.kalshi, 'read'), (r) =>
        r.error === PERP_NOT_FOUND && r.market === null ? { market: null, funding: null } : { market: perpValue(r.market, r.error), funding: r.funding },
      ),
    getPerpCandles: (ticker, periodMinutes, fromTs, toTs) =>
      map(send({ type: 'perp-candles', ticker, periodMinutes, fromTs, toTs }, 'perp-candles-result', WAIT_MS.kalshi, 'read'), (r) => perpValue(r.bars, r.error)),
    getPerpBook: (ticker) => map(send({ type: 'perp-book', ticker }, 'perp-book-result', WAIT_MS.kalshi, 'read'), (r) => perpValue(r.book, r.error)),
    getPerpFunding: (ticker, fromTs, toTs) => map(send({ type: 'perp-funding', ticker, fromTs, toTs }, 'perp-funding-result', WAIT_MS.kalshi, 'read'), (r) => perpValue(r.fundings, r.error)),
    getPerpPremium: (ticker, fromTs, toTs) => map(send({ type: 'perp-premium', ticker, fromTs, toTs }, 'perp-premium-result', WAIT_MS.kalshi, 'read'), (r) => perpValue(r.minutes, r.error)),
    getPerpList: () => map(send({ type: 'perp-list' }, 'perp-list-result', WAIT_MS.kalshi, 'read'), (r) => r.perps),
    getOwnerFills: (ticker, fromTs) => map(send({ type: 'fills', ticker, fromTs }, 'fills-result', WAIT_MS.store, 'read'), (r) => r.fills),
    followedLoad: () => map(send({ type: 'followed-load' }, 'followed', WAIT_MS.store, 'read'), followed),
    followedSet: (seriesTicker, follow) => map(send({ type: 'followed-set', seriesTicker, follow }, 'followed', WAIT_MS.store, 'write'), followed),
    setOwnerProbabilities: (eventTicker, values) => map(send({ type: 'probabilities-set', eventTicker, values }, 'probabilities-saved', WAIT_MS.store, 'write'), nothing),
    setFairMethod: (eventTicker, method) => map(send({ type: 'probabilities-method', eventTicker, method }, 'probabilities-saved', WAIT_MS.store, 'write'), nothing),
    refreshValue: (eventTicker) =>
      map(send({ type: 'value-refresh', eventTicker }, 'value-refreshed', WAIT_MS.kalshi, 'read'), (r) => ({ portfolio: r.portfolio, positions: r.positions })),
    trackRecord: (seriesTicker) =>
      map(send({ type: 'track-record', seriesTicker }, 'track-record-result', WAIT_MS.long, 'read'), (r) => ({
        seriesTicker: r.seriesTicker,
        snapshots: r.snapshots,
        truncated: r.truncated,
        outcomes: r.outcomes,
        outcomesRead: r.outcomesRead,
        skipped: r.skipped,
      })),
    loadSettings: () => map(send({ type: 'settings-load' }, 'settings', WAIT_MS.store, 'read'), settingsOf),
    saveSettings: (settings) => map(send({ type: 'settings-save', settings }, 'settings', WAIT_MS.store, 'write'), settingsOf),
    getWorkspace: () => map(send({ type: 'workspace-load' }, 'workspace', WAIT_MS.store, 'read'), (r) => ({ workspace: r.workspace, ...withNotice(r.notice) })),
    saveWorkspace: (workspace) => map(send({ type: 'workspace-save', workspace }, 'workspace-saved', WAIT_MS.store, 'write'), nothing),
    getDrawings: (ticker) => map(send({ type: 'drawings-load', ticker }, 'drawings', WAIT_MS.store, 'read'), (r) => ({ drawings: r.drawings, alerts: r.alerts, ...withNotice(r.notice) })),
    saveDrawings: (ticker, drawings, alerts) => map(send({ type: 'drawings-save', ticker, drawings: [...drawings], alerts: [...alerts] }, 'drawings-saved', WAIT_MS.store, 'write'), nothing),
    liveEvent: (spec, listener) => requests.eventLive(spec, listener),
    onCoreReset: (listener) => {
      resetListeners.add(listener);
      return () => {
        resetListeners.delete(listener);
      };
    },
  };
}
