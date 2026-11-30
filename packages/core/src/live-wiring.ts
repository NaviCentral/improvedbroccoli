/**
 * How the core builds the live side of a run: the feed, the hub that serves it to the pages, the raw recorder, the derived recorder, and
 * the read key that lets the feed sign its connection (docs/desktop.md "Keys", docs/raw-feed.md, docs/market-data.md, docs/import.md "The
 * recorder"; KaDesk's decisions 16, 17 and 18).
 *
 * `startLive` is synchronous. It makes the feed, the hub, the raw recorder and (when it is given the storage's `api`) the derived
 * recorder at once and starts the feed's side (the address the feed connects to: Kalshi's own, or the simulated Kalshi on this PC) in
 * the background. The feed has no key yet, so it does not connect.
 *
 * The derived recorder keeps the trades, the order-book snapshots and the spans of the markets a page watches and of the markets a
 * watchlist flags Record (at most 25, `RecordingPins`) in the market-data store. It is built at the start, so it hears the feed from the
 * first call. `storageReady` starts it (the storage writer is up), but its writes are not gated on that start (`scheduleFlush` does not
 * check it): until the writer is up they are rejected and retried, it buffers within its bounds and marks the gaps. The feed's callbacks go to it before they go to the hub, so a later part
 * failing never costs it a trade or a book change. It is built with `retentionUntilConfigured` and no retention, and `onSettings` gives
 * it the snapshot interval only: nothing is deleted until the owner decides how long recordings are kept (docs/import.md, "Wiring
 * rules"), and as a second guard the store it writes through refuses `runRetentionStep` outright (`RETENTION_NOT_ALLOWED`). Its store and the feed are for the same environment: the run's, which is also the one the storage's file records and
 * refuses to be opened as another (KaDesk's decision 16).
 *
 * The read key (`setReadKey`) is loaded at once (`loadReadKey`) and only the result is kept; the message is never held.
 *  - A usable key goes to the feed with `setKey` once the feed's side is ready (the public half is registered with the simulated Kalshi
 *    first; against the real Kalshi that is a no-op). A key that arrives earlier is held, only the latest one, and applied then.
 *  - `null` (main says there is no read key) gives the feed `null`: it stops and waits, public data only.
 *  - A key that cannot be loaded is told to the log and to main in a fixed phrase, and the feed gets `null` as well: a bad key never
 *    leaves an older key in use (docs/stopping.md).
 *  - If the feed's side could not start, the feed never gets a key and nothing falls back to a real address.
 *  - After `stopSync`, keys are ignored.
 *
 * The shutdown has three steps. `stopSync` tells the derived recorder a quit has begun (its spans then end as a shutdown, not as a lost
 * connection), lets go of the flagged markets, stops the feed (so its close reaches the raw recorder's queue) and then the hub.
 * `stopRecorder` writes what the derived recorder holds and closes its spans; the core runs it before the storage stops. `stop()` waits
 * for the raw recorder's last write and stop line, and stops the simulated Kalshi, each step guarded.
 *
 * The catalog side (the catalog sync and the candle service, a later part of the core's start) is not up when `startLive` runs, so the hub's
 * `forming` (Kalshi's own candle) and `scheduleOf` (the catalog's word on a market) read through `marketReads`, at each call: until it
 * answers, `forming` says it cannot tell (the bar is built from trades alone) and `scheduleOf` says the market is unknown (the hub tries
 * again later: 5 s, 30 s, then every minute, for as long as the market has a page subscription). A rejection from a read is the hub's to
 * contain: it counts it and tries again. A `marketReads` that throws is taken as "not up yet".
 *
 * The simulated Kalshi's REST fake (`simulatedRest`) is the one the feed side built, so the REST side of a simulated run tells the same
 * story as the feed (docs/import.md, "The recorder"; KaDesk's decision 16).
 *
 * The private feed (step 5 of the money path; docs/raw-feed.md) is built beside the public one: the account's `fill`, `user_orders` and
 * `order_group_updates` channels over a second, authenticated connection to the same address, for the same environment. It is given the
 * read key whenever the public feed is, and `null` whenever the public feed gets `null`: the trading key never reaches it. Its own raw
 * recorder (`stream: 'private'`) is built and stopped like the public one. What it hears goes to `onPrivate` listeners (the ledger,
 * the committed orders and the gateway, later steps) and, as a fixed phrase and nothing more, to main: never an ID, a ticker, a price
 * or a count, which are the account's data. A private feed that cannot be built is told to main and leaves the public feed alone.
 *
 * Test seams of `startLive`: `feedSide`, `privateFeed` (builds the private feed), `now`, `signNow` and `socketFactory` (step 10c-i: the replay tests
 * give both feeds their fake sockets through it; given or not, nothing else changes).
 *
 * The data boundary (CLAUDE.md): a log line or a diagnostic is a fixed phrase. None carries a key, a key ID, an address or port, a ticker
 * or the contents of a frame; a throwing `log` or `toMain` never breaks anything here. The derived recorder's own lines are logged as
 * "recorder: ..." and carry counts and fixed phrases only.
 */
import type { KeyObject } from 'node:crypto';
import type { AppSettings, CoreToMain, Environment } from '@improvedbroccoli/protocol';
import type { RestLine } from './kalshi/rest-recorder';
import { safeText } from './kalshi/sanitize';
import type { SyntheticKalshi } from './kalshi/synthetic';
import { createKalshiFeedSide, type KalshiFeedSide } from './kalshi-wiring';
import { LiveFeed } from './live/feed';
import { LiveHub, type LiveHubOptions } from './live/hub';
import { PrivateFeed, type PrivateChannel, type PrivateFeedState, type PrivateMissedWhy } from './live/private-feed';
import type { PrivateFill, PrivateGroupUpdate, PrivateOrderUpdate } from './live/private-messages';
import { RawRecorder } from './live/raw-recorder';
import { Recorder, type RecorderStore } from './live/recorder';
import { RecordingPins } from './live/recording-pins';
import type { WsFactory } from './live/ws-factory';
import { loadReadKey, READ_KEY_PROBLEM_TEXT, type ReadKey } from './read-signer';
import { recorderSettings } from './settings-apply';
import type { StorageService } from './storage/service';
import type { GatewayBook } from './gateway/gateway';

/**
 * What the private feed tells, for the later steps (the ledger, the committed orders, the gateway). Orders, fills and order groups
 * must be read again over REST after every `stream-start` (the first included: fills made while the core was down are only there)
 * and every `missed`: Kalshi replays nothing. Listeners get no replay of earlier events: register before the read key is given, or
 * reconcile on registration when `privateLive()` is true. Every unreadable message fires `missed`, so a consumer coalesces its REST reads.
 * A fill carries `raw`, the whole frame's text exactly as Kalshi sent it, for the ledger to keep beside the parsed fields. It holds account data: it is never logged or put in a diagnostic.
 */
export type PrivateEvent =
  | { kind: 'fill'; fill: PrivateFill; raw: string }
  | { kind: 'order'; order: PrivateOrderUpdate }
  | { kind: 'group'; update: PrivateGroupUpdate }
  | { kind: 'stream-start'; channel: PrivateChannel }
  | { kind: 'missed'; channel: PrivateChannel | undefined; why: PrivateMissedWhy }
  | { kind: 'state'; state: PrivateFeedState };

/** A private listener: it may be async; a failure (a throw or a rejection) is told to main as a fixed phrase and harms no one. */
export type PrivateListener = (e: PrivateEvent) => void | Promise<void>;

/** What the wiring gives the private feed's constructor, and the part of the feed it uses afterwards (a test seam can supply both). */
export type PrivateFeedOptions = ConstructorParameters<typeof PrivateFeed>[0];
export type PrivateFeedHandle = Pick<PrivateFeed, 'setKey' | 'isLive' | 'silentMs' | 'resume' | 'stop'>;

/** A market's book as the order gateway judges it (step 9c-ii, KaDesk's decision 41), read from the live feed at the moment of asking. */
export type BookForOrders = GatewayBook;

/** What `bookForOrders` gives when the book can't be read: a book that isn't live, so the gateway names it `book-not-live`. */
const UNREADABLE_BOOK: BookForOrders = Object.freeze({ feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null });

export interface LiveWiring {
  /** The live hub, for the data channel's `live` option. Exists from the start. */
  readonly hub: LiveHub;
  /** The `read` field of main's `keys` message. Never kept: it is loaded at once (loadReadKey), and only the result is held. */
  setReadKey(read: unknown): void;
  /** True only while the private feed is live (its session is up and its three channels are subscribed). False without one. */
  privateLive(): boolean;
  /** How long since the private feed last heard from Kalshi (a message or a ping), in ms; undefined unless it is live (step 9c-ii). */
  privateSilentMs(): number | undefined;
  /**
   * Gives one REST exchange of the order path to the private raw recorder (step 10b), beside `fill` and `user_orders`: local only, never a
   * log. None (the private feed was dropped): the line is dropped. Never throws; nothing after `stopSync`.
   */
  recordRest(line: RestLine): void;
  /**
   * Gives one subscription message of the window (its JSON text) to the private raw recorder as a `page` line (KaDesk's decision 66): local only, never a log. None (the private
   * feed was dropped): nothing is written. Never throws; refused by the recorder once it has stopped.
   */
  recordPage(message: string): void;
  /**
   * Holds the market's book watched (subscribed and kept, not recorded) until the returned function is called, for the order gateway's
   * checks (step 9c-ii): the ticket, and the gateway's checks. The release is idempotent; after the stop, watching does nothing.
   */
  watchBook(ticker: string): () => void;
  /**
   * The market's book for the order gateway: undefined when its book isn't watched (or still lingering for the feed's grace after the last
   * watcher let it go), and after the stop; a book that isn't live when it can't be read. Never throws.
   */
  bookForOrders(ticker: string): BookForOrders | undefined;
  /**
   * Listens to what the private feed hears: fills, order updates, order group updates, stream starts, possible misses and state
   * changes. Returns the way to stop listening. A listener that throws or rejects harms nothing: the others still hear, and so does
   * main's diagnostic (and main is told, at most once in 5 s, that a listener failed). No replay: a listener hears only what happens
   * after it registers, so register before the read key is given, or reconcile on registration when `privateLive()` is true. Every
   * unreadable message fires `missed`, so a consumer coalesces its REST reads.
   */
  onPrivate(listener: PrivateListener): () => void;
  /** Windows woke up or the network came back: both feeds start afresh (feed.resume()). */
  resume(): void;
  /**
   * The shutdown's synchronous step: the derived recorder is told a quit has begun, the flagged markets are let go, then the feed stops
   * (so its close is queued for the raw file), then the hub. Idempotent.
   */
  stopSync(): void;
  /** The storage writer is up (sent at every writer `ready`): the derived recorder starts; idempotent. */
  storageReady(): void;
  /** The settings were loaded or saved (the data channel's onSettings): the recorder takes its snapshot interval from them, never a retention. */
  onSettings(settings: AppSettings, notice?: 'restored-from-backup' | 'started-empty'): void;
  /** The markets recorded because of a watchlist flag (the data channel's onRecorded, and once at start): pinned so the feed watches them. */
  onRecorded(tickers: string[]): void;
  /**
   * The shutdown's timed step for the derived recorder, which the core runs before the storage stops: its spans close and what it holds
   * is written. Never rejects; idempotent.
   */
  stopRecorder(): Promise<void>;
  /** The shutdown's timed step: the raw recorder's final flush, then the simulated Kalshi. Never rejects. Idempotent. */
  stop(): Promise<void>;
  /**
   * The simulated Kalshi's REST fake this run's feed side built, once it is ready: undefined in a real run, or when the simulated side
   * failed. Resolves once. Never rejects.
   */
  simulatedRest(): Promise<SyntheticKalshi | undefined>;
}

/** What the core says when the feed's side could not start (the cause, which could carry an address, is not passed on). */
export const LIVE_SIDE_FAILED = 'the live feed could not be set up; it has no key';
/** What `url` throws until the feed's side is ready. The feed counts a throwing address as a failed attempt. */
export const FEED_SIDE_NOT_READY = 'the live feed is not ready yet';
/**
 * What the core says when a good key could not be handed to the feed: its public half could not be registered with the simulated
 * Kalshi, or the feed refused the key. One neutral phrase, so it is never wrong about which of the two it was.
 */
export const READ_KEY_HAND_OVER_FAILED = 'the read key could not be handed to the live feed; the live feed has no key';
/** What the core says when the private feed or its raw recorder could not be built: the public feed goes on without it. */
export const PRIVATE_FEED_FAILED = 'the private feed could not be set up; it has no key';
/** What the core says when a good key could not be handed to the private feed (the public feed keeps its key). */
export const PRIVATE_KEY_HAND_OVER_FAILED = 'the read key could not be handed to the private feed; the private feed has no key';

const ORDER_WORDS: readonly string[] = ['resting', 'canceled', 'executed', 'unknown'];
const GROUP_WORDS: readonly string[] = ['created', 'triggered', 'reset', 'deleted', 'limit_updated'];

/**
 * What the recorder's store says when it is asked to delete recordings: nothing may be deleted until the owner decides how long they are
 * kept (KaDesk's decision 16, docs/import.md "Wiring rules"). The recorder is built without a retention, so it should never ask; this is the second guard.
 */
export const RETENTION_NOT_ALLOWED = 'recordings are not deleted until the owner decides how long they are kept';

/** The storage calls the derived recorder makes (the names of `RecorderStore`). */
const RECORDER_METHODS = [
  'putTrades', 'putBookSnapshots', 'openSpans', 'touchSpans', 'closeSpans', 'closeDanglingSpans', 'runRetentionStep', 'checkpointWal', 'fileStats',
] as const satisfies readonly (keyof RecorderStore)[];
// A method added to `RecorderStore` and not listed above makes this line a compile error (`Missing` is then not `never`).
type MissingRecorderMethods = Exclude<keyof RecorderStore, (typeof RECORDER_METHODS)[number]>;
const allRecorderMethodsListed: [MissingRecorderMethods] extends [never] ? true : never = true;
void allRecorderMethodsListed;

/** A line from the derived recorder, for the log: its own lines already start with "recorder: ", and the others get that prefix here. */
function recorderLine(line: string): string {
  const text = safeText(line, 120);
  return text.startsWith('recorder:') ? text : `recorder: ${text}`;
}

/** A usable key and its public half, held until the feed's side is ready. */
interface HeldKey {
  key: ReadKey;
  publicKey: KeyObject;
}

export function startLive(o: {
  environment: Environment;
  /** The shared data folder from init; the raw recorder writes <dataDir>/<environment>/raw/. */
  dataDir: string;
  synthetic: boolean;
  /**
   * The market-data store (the storage service's `api`); the derived recorder writes through it. Absent (tests, or storage that never
   * started): no derived recorder.
   */
  storeApi?: StorageService['api'];
  /** Events and errors only, fixed phrases. */
  log: (line: string) => void;
  toMain: (m: CoreToMain) => void;
  /**
   * The catalog side's market reads, once it is up; undefined until then (and in tests). Read at each call, so they can arrive late.
   */
  marketReads?: () => { forming: LiveHubOptions['forming']; scheduleOf: NonNullable<LiveHubOptions['scheduleOf']> } | undefined;
  /** Test seams. */
  feedSide?: (o: { environment: Environment; synthetic: boolean; log: (line: string) => void }) => Promise<KalshiFeedSide>;
  /** Builds the private feed (default: the real `PrivateFeed`). */
  privateFeed?: (options: PrivateFeedOptions) => PrivateFeedHandle;
  now?: () => number;
  /** The time both feeds sign their connection with (step 9c-i: Kalshi's time by the measured offset); default each feed's own clock. */
  signNow?: () => number;
  /**
   * Test seam (step 10c-i, the replay tests): opens both feeds' sockets, the public feed's and the private feed's (the default one, and a `privateFeed`
   * factory is given it in its options too, to pass on). Not given: neither feed gets the option, and each opens its own socket as always.
   */
  socketFactory?: WsFactory;
}): LiveWiring {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a failing logger must not stop the live side
    }
  };
  const toMain = (m: CoreToMain): void => {
    try {
      o.toMain(m);
    } catch {
      // a main that cannot be told must not stop the live side
    }
  };
  /**
   * A fixed phrase for main's terminal (a `diagnostic`). It goes to main only: in a plain development start the core's own console shows in the
   * same terminal, where a second copy would print it twice. The core's log has it only when main can't be told.
   */
  const say = (phrase: string): void => {
    try {
      o.toMain({ type: 'diagnostic', detail: phrase });
    } catch {
      log(phrase);
    }
  };

  let side: KalshiFeedSide | undefined;
  let sideFailed = false;
  let stopped = false;
  /** The latest usable key that arrived before the side was ready. Never more than one, and never a bad key. */
  let held: HeldKey | undefined;

  // ---- the feed and the hub. The hub needs the feed and the feed's callbacks need the hub, so the callbacks read it through this binding.
  // The raw recorder and the derived recorder are made after both (below), so a feed or a hub that cannot be built leaves no recorder
  // started. The callbacks read them through bindings too. The feed cannot connect before it has a key, and no key can arrive before
  // `startLive` returns, so no frame or event reaches the callbacks before the recorders exist and every one of them is kept.
  let liveHub: LiveHub | undefined;
  let liveRaw: RawRecorder | undefined;
  let liveRecorder: Recorder | undefined;
  let recorderFailureLogged = false;
  /**
   * A call to the derived recorder. A failure in it must not stop the hub from hearing the same thing, so the call is guarded, and the
   * failure is logged once, in a fixed phrase. Without a recorder (no store) it does nothing.
   */
  const toRecorder = (fn: (r: Recorder) => void): void => {
    const r = liveRecorder;
    if (r === undefined) return;
    try {
      fn(r);
    } catch {
      if (!recorderFailureLogged) {
        recorderFailureLogged = true;
        log('recorder: a call failed');
      }
    }
  };
  // Read at every connection attempt, by both feeds: until the side is ready it throws, and a feed takes that as a failed attempt.
  const feedUrl = (): string => {
    if (side === undefined) throw new Error(FEED_SIDE_NOT_READY);
    return side.feedUrl();
  };
  const feed = new LiveFeed({
    environment: o.environment,
    url: feedUrl,
    ...(o.now === undefined ? {} : { now: o.now }),
    ...(o.signNow === undefined ? {} : { signNow: o.signNow }),
    ...(o.socketFactory === undefined ? {} : { socketFactory: o.socketFactory }),
    onRaw: (frame) => liveRaw?.frame(frame),
    onRawEvent: (event) => liveRaw?.event(event),
    // The derived recorder's calls go FIRST in each of the callbacks below, so that it never misses a trade or a book change because
    // something later in the chain failed. Without a store there is no recorder, and the callbacks go to the hub alone.
    onState: (state, detail) => {
      toRecorder((r) => r.onFeedState(state));
      liveHub?.onFeed(state, detail);
      toMain({ type: 'diagnostic', detail: `live feed ${state}: ${safeText(detail, 200)}` });
    },
    onData: (m) => {
      if (m.kind === 'trade') {
        toRecorder((r) => r.onTrade({ ticker: m.ticker, tradeId: m.tradeId, yesPrice: m.yesPrice, count: m.count, takerSide: m.takerSide, ts: m.ts, tsMs: m.tsMs }));
      }
      liveHub?.onData(m);
    },
    onBook: (ticker) => {
      toRecorder((r) => r.bookChanged(ticker));
      liveHub?.onBook(ticker);
    },
    onWatch: (ticker, kind, on) => toRecorder((r) => r.onWatch(ticker, kind, on)),
    onTradesConfirmed: (ticker) => toRecorder((r) => r.onTradesConfirmed(ticker)),
    onSession: () => liveHub?.refreshAll(),
    onSessionEnd: (lastAliveMs) => toRecorder((r) => r.onSessionEnd(lastAliveMs)),
    onRefused: (ticker) => toRecorder((r) => r.onRefusedTrades(ticker)),
    onMissedTrades: () => {
      toRecorder((r) => r.onMissedTrades());
      liveHub?.refreshBars(); // schedules are read again on a new session only (refreshAll)
    },
    onMissedLifecycle: () => liveHub?.lifecycleMissed(),
    log: (line) => toMain({ type: 'diagnostic', detail: `feed: ${safeText(line, 120)}` }),
  });
  // The catalog side's reads, as they are at this moment: none until it is up (or if asking throws, which is logged once, in a fixed
  // phrase, so a getter that never works doesn't go on unseen).
  let readsFailureLogged = false;
  const reads = (): ReturnType<NonNullable<typeof o.marketReads>> => {
    try {
      return o.marketReads?.();
    } catch {
      if (!readsFailureLogged) {
        readsFailureLogged = true;
        log('market reads: could not be asked');
      }
      return undefined;
    }
  };
  // Until the candle reads arrive, a forming bar is built from trades alone. `onFinished` is left out for the same reason.
  // `scheduleOf` is always given: it says "unknown" (undefined) until the catalog's reads arrive, and the hub asks again later.
  // The pages show a market as recorded when the derived recorder says so (never, without one). The feed's grace and the hub's linger
  // are both left at the shared default (GRACE_MS, 30 s: live/constants.ts), so they are equal. The hub's `log` is left out: the hub
  // never calls it.
  const hub = new LiveHub({
    feed,
    forming: async (...args) => {
      const r = reads();
      return r === undefined ? undefined : r.forming(...args);
    },
    scheduleOf: async (...args) => {
      const r = reads();
      return r === undefined ? undefined : r.scheduleOf(...args);
    },
    isRecording: (ticker) => liveRecorder?.isRecording(ticker) ?? false,
    ...(o.now === undefined ? {} : { now: o.now }),
  });
  liveHub = hub;

  // ---- the raw recorder (docs/raw-feed.md, KaDesk's decision 17): every frame and the connection's events of the public stream
  const raw = new RawRecorder({
    root: o.dataDir,
    environment: o.environment,
    stream: 'public',
    ...(o.now === undefined ? {} : { now: o.now }),
    log: (line) => log(`raw feed: ${safeText(line, 120)}`),
  });
  liveRaw = raw;
  void raw.start(); // never rejects; a frame queued before it finishes is kept

  // ---- the private feed and its raw recorder (docs/raw-feed.md): built after the public ones, so a failure here leaves them as they are.
  // Its callbacks go to the listeners first, then to main as fixed phrases: never an ID, a ticker, a price or a count.
  const privateListeners = new Set<PrivateListener>();
  const LISTENER_FAILED_EVERY_MS = 5000;
  let listenerFailedAt: number | undefined;
  const listenerFailed = (): void => {
    const t = (o.now ?? Date.now)();
    if (listenerFailedAt !== undefined && t - listenerFailedAt < LISTENER_FAILED_EVERY_MS) return;
    listenerFailedAt = t;
    toMain({ type: 'diagnostic', detail: 'private feed: a listener failed' });
  };
  const emitPrivate = (e: PrivateEvent): void => {
    for (const listener of [...privateListeners]) {
      try {
        const result: unknown = listener(e);
        if (typeof (result as { then?: unknown } | undefined)?.then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, listenerFailed);
        }
      } catch {
        listenerFailed(); // a listener that throws harms no one else
      }
    }
  };
  let privateFeed: PrivateFeedHandle | undefined;
  let privateRaw: RawRecorder | undefined;
  let privateDropping = false; // set while the feed is stopped because its recorder could not be built: main hears only PRIVATE_FEED_FAILED
  try {
    privateFeed = (o.privateFeed ?? ((po: PrivateFeedOptions): PrivateFeedHandle => new PrivateFeed(po)))({
      environment: o.environment,
      url: feedUrl,
      ...(o.now === undefined ? {} : { now: o.now }),
      ...(o.signNow === undefined ? {} : { signNow: o.signNow }),
      ...(o.socketFactory === undefined ? {} : { socketFactory: o.socketFactory }),
      onState: (state, detail) => {
        if (privateDropping) return;
        emitPrivate({ kind: 'state', state });
        toMain({ type: 'diagnostic', detail: `private feed ${state}: ${safeText(detail, 200)}` });
      },
      onFill: (fill, raw) => {
        emitPrivate({ kind: 'fill', fill, raw });
        toMain({ type: 'diagnostic', detail: 'private feed: a fill' });
      },
      onOrder: (order) => {
        emitPrivate({ kind: 'order', order });
        const status = ORDER_WORDS.includes(order.status) ? order.status : 'unknown';
        toMain({ type: 'diagnostic', detail: `private feed: an order update (${status})` });
      },
      onGroup: (update) => {
        emitPrivate({ kind: 'group', update });
        const word = GROUP_WORDS.includes(update.eventType) ? update.eventType : 'unknown';
        toMain({ type: 'diagnostic', detail: `private feed: an order group update (${word})` });
      },
      onStreamStart: (info) => emitPrivate({ kind: 'stream-start', channel: info.channel }),
      onMissed: (info) => emitPrivate({ kind: 'missed', channel: info.channel, why: info.why }),
      onRaw: (frame) => privateRaw?.frame(frame),
      onRawEvent: (event) => privateRaw?.event(event),
      log: (line) => toMain({ type: 'diagnostic', detail: `private feed: ${safeText(line, 120)}` }),
    });
    const pr = new RawRecorder({
      root: o.dataDir,
      environment: o.environment,
      stream: 'private',
      ...(o.now === undefined ? {} : { now: o.now }),
      log: (line) => log(`private raw feed: ${safeText(line, 120)}`),
    });
    privateRaw = pr;
    void pr.start(); // never rejects; a frame queued before it finishes is kept
  } catch {
    // The private feed never runs without its recording: it is dropped (and stopped, if it was built) and the public feed goes on.
    privateDropping = true;
    try {
      privateFeed?.stop();
    } catch {
      // nothing to do: it holds no key and never connected
    }
    privateFeed = undefined;
    privateRaw = undefined;
    say(PRIVATE_FEED_FAILED);
  }

  function privateLive(): boolean {
    if (stopped) return false;
    try {
      return privateFeed?.isLive() === true;
    } catch {
      return false;
    }
  }

  function recordRest(line: RestLine): void {
    // No `stopped` check: a line answered between `stopSync` and the recorder's own stop is still written, and the recorder refuses
    // whatever comes after it has stopped.
    try {
      privateRaw?.rest(line); // none (the private feed was dropped): the line is dropped
    } catch {
      // a line that can't be recorded harms no request
    }
  }

  function recordPage(message: string): void {
    try {
      privateRaw?.page(message); // none (the private feed was dropped): nothing is written
    } catch {
      // a line that can't be recorded harms nothing
    }
  }

  function privateSilentMs(): number | undefined {
    if (stopped) return undefined;
    try {
      const ms = privateFeed?.silentMs();
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : undefined;
    } catch {
      return undefined;
    }
  }

  function watchBook(ticker: string): () => void {
    if (stopped) return () => {};
    let release: (() => void) | undefined;
    try {
      release = feed.watch(ticker, { book: true, record: false });
    } catch {
      log('live feed: a book could not be watched');
      return () => {};
    }
    return () => {
      const r = release;
      release = undefined;
      try {
        r?.();
      } catch {
        // a feed that has gone holds nothing to let go
      }
    };
  }

  function bookForOrders(ticker: string): BookForOrders | undefined {
    if (stopped) return undefined;
    try {
      const b = feed.bookOf(ticker, 1);
      if (b === undefined) return undefined;
      return {
        feedLive: feed.currentState === 'live',
        silentMs: feed.silentMs(),
        reliable: b.reliable,
        bestBid: b.bestBid === null ? null : b.bestBid.price,
        bestAsk: b.bestAsk === null ? null : b.bestAsk.price,
      };
    } catch {
      return UNREADABLE_BOOK;
    }
  }

  function onPrivate(listener: PrivateListener): () => void {
    privateListeners.add(listener);
    return () => {
      privateListeners.delete(listener);
    };
  }

  // ---- the derived recorder (docs/import.md "The recorder"; KaDesk's decisions 16 and 17): built now, started by `storageReady`
  let pins: RecordingPins | undefined;
  if (o.storeApi !== undefined) {
    const api = o.storeApi as unknown as Record<string, (...a: unknown[]) => unknown>;
    // Each call goes to the storage as it is at that moment; while the storage is down the call rejects, and a call that throws is made a rejection.
    const store: Record<string, unknown> = {};
    for (const name of RECORDER_METHODS) {
      if (name === 'runRetentionStep') {
        // Never passed on: nothing deletes recordings until the owner decides how long they are kept.
        store[name] = () => Promise.reject(new Error(RETENTION_NOT_ALLOWED));
        continue;
      }
      store[name] = (...args: unknown[]): Promise<unknown> => {
        try {
          return Promise.resolve(api[name]!(...args));
        } catch (e) {
          return Promise.reject(e);
        }
      };
    }
    liveRecorder = new Recorder({
      store: store as unknown as RecorderStore,
      // No retention, and none until the owner decides how long recordings are kept: nothing is deleted before that (KaDesk's decision 16).
      retentionUntilConfigured: true,
      book: (ticker) => {
        const b = feed.bookOf(ticker, Number.MAX_SAFE_INTEGER);
        return b ? { bids: b.bids, asks: b.asks } : undefined;
      },
      bookStatus: (ticker) => feed.bookStatus(ticker),
      onChange: (ticker) => liveHub?.onRecording(ticker),
      ...(o.now === undefined ? {} : { now: o.now }),
      log: (line) => log(recorderLine(line)),
    });
    // A market a watchlist flags Record is watched by the feed all the while, with its order book, so there is something to record.
    pins = new RecordingPins({ watch: (ticker) => feed.watch(ticker, { book: true }) });
  }

  let recorderStarted = false;
  function storageReady(): void {
    if (stopped || recorderStarted || liveRecorder === undefined) return;
    recorderStarted = true;
    toRecorder((r) => r.start());
  }

  function onSettings(settings: AppSettings, notice?: 'restored-from-backup' | 'started-empty'): void {
    // Only the snapshot interval, and never a retention, whatever `recorderSettings` works out (KaDesk's decision 16). Settings the file lost or
    // restored from a backup (a notice) give none, and neither does an interval that is not a positive number (a damaged file).
    let every: number | undefined;
    try {
      every = recorderSettings(settings, notice)?.snapshotEveryMs;
    } catch {
      return;
    }
    if (typeof every !== 'number' || !Number.isFinite(every) || every <= 0) return;
    const snapshotEveryMs = every;
    toRecorder((r) => r.configure({ snapshotEveryMs }));
  }

  function onRecorded(tickers: string[]): void {
    if (stopped || pins === undefined) return;
    try {
      pins.apply(tickers);
    } catch {
      log('recorder: the flagged markets could not be watched');
    }
  }

  // ---- the feed's side: the address, and where a key's public half is registered
  const makeSide = o.feedSide ?? createKalshiFeedSide;
  const sideReady: Promise<void> = (async () => {
    try {
      side = await makeSide({ environment: o.environment, synthetic: o.synthetic, log });
    } catch {
      // The feed then stays on `no-key` for the rest of the run, whatever keys come. Its state line says only that it has no key, so
      // the page's feed marker (a later part, docs/market-data.md) should show this reason beside it: the core's diagnostic below
      // is the only place that says why.
      sideFailed = true; // the cause is dropped: it could carry an address
      held = undefined;
      say(LIVE_SIDE_FAILED);
      return;
    }
    if (stopped || held === undefined) return;
    const h = held;
    held = undefined;
    giveKey(h);
  })();

  // The simulated Kalshi's REST fake: only in a simulated run, and only when the side came up. Never rejects (`sideReady` never does).
  const restReady: Promise<SyntheticKalshi | undefined> = sideReady.then(
    () => (o.synthetic ? side?.fake : undefined),
    () => undefined,
  );
  const simulatedRest = (): Promise<SyntheticKalshi | undefined> => restReady;

  /** Hands a usable key to the feed, after registering its public half with the simulated Kalshi. Needs the side. */
  function giveKey(h: HeldKey): void {
    try {
      side!.registerKey(h.key.keyId, h.publicKey); // a no-op against the real Kalshi
      feed.setKey(h.key);
    } catch {
      say(READ_KEY_HAND_OVER_FAILED);
      feedSetKeyNull(); // the private feed gets null too: it never holds a key the public feed doesn't
      return;
    }
    // The same read key, and never the trading key. A private feed that refuses it loses it, and the public feed keeps its own.
    try {
      privateFeed?.setKey(h.key);
    } catch {
      say(PRIVATE_KEY_HAND_OVER_FAILED);
      privateSetKeyNull();
    }
  }

  function feedSetKeyNull(): void {
    try {
      feed.setKey(null);
    } catch {
      // nothing to do: the feed holds no key in any case
    }
    privateSetKeyNull();
  }

  function privateSetKeyNull(): void {
    try {
      privateFeed?.setKey(null);
    } catch {
      // nothing to do: the private feed holds no key in any case
    }
  }

  function setReadKey(read: unknown): void {
    if (stopped) return;
    const result = loadReadKey(read); // the message is not kept: only this result is
    if (!result.ok) {
      // A key that cannot be loaded never leaves an older one in use, and an older one held for later is dropped too.
      held = undefined;
      say(READ_KEY_PROBLEM_TEXT[result.problem]);
      feedSetKeyNull();
      return;
    }
    if (result.key === null) {
      held = undefined;
      feedSetKeyNull();
      return;
    }
    if (sideFailed) return; // the feed never gets a key without its side
    const h: HeldKey = { key: result.key, publicKey: result.publicKey };
    if (side === undefined) {
      held = h; // applied when the side is ready; only the latest is held
      return;
    }
    giveKey(h);
  }

  function resume(): void {
    if (stopped) return;
    try {
      feed.resume();
    } catch {
      log('live feed: resume failed');
    }
    try {
      privateFeed?.resume();
    } catch {
      log('private feed: resume failed');
    }
  }

  function stopSync(): void {
    if (stopped) return;
    stopped = true;
    held = undefined;
    // The derived recorder first: its spans end as a shutdown, not as the lost connection the feed's stop would otherwise look like.
    toRecorder((r) => r.beginShutdown());
    try {
      pins?.releaseAll();
    } catch {
      log('recorder: the flagged markets could not be let go');
    }
    // The feed next, so its close is queued for the raw file before the raw recorder's final flush; then the hub.
    try {
      feed.stop();
    } catch {
      log('live feed: stop failed');
    }
    // The private feed next (its close is queued for its raw file too), then the hub.
    try {
      privateFeed?.stop();
    } catch {
      log('private feed: stop failed');
    }
    try {
      hub.stop();
    } catch {
      log('live hub: stop failed');
    }
  }

  let recorderStopping: Promise<void> | undefined;
  function stopRecorder(): Promise<void> {
    return (recorderStopping ??= (async () => {
      const r = liveRecorder;
      if (r === undefined) return;
      try {
        await r.stop(); // closes its spans and writes what it holds, within its own bound
      } catch {
        log('recorder: stop failed');
      }
    })());
  }

  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    return (stopping ??= (async () => {
      stopSync(); // the feed must have stopped before the recorder's last flush
      // The two raw recorders stop side by side: a hung flush of one never keeps the other from stopping.
      await Promise.allSettled([
        (async () => {
          try {
            await raw.stop(); // the final flush and the stop line
          } catch {
            log('raw feed: stop failed');
          }
        })(),
        (async () => {
          try {
            await privateRaw?.stop();
          } catch {
            log('private raw feed: stop failed');
          }
        })(),
      ]);
      try {
        await sideReady; // a side still starting is stopped once it is up
        await side?.stop();
      } catch {
        log('live feed: the simulated Kalshi did not stop cleanly');
      }
    })());
  }

  return {
    hub,
    setReadKey,
    privateLive,
    privateSilentMs,
    recordRest,
    recordPage,
    watchBook,
    bookForOrders,
    onPrivate,
    resume,
    stopSync,
    storageReady,
    onSettings,
    onRecorded,
    stopRecorder,
    stop,
    simulatedRest,
  };
}
