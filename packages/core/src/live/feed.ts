/**
 * The authenticated WebSocket feed. Runs in the core only: the read key arrives as a signer, never as text kept here.
 *
 * What it does:
 *  - one connection, signed fresh at every attempt; one subscription per channel (`ticker`, `trade`, `orderbook_delta`,
 *    `market_lifecycle_v2`); markets are added and removed with `update_subscription`, reference-counted across panels with a
 *    grace before one is removed;
 *  - the lifecycle channel cannot be filtered by market, so it is filtered here: the watched markets' messages
 *    pass, and so do `created` and `event_fee_update` for a watched event (`watchEvent`); everything else is dropped;
 *  - order books in YES terms (`use_yes_price: true`): a snapshot replaces the book, deltas for a market with no snapshot are
 *    dropped, and a `seq` gap, a negative level or a crossed book forces a resync through `get_snapshot`, falling back to
 *    unsubscribe and subscribe; a book that keeps disagreeing with the ticker's best bid and ask is marked unreliable
 *    (the safety net for the one thing the crossed-book alarm cannot catch: the wrong reading of `use_yes_price`);
 *  - reconnects with backoff, a watchdog on Kalshi's pings, a deadline on every command, a stop on refused authentication, a long
 *    wait on 429, an immediate reconnect on `resume`, and a re-snapshot of everything after every reconnect.
 *
 * Nothing but counts and fixed phrases leaves this module: Kalshi's error text is never kept, and no price or ID is logged.
 * No callback can bring the core down: each event and timer runs inside a guard that counts the failure and carries on.
 */
import './ws-env';
import type { KalshiEnvironment, Signer } from '@improvedbroccoli/kalshi-sign';
import { addressVerdict, authHeaders, FEED_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import type { FeedState } from '@improvedbroccoli/protocol';
import WebSocket from 'ws';
import { GRACE_MS } from './constants';
import { parseServerMessage, type FeedData, type ServerMessage } from './messages';
import { OrderBook, type Level } from './order-book';
import type { WsFactory } from './ws-factory';

export type { FeedState };
type Channel = 'ticker' | 'trade' | 'orderbook_delta' | 'market_lifecycle_v2';
const CHANNELS: readonly Channel[] = ['ticker', 'trade', 'orderbook_delta', 'market_lifecycle_v2'];
const WS_PATH = '/trade-api/ws/v2';
/** A real snapshot is a few KB; this is generous, and still bounded. */
const MAX_PAYLOAD = 2 * 1024 * 1024;
/** The most distinct error codes kept in the counts; the rest are counted together. */
const MAX_ERROR_CODES = 30;
/** The same command this many times in a row, with no progress, is taken as a refusal. */
const MAX_REPEATS = 5;

/**
 * Whether the feed may connect to this address, by the rule the REST client uses too (`addressVerdict` in
 * `@improvedbroccoli/kalshi-sign`): `wss:` only on Kalshi's production domain; `ws:` only on a loopback host (a test's fake); never with a
 * user name, password, query or fragment. An address on Kalshi's demo domain, on a host that is not Kalshi's (a
 * mistyped or look-alike one would get the signed headers), a `ws:` address anywhere else, another scheme or something that is not
 * an address is refused. Says nothing about the address when it refuses.
 */
function addressAllowed(address: string, environment: KalshiEnvironment): boolean {
  return addressVerdict(address, environment, FEED_SCHEMES) === 'taken';
}

export interface FeedOptions {
  /** Required; only `'production'` is accepted, and the type alone doesn't hold for a value read from a file or the page. A feed refuses an address on Kalshi's demo domain. */
  environment: KalshiEnvironment;
  /**
   * `wss://external-api-ws.kalshi.com/trade-api/ws/v2`, or the fake's address (a function if it is known only later). A string is checked
   * when the feed is made (a refused one throws); a function's address at every connection attempt (a refused one stops the feed).
   */
  url: string | (() => string);
  /** Milliseconds. Injectable for tests. */
  now?: () => number;
  /** The time the connection's headers are signed with (step 9c-i: Kalshi's time by the measured offset). Default: `now`. */
  signNow?: () => number;
  /** 0..1. Injectable for tests. */
  random?: () => number;
  /** How long a market stays subscribed after its last watcher left. Default 30 s. */
  graceMs?: number;
  /** Reconnect backoff: first delay, ceiling and jitter. Defaults 1 s, 60 s, 0.2. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  jitter?: number;
  /** A session this old with no trouble resets the backoff. Default 60 s. */
  healthyMs?: number;
  /** No ping or message for this long means the connection is dead. Default 30 s (Kalshi pings every 10 s). */
  pingTimeoutMs?: number;
  /** How often the watchdog looks. Default 5 s. */
  watchdogMs?: number;
  /** A command with no reply after this long means the connection cannot be trusted: reconnect. Default 10 s. */
  commandTimeoutMs?: number;
  /** The least time between resyncs, and how long a resync may take before the fallback. Default 5 s each. */
  resyncMinIntervalMs?: number;
  snapshotWaitMs?: number;
  /**
   * Rounds without a market's snapshot (a wait, one more request for it, a second wait) before its book is given up for the session;
   * each round but the last rebuilds the order-book subscription. Default 3.
   */
  maxSnapshotFailures?: number;
  /** A 429 on the handshake waits at least this long. Default 60 s. */
  rateLimitWaitMs?: number;
  /** After Kalshi refuses the read key, how long before it is tried once more (a refusal can be temporary: the PC's clock off, a hiccup). Default 10 minutes. */
  authRetryMs?: number;
  /** The least time between two "trades were missed" signals (one more follows at the end if some were held back). Default 5 s. */
  missedTradesCooldownMs?: number;
  /** A book that differs from the ticker's best bid and ask for this long is marked unreliable. Default 10 s. */
  disagreeMs?: number;
  /** The same line is logged at most this often. Default 5 s. */
  logEveryMs?: number;

  onState?: (state: FeedState, detail: string) => void;
  /**
   * A ticker, trade or lifecycle message for a market someone watches; a lifecycle `created` (a new market) or a fee update for an
   * event someone watches.
   */
  onData?: (message: FeedData) => void;
  /** A watched book changed (or lost its sync): read it with `bookOf`. */
  onBook?: (ticker: string) => void;
  /**
   * A market starts being RECORDED or stops: `trades` for the market (its first watcher that wants it recorded came, or the last one left
   * and the grace ended; a watcher that only shows a price does not count: `watch`'s `record`), `book` for its order book (likewise, a
   * watcher that wants the book recorded: one that shows the book unrecorded, the event grid's, does not count).
   */
  onWatch?: (ticker: string, kind: 'trades' | 'book', on: boolean) => void;
  /**
   * A session that had opened has ended (the connection was lost or dropped), before anything is said about its books and trades. A
   * connection attempt that never opened (a refused handshake, a failure to start) is not a session and is not reported. `lastAliveMs`
   * is when something (a message or a ping) last arrived on it: what was delivered up to then is complete, what follows is not
   * (after a sleep or a silent network loss that is long before this is called).
   */
  onSessionEnd?: (lastAliveMs: number) => void;
  /**
   * Kalshi has confirmed the market on the trade channel (it is in the channel's subscription), for a market a watcher wants RECORDED:
   * its trades are delivered from now. Said again for a market already confirmed when it is asked for again (idempotent).
   */
  onTradesConfirmed?: (ticker: string) => void;
  /** Kalshi will not deliver the trades of this market for the rest of the session (a refusal of the trade subscription). */
  onRefused?: (ticker: string) => void;
  /** A new session is up and its subscriptions are being restored (also the first one): anything built from live data should be refreshed. */
  onSession?: (info: { first: boolean }) => void;
  /** Trade messages were missed (a gap, or the loss of a session that had opened): bars built from them should be refreshed. Not said for an attempt that never opened. */
  onMissedTrades?: () => void;
  /** A lifecycle or fee-update message was missed (a gap on the lifecycle channel): Kalshi replays nothing, so what they carried should be read again. */
  onMissedLifecycle?: () => void;
  /**
   * Every frame received, before anything parses or acts on it, and every command sent (after it is sent), for the raw recorder. Called
   * through the feed's guard: a throw is swallowed and counted, never reaches the feed. Keep it quick (it runs on the feed's path), and
   * never log a frame's contents.
   */
  onRaw?: (frame: RawFrame) => void;
  /**
   * A session opened, a session that had opened ended (never said for an attempt that never opened, like `onSessionEnd`), a ping arrived
   * on a live session, or a gap in a subscription's `seq` was detected. Called through the feed's guard, like `onRaw`.
   */
  onRawEvent?: (event: RawEvent) => void;
  /** A line for the log. Fixed phrases and counts only. */
  log?: (line: string) => void;
  /** Opens the feed's socket (default: `new WebSocket(address, options)` from `ws`, exactly as before). A test seam only (the replay tests, KaDesk's decision 48 point 7). */
  socketFactory?: WsFactory;
}

/** A frame the feed received (before it's parsed) or a command it sent. */
export interface RawFrame {
  /** When it was received or sent: the feed's clock (`now`), milliseconds. */
  atMs: number;
  /** The session's number: 1 for the first socket this feed creates, counting up with each new socket (an attempt that never opened takes a number too). */
  connection: number;
  direction: 'in' | 'out';
  /** The text exactly as received or sent; for a binary frame, its bytes in base64. */
  data: string;
  binary: boolean;
}

/** Something about a connection that replay needs. */
export type RawEvent =
  | { kind: 'open'; atMs: number; connection: number }
  | { kind: 'close'; atMs: number; connection: number; code?: number }
  /** A WebSocket ping arrived on a live session. The feed counts it as life (it resets the silence timer), so replay needs it. */
  | { kind: 'ping'; atMs: number; connection: number }
  | { kind: 'gap'; atMs: number; connection: number; sid: number; expected: number; got: number };

export interface FeedStats {
  state: FeedState;
  /** Messages received per kind since the start. */
  received: Record<string, number>;
  /** Messages that could not be read or handled (including a callback that threw). */
  bad: number;
  /** Lifecycle messages kept with an unreadable strike field (`unreadable` on the message: `additional_metadata` or a strike). */
  unreadable: number;
  gaps: number;
  resyncs: number;
  rebuilds: number;
  negatives: number;
  crossed: number;
  droppedDeltas: number;
  reconnects: number;
  /** Commands that got no answer in time. */
  commandTimeouts: number;
  /** Books marked unreliable because they disagreed with the ticker for a while. */
  disagreements: number;
  /** Deltas whose `clock` was not above the book's (several deltas can share a clock, and clocks can go down across exchange maintenance; these are counted, not skipped). */
  clockNotAbove: number;
  /** Books given up for the session because no snapshot ever came. */
  unavailableBooks: number;
  /** Kalshi error codes received, as `code -> count`. */
  errors: Record<string, number>;
  rejectedMarkets: number;
  /** The first `seq` seen on each channel of the latest session (the docs do not say where it starts), or null. */
  firstSeq: Record<string, number | null>;
  subscriptions: Record<string, number>;
}

interface Pending {
  channel: Channel;
  kind: 'subscribe' | 'add' | 'delete' | 'unsubscribe';
  tickers: string[];
  /** The command carried `send_initial_snapshot`, so an error 11 may be about that and not about the markets. */
  initial?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface ChannelState {
  sid: number | undefined;
  /** A command for this channel is waiting for its reply. */
  busy: boolean;
  /** The markets Kalshi has confirmed. */
  actual: Set<string>;
  lastSeq: number | null;
  /** The last command sent for this channel and how many times in a row it was repeated without progress. */
  lastCommand: string;
  repeats: number;
}

interface Session {
  socket: WebSocket;
  closed: boolean;
  /** This session's number for the raw recorder: 1 for the first socket the feed creates, counting up. */
  connection: number;
  /** The connection reached open: only a session that did is reported as ended (a failed attempt recorded nothing). */
  opened: boolean;
  channels: Map<Channel, ChannelState>;
  pending: Map<number, Pending>;
  nextId: number;
  lastRx: number;
  /** `channel|ticker` pairs Kalshi refused (a limit, a bad parameter): not asked for again in this session. */
  rejected: Set<string>;
  /** Kalshi answered "invalid parameter" to a command that carried `send_initial_snapshot`: it is left out for this session. */
  noInitialSnapshot: boolean;
  errorStreak: number;
  firstSeq: Partial<Record<Channel, number>>;
}

interface Watch {
  refs: number;
  bookRefs: number;
  /** Set while the market lingers after its last watcher left. */
  lingerTimer: ReturnType<typeof setTimeout> | undefined;
  bookLingerTimer: ReturnType<typeof setTimeout> | undefined;
  /** The market is wanted for ticker/trade until this lapses. */
  lingering: boolean;
  bookLingering: boolean;
  /** Watchers that want the market RECORDED: a quote-only watcher (a watchlist row) does not, though it subscribes the same channels. */
  recordRefs: number;
  recordLingerTimer: ReturnType<typeof setTimeout> | undefined;
  /** The recorder has been told to record this market and not yet told to stop. */
  recording: boolean;
  /**
   * Watchers that want the book AND want it recorded: the event grid shows books it does not record, so a book is
   * recorded only while one of these holds it (and for the grace after), however many other watchers keep the book itself.
   */
  recordBookRefs: number;
  recordBookLingerTimer: ReturnType<typeof setTimeout> | undefined;
  /** The recorder has been told to record this market's book and not yet told to stop. */
  bookRecording: boolean;
}

interface BookState {
  book: OrderBook;
  /** A snapshot has been applied since the last resync was asked for. */
  synced: boolean;
  /** Crossed again soon after a resync: the book cannot be trusted. */
  crossedUnreliable: boolean;
  lastCrossResync: number;
  /** The book has differed from the ticker's best bid and ask for `disagreeMs`. */
  disagrees: boolean;
  mismatchSince: number | null;
  /** Rounds without a snapshot this market has had (see `maxSnapshotFailures`); each but the last rebuilt the subscription. */
  failures: number;
  /** No snapshot ever came: given up for this session. */
  unavailable: boolean;
}

export class LiveFeed {
  private readonly o: FeedOptions;
  /** The environment this feed talks to; the services built on it check it against their store. */
  readonly environment: KalshiEnvironment;
  private readonly now: () => number;
  private readonly signNow: () => number;
  private readonly random: () => number;
  private signer: { signer: Signer; keyId: string } | undefined;
  private session: Session | undefined;
  private state: FeedState = 'no-key';
  private everLive = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private authRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private healthyTimer: ReturnType<typeof setTimeout> | undefined;
  private resyncTimer: ReturnType<typeof setTimeout> | undefined;
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  private missedCooldown: ReturnType<typeof setTimeout> | undefined;
  private missedAgain = false;
  private lastResyncAt = 0;
  private readonly resyncWanted = new Set<string>();
  private snapshotAttempts = 0;
  private stopped = false;
  /** Bumped per connection attempt, so events of an old socket are ignored. */
  private generation = 0;
  /** Sockets created so far: the raw recorder's connection number. */
  private connections = 0;
  private readonly logTimes = new Map<string, number>();

  private readonly watches = new Map<string, Watch>();
  /** Watched events, by event ticker; one lingering after its last watcher left has `refs` 0 and a timer. */
  private readonly eventWatches = new Map<string, { refs: number; lingerTimer: ReturnType<typeof setTimeout> | undefined }>();
  private readonly books = new Map<string, BookState>();
  /** The latest best bid and ask from the ticker, for the markets whose book is watched. */
  private readonly quotes = new Map<string, { bid: number | null; ask: number | null }>();
  private readonly counters: FeedStats = {
    state: 'no-key',
    received: {},
    bad: 0,
    unreadable: 0,
    gaps: 0,
    resyncs: 0,
    rebuilds: 0,
    negatives: 0,
    crossed: 0,
    droppedDeltas: 0,
    reconnects: 0,
    commandTimeouts: 0,
    disagreements: 0,
    clockNotAbove: 0,
    unavailableBooks: 0,
    errors: {},
    rejectedMarkets: 0,
    firstSeq: {},
    subscriptions: {},
  };

  constructor(options: FeedOptions) {
    if (options?.environment !== 'production') {
      throw new Error('the live feed needs its environment: production');
    }
    this.environment = options.environment;
    if (typeof options.url === 'string' && !addressAllowed(options.url, this.environment)) {
      throw new Error(`a ${this.environment} live feed can't use that address`);
    }
    this.o = options;
    this.now = options.now ?? Date.now;
    this.signNow = options.signNow ?? this.now;
    this.random = options.random ?? Math.random;
  }

  // ---- public ---------------------------------------------------------------------------

  get currentState(): FeedState {
    return this.state;
  }

  /**
   * How long since Kalshi was last heard on the connection (a message or a ping), in ms: the order gateway's freshness check (step 9c-ii,
   * KaDesk's decision 41 point 1). Undefined unless the feed is live on an open connection.
   */
  silentMs(): number | undefined {
    const s = this.session;
    if (this.state !== 'live' || !s || s.closed || s.socket.readyState !== WebSocket.OPEN) return undefined;
    return this.now() - s.lastRx;
  }

  stats(): FeedStats {
    const subscriptions: Record<string, number> = {};
    for (const [channel, ch] of this.session?.channels ?? []) if (ch.sid !== undefined) subscriptions[channel] = ch.actual.size;
    return { ...this.counters, state: this.state, received: { ...this.counters.received }, errors: { ...this.counters.errors }, firstSeq: { ...this.counters.firstSeq }, subscriptions };
  }

  /**
   * Uses this read key from now on (none: the feed stops and waits). The signer signs every handshake afresh. The same key again
   * (the key service sends it at every refresh) changes nothing and does not disturb a working connection.
   */
  setKey(key: { signer: Signer; keyId: string } | null): void {
    if (this.stopped) return;
    if (key && this.signer && key.keyId === this.signer.keyId && this.state !== 'no-key' && this.state !== 'auth-failed') {
      this.signer = key;
      return;
    }
    this.signer = key ?? undefined;
    this.attempts = 0;
    this.dropSession();
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.authRetryTimer);
    if (!key) return this.setState('no-key', 'no read key');
    this.connect();
  }

  /** Wake from sleep, or the network changed: reconnect at once. */
  resume(): void {
    if (this.stopped || !this.signer) return;
    this.attempts = 0;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.authRetryTimer);
    this.dropSession();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.authRetryTimer);
    clearTimeout(this.healthyTimer);
    clearTimeout(this.snapshotTimer);
    clearTimeout(this.missedCooldown);
    this.missedCooldown = undefined;
    clearInterval(this.watchdog);
    for (const w of this.watches.values()) {
      clearTimeout(w.lingerTimer);
      clearTimeout(w.bookLingerTimer);
      clearTimeout(w.recordLingerTimer);
      clearTimeout(w.recordBookLingerTimer);
    }
    for (const e of this.eventWatches.values()) clearTimeout(e.lingerTimer);
    this.dropSession();
    this.setState('stopped', 'stopped');
  }

  /**
   * Wants live data for a market (`book`: and its order book). Returns the release function. A market stays subscribed for the
   * grace period after its last watcher released it, so switching panels does not churn the subscription.
   *
   * `record` (default true) says the watcher wants the market RECORDED: the recorder is told (`onWatch` 'trades') while any such
   * watcher holds it, and for the grace after. A watcher that only shows a price (a watchlist row) passes false: the market is
   * subscribed all the same, but nothing is recorded for it on its account. The same goes for the book (`onWatch` 'book'): it is
   * recorded while a watcher that wants both the book and recording holds it, and for the grace after; a watcher that shows the book
   * with `record: false` (the event grid) gets the book all the same, synced and read through `bookOf`.
   */
  watch(ticker: string, opts: { book: boolean; record?: boolean }): () => void {
    const record = opts.record !== false;
    let w = this.watches.get(ticker);
    if (!w) {
      w = {
        refs: 0, bookRefs: 0, lingerTimer: undefined, bookLingerTimer: undefined, lingering: false, bookLingering: false,
        recordRefs: 0, recordLingerTimer: undefined, recording: false, recordBookRefs: 0, recordBookLingerTimer: undefined, bookRecording: false,
      };
      this.watches.set(ticker, w);
    }
    clearTimeout(w.lingerTimer);
    w.lingering = false;
    w.refs += 1;
    if (record) {
      clearTimeout(w.recordLingerTimer);
      w.recordRefs += 1;
      if (!w.recording) {
        w.recording = true;
        this.guard(() => this.o.onWatch?.(ticker, 'trades', true))();
        // Already on the trade subscription (it was kept through the grace after an earlier watcher left): confirmed now.
        if (this.session?.channels.get('trade')?.actual.has(ticker)) this.guard(() => this.o.onTradesConfirmed?.(ticker))();
      }
    }
    if (opts.book) {
      clearTimeout(w.bookLingerTimer);
      w.bookLingering = false;
      w.bookRefs += 1;
      if (!this.books.has(ticker)) {
        const refused = this.session?.rejected.has(`orderbook_delta|${ticker}`) ?? false; // refused earlier in this session: it will never be subscribed
        this.books.set(ticker, { book: new OrderBook(), synced: false, crossedUnreliable: false, lastCrossResync: 0, disagrees: false, mismatchSince: null, failures: 0, unavailable: refused });
      }
      if (record) {
        clearTimeout(w.recordBookLingerTimer);
        w.recordBookRefs += 1;
        if (!w.bookRecording) {
          // The book may already be held for a watcher that does not record it: the recorder starts its book span from how it stands now.
          w.bookRecording = true;
          this.guard(() => this.o.onWatch?.(ticker, 'book', true))();
        }
      }
    }
    this.reconcile();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.watches.get(ticker);
      if (!cur) return;
      cur.refs -= 1;
      if (opts.book) cur.bookRefs -= 1;
      const grace = this.o.graceMs ?? GRACE_MS;
      if (record) {
        cur.recordRefs -= 1;
        if (cur.recordRefs === 0) {
          cur.recordLingerTimer = setTimeout(
            this.guard(() => {
              if (cur.recording && cur.recordRefs === 0) {
                cur.recording = false;
                this.o.onWatch?.(ticker, 'trades', false);
              }
            }),
            grace,
          );
          cur.recordLingerTimer.unref?.();
        }
      }
      if (opts.book && record) {
        cur.recordBookRefs -= 1;
        if (cur.recordBookRefs === 0) {
          // The book's recording ends after the grace, whether or not a watcher that does not record it keeps the book itself.
          cur.recordBookLingerTimer = setTimeout(
            this.guard(() => {
              if (cur.bookRecording && cur.recordBookRefs === 0) {
                cur.bookRecording = false;
                this.o.onWatch?.(ticker, 'book', false);
              }
            }),
            grace,
          );
          cur.recordBookLingerTimer.unref?.();
        }
      }
      if (opts.book && cur.bookRefs === 0) {
        cur.bookLingering = true;
        cur.bookLingerTimer = setTimeout(
          this.guard(() => {
            cur.bookLingering = false;
            this.books.delete(ticker);
            this.quotes.delete(ticker);
            // The book is gone, so its recording ends too, if its own timer has not ended it already.
            clearTimeout(cur.recordBookLingerTimer);
            if (cur.bookRecording) {
              cur.bookRecording = false;
              this.o.onWatch?.(ticker, 'book', false);
            }
            this.reconcile();
          }),
          grace,
        );
        cur.bookLingerTimer.unref?.();
      }
      if (cur.refs === 0) {
        cur.lingering = true;
        cur.lingerTimer = setTimeout(
          this.guard(() => {
            this.watches.delete(ticker);
            clearTimeout(cur.recordLingerTimer);
            if (cur.recording) {
              cur.recording = false;
              this.o.onWatch?.(ticker, 'trades', false);
            }
            // The whole watch is going: a book recording still on ends with it, so a book is never left announced on and never off.
            clearTimeout(cur.recordBookLingerTimer);
            if (cur.bookRecording) {
              cur.bookRecording = false;
              this.o.onWatch?.(ticker, 'book', false);
            }
            this.reconcile();
          }),
          grace,
        );
        cur.lingerTimer.unref?.();
      }
    };
  }

  /**
   * Wants the lifecycle messages that concern an event as a whole: `created` for a new market in it, and its fee
   * updates. Returns the release function. Reference-counted, with the same grace as a market watch; while any event (or market)
   * is watched, the lifecycle channel is subscribed.
   */
  watchEvent(eventTicker: string): () => void {
    let w = this.eventWatches.get(eventTicker);
    if (!w) {
      w = { refs: 0, lingerTimer: undefined };
      this.eventWatches.set(eventTicker, w);
    }
    clearTimeout(w.lingerTimer);
    w.lingerTimer = undefined;
    w.refs += 1;
    this.reconcile();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.eventWatches.get(eventTicker);
      if (!cur || --cur.refs > 0) return;
      cur.lingerTimer = setTimeout(
        this.guard(() => {
          this.eventWatches.delete(eventTicker);
          this.reconcile();
        }),
        this.o.graceMs ?? GRACE_MS,
      );
      cur.lingerTimer.unref?.();
    };
  }

  /** How a watched book stands, cheaply (it is asked about for every book change). Undefined for a market whose book is not watched. */
  bookStatus(ticker: string): 'reliable' | 'resyncing' | 'unavailable' | undefined {
    const b = this.books.get(ticker);
    if (!b) return undefined;
    if (b.unavailable) return 'unavailable';
    return b.synced && !b.crossedUnreliable && !b.disagrees ? 'reliable' : 'resyncing';
  }

  /** The book of a market whose book is watched (or lingering), or undefined. */
  bookOf(
    ticker: string,
    maxLevels = 50,
  ): { bids: Level[]; asks: Level[]; bestBid: Level | null; bestAsk: Level | null; synced: boolean; reliable: boolean; unavailable: boolean } | undefined {
    const b = this.books.get(ticker);
    if (!b) return undefined;
    const { bids, asks } = b.book.levels(maxLevels);
    return {
      bids,
      asks,
      bestBid: b.book.bestBid(),
      bestAsk: b.book.bestAsk(),
      synced: b.synced,
      reliable: b.synced && !b.crossedUnreliable && !b.disagrees && !b.unavailable,
      unavailable: b.unavailable,
    };
  }

  // ---- small helpers ---------------------------------------------------------------------------

  private setState(state: FeedState, detail: string): void {
    if (this.state === state && state !== 'auth-failed') return;
    this.state = state;
    this.guard(() => this.o.onState?.(state, detail))();
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  /** The same line at most every `logEveryMs`: a fault that repeats at message rate must not become a flood. */
  private logLimited(key: string, line: string): void {
    const t = this.now();
    const last = this.logTimes.get(key);
    if (last !== undefined && t - last < (this.o.logEveryMs ?? 5_000)) return;
    this.logTimes.set(key, t);
    this.log(line);
  }

  private count(kind: string): void {
    this.counters.received[kind] = (this.counters.received[kind] ?? 0) + 1;
  }

  /** Runs a callback, timer or event body so that a failure in it is counted and cannot reach the core as an uncaught exception. */
  private guard<A extends unknown[]>(f: (...args: A) => void): (...args: A) => void {
    return (...args: A) => {
      try {
        f(...args);
      } catch {
        this.counters.bad += 1;
        this.logLimited('callback', 'an event could not be handled');
      }
    };
  }

  /** Tells the owner that trades may have been missed: at once, then at most every cooldown (one more at the end if some were held back). */
  private signalMissedTrades(): void {
    if (this.missedCooldown) {
      this.missedAgain = true;
      return;
    }
    this.guard(() => this.o.onMissedTrades?.())();
    this.missedCooldown = setTimeout(
      this.guard(() => {
        this.missedCooldown = undefined;
        if (this.missedAgain) {
          this.missedAgain = false;
          this.signalMissedTrades();
        }
      }),
      this.o.missedTradesCooldownMs ?? 5_000,
    );
    this.missedCooldown.unref?.();
  }

  /** Every book has lost its sync (and the owner is told). */
  private unsyncBooks(): void {
    for (const [ticker, b] of this.books) {
      if (b.synced) {
        b.synced = false;
        this.guard(() => this.o.onBook?.(ticker))();
      }
    }
  }

  /** The session has ended: a book given up, or marked as disagreeing, was so only for that session. */
  private freshChanceForBooks(): void {
    for (const [ticker, b] of this.books) {
      const changed = b.unavailable || b.disagrees;
      b.unavailable = false;
      b.failures = 0;
      b.disagrees = false;
      b.mismatchSince = null;
      if (changed) this.guard(() => this.o.onBook?.(ticker))();
    }
  }

  private clearResync(): void {
    clearTimeout(this.resyncTimer);
    this.resyncTimer = undefined; // a cleared timer is still an object: without this, `requestResync` would think one was queued
    this.resyncWanted.clear();
    this.snapshotAttempts = 0;
    this.lastResyncAt = 0;
  }

  private takePending(session: Session, id: number | null): Pending | undefined {
    if (id === null) return undefined;
    const p = session.pending.get(id);
    if (!p) return undefined;
    clearTimeout(p.timer);
    session.pending.delete(id);
    return p;
  }

  private clearPending(session: Session): void {
    for (const p of session.pending.values()) clearTimeout(p.timer);
    session.pending.clear();
  }

  // ---- connecting ----------------------------------------------------------------------

  private connect(): void {
    if (this.stopped || !this.signer) return;
    const gen = ++this.generation;
    this.clearResync();
    let address: string | undefined;
    try {
      address = typeof this.o.url === 'function' ? this.o.url() : this.o.url;
    } catch {
      address = undefined; // the attempt fails below, as any that cannot start
    }
    if (address !== undefined && !addressAllowed(address, this.environment)) {
      // No attempt, no retry (a retry would be refused the same way), and nothing about the address in the state or the log. The feed is
      // not stopped for good: `resume()` or a new key calls this again and asks the function again, which is harmless (a refused address
      // is never connected to), and an address that has become allowed then connects.
      this.setState('stopped', 'the connection address is not one this environment may use');
      return;
    }
    this.setState(this.everLive ? 'reconnecting' : 'connecting', 'connecting');
    let socket: WebSocket;
    try {
      if (address === undefined) throw new Error('no address');
      // Fresh headers for every attempt: the timestamp is part of what is signed.
      const headers: Record<string, string> = { ...authHeaders(this.signer.signer, this.signer.keyId, 'GET', WS_PATH, this.signNow()) };
      const socketOptions = { headers, handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: MAX_PAYLOAD };
      socket = this.o.socketFactory ? this.o.socketFactory(address, socketOptions) : new WebSocket(address, socketOptions);
    } catch {
      this.scheduleReconnect(0, 'could not start the connection');
      return;
    }
    const session: Session = {
      socket,
      connection: ++this.connections,
      closed: false,
      opened: false,
      channels: new Map(CHANNELS.map((c) => [c, { sid: undefined, busy: false, actual: new Set(), lastSeq: null, lastCommand: '', repeats: 0 }])),
      pending: new Map(),
      nextId: 1,
      lastRx: this.now(),
      rejected: new Set(),
      noInitialSnapshot: false,
      errorStreak: 0,
      firstSeq: {},
    };
    this.session = session;
    const live = () => gen === this.generation && !session.closed;

    socket.on(
      'open',
      this.guard(() => {
        if (!live()) return;
        session.opened = true;
        this.rawEvent({ kind: 'open', atMs: this.now(), connection: session.connection });
        session.lastRx = this.now();
        const first = !this.everLive;
        this.everLive = true;
        this.setState('live', 'connected');
        this.guard(() => this.o.onSession?.({ first }))();
        this.startWatchdog();
        clearTimeout(this.healthyTimer);
        this.healthyTimer = setTimeout(
          this.guard(() => {
            this.attempts = 0;
          }),
          this.o.healthyMs ?? 60_000,
        );
        this.healthyTimer.unref?.();
        // Nothing is replayed after a reconnect: every book starts again from a snapshot, and gets a fresh chance.
        for (const [ticker, b] of this.books) {
          b.synced = false;
          b.failures = 0;
          b.unavailable = false;
          b.mismatchSince = null;
          b.disagrees = false;
          this.guard(() => this.o.onBook?.(ticker))();
        }
        this.reconcile();
      }),
    );
    socket.on(
      'message',
      this.guard((data: WebSocket.RawData, isBinary?: boolean) => {
        if (!live()) return;
        const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        const binary = isBinary === true;
        // Handed over first, before anything parses or acts on the frame.
        const text = typeof data === 'string' ? data : bytes.toString('utf8'); // decoded once, for the recorder and the parser
        if (this.o.onRaw) {
          const frame: RawFrame = { atMs: this.now(), connection: session.connection, direction: 'in', data: binary ? bytes.toString('base64') : text, binary };
          this.guard(() => this.o.onRaw?.(frame))();
        }
        session.lastRx = this.now();
        this.handle(session, text);
      }),
    );
    socket.on(
      'ping',
      this.guard(() => {
        if (!live()) return;
        session.lastRx = this.now();
        this.rawEvent({ kind: 'ping', atMs: session.lastRx, connection: session.connection });
      }),
    );
    socket.on(
      'unexpected-response',
      this.guard((req: { destroy(): void }, res: { statusCode?: number; resume(): void }) => {
        if (!live()) return;
        const status = res.statusCode ?? 0;
        res.resume();
        req.destroy();
        this.onClosed(session, status);
      }),
    );
    socket.on('error', () => {
      /* the close event follows; the message could hold an address, so it is not kept */
    });
    socket.on(
      'close',
      this.guard((code?: number) => {
        if (gen === this.generation) this.onClosed(session, 0, typeof code === 'number' ? code : undefined);
      }),
    );
  }

  private onClosed(session: Session, handshakeStatus: number, code?: number): void {
    if (session.closed) return;
    session.closed = true;
    if (this.session === session) this.session = undefined;
    clearInterval(this.watchdog);
    clearTimeout(this.healthyTimer);
    clearTimeout(this.snapshotTimer);
    this.clearResync();
    this.clearPending(session);
    // Only a session that reached open ended anything: an outage of failed attempts is not reported as time that was recorded.
    if (session.opened) {
      this.rawEvent({ kind: 'close', atMs: this.now(), connection: session.connection, ...(code !== undefined ? { code } : {}) });
      this.guard(() => this.o.onSessionEnd?.(session.lastRx))();
    }
    this.unsyncBooks();
    this.freshChanceForBooks();
    if (session.opened) this.signalMissedTrades();
    if (this.stopped || !this.signer) return;
    if (handshakeStatus === 401 || handshakeStatus === 403) {
      this.setState('auth-failed', "Kalshi did not accept the read key (if the key is right, check the PC's clock); improvedbroccoli tries again in a few minutes");
      // A slow retry, not a quick one: a wrong key would be refused again (one handshake every ten minutes is nothing), but a refusal
      // from a clock that was off, or a hiccup, then mends itself. A new key (setKey) or a wake (resume) starts afresh at once.
      clearTimeout(this.authRetryTimer);
      this.authRetryTimer = setTimeout(
        this.guard(() => {
          if (this.state === 'auth-failed' && !this.stopped && this.signer) this.connect();
        }),
        this.o.authRetryMs ?? 10 * 60_000,
      );
      this.authRetryTimer.unref?.();
      return;
    }
    this.counters.reconnects += 1;
    const wait = handshakeStatus === 429 ? (this.o.rateLimitWaitMs ?? 60_000) : 0;
    this.scheduleReconnect(wait, handshakeStatus === 429 ? 'Kalshi is limiting connections' : 'connection lost');
  }

  private scheduleReconnect(minWaitMs: number, detail: string): void {
    clearTimeout(this.reconnectTimer);
    const base = this.o.backoffBaseMs ?? 1000;
    const max = this.o.backoffMaxMs ?? 60_000;
    const jitter = this.o.jitter ?? 0.2;
    const raw = Math.min(max, base * 2 ** this.attempts);
    const delay = Math.max(minWaitMs, Math.round(raw * (1 + (this.random() * 2 - 1) * jitter)));
    this.attempts += 1;
    this.setState(this.everLive ? 'reconnecting' : 'connecting', detail);
    this.reconnectTimer = setTimeout(
      this.guard(() => this.connect()),
      delay,
    );
    this.reconnectTimer.unref?.();
  }

  private dropSession(): void {
    const s = this.session;
    this.generation += 1; // events of the old socket are ignored from here
    clearInterval(this.watchdog);
    clearTimeout(this.healthyTimer);
    clearTimeout(this.snapshotTimer);
    this.clearResync();
    if (s) {
      s.closed = true;
      this.session = undefined;
      this.clearPending(s);
      try {
        s.socket.terminate();
      } catch {
        /* already gone */
      }
      if (s.opened) {
        this.rawEvent({ kind: 'close', atMs: this.now(), connection: s.connection });
        this.guard(() => this.o.onSessionEnd?.(s.lastRx))();
      }
      this.unsyncBooks();
      this.freshChanceForBooks();
      if (!this.stopped && s.opened) this.signalMissedTrades();
    }
  }

  private startWatchdog(): void {
    clearInterval(this.watchdog);
    const limit = this.o.pingTimeoutMs ?? 30_000;
    this.watchdog = setInterval(
      this.guard(() => {
        const s = this.session;
        if (!s || s.closed) return;
        if (this.now() - s.lastRx > limit) {
          this.logLimited('silence', 'no ping or message from Kalshi: reconnecting');
          try {
            s.socket.terminate(); // the close event reconnects
          } catch {
            /* gone */
          }
        }
      }),
      this.o.watchdogMs ?? 5_000,
    );
    this.watchdog.unref?.();
  }

  // ---- subscriptions -------------------------------------------------------------------

  /** The markets that should be on a channel now. Lifecycle has no markets: it is wanted (as `*`) while any market or event is. */
  private wanted(channel: Channel, session: Session): Set<string> {
    const out = new Set<string>();
    for (const [ticker, w] of this.watches) {
      const active = w.refs > 0 || w.lingering;
      if (!active) continue;
      if (channel === 'orderbook_delta') {
        if (w.bookRefs > 0 || w.bookLingering) out.add(ticker);
      } else out.add(ticker);
    }
    if (channel === 'market_lifecycle_v2') return (out.size > 0 || this.eventWatches.size > 0) && !session.rejected.has('market_lifecycle_v2|*') ? new Set(['*']) : new Set();
    for (const t of [...out]) if (session.rejected.has(`${channel}|${t}`)) out.delete(t);
    return out;
  }

  private sendCommand(session: Session, cmd: string, params: Record<string, unknown> | undefined, pending: Pending | null): void {
    if (session.socket.readyState !== WebSocket.OPEN) return;
    const id = session.nextId++;
    if (pending) {
      // A command that is never answered would leave its channel waiting for ever, while the pings keep the connection looking
      // alive: give it a deadline, and treat a miss as a broken connection (the reconnect restores everything).
      pending.timer = setTimeout(
        this.guard(() => {
          if (session.closed || session.pending.get(id) !== pending) return;
          this.counters.commandTimeouts += 1;
          this.logLimited('timeout', 'Kalshi did not answer a command: reconnecting');
          try {
            session.socket.terminate();
          } catch {
            /* gone */
          }
        }),
        this.o.commandTimeoutMs ?? 10_000,
      );
      pending.timer.unref?.();
      session.pending.set(id, pending);
      session.channels.get(pending.channel)!.busy = true;
    }
    try {
      const text = JSON.stringify({ id, cmd, ...(params ? { params } : {}) });
      session.socket.send(text);
      if (this.o.onRaw) {
        const frame: RawFrame = { atMs: this.now(), connection: session.connection, direction: 'out', data: text, binary: false };
        this.guard(() => this.o.onRaw?.(frame))();
      }
    } catch {
      /* the close event follows */
    }
  }

  /** Hands a connection event to the raw recorder, through the guard (a throw is counted, never propagates). */
  private rawEvent(event: RawEvent): void {
    if (this.o.onRawEvent) this.guard(() => this.o.onRawEvent?.(event))();
  }

  /** Kalshi will not take this market on this channel for the rest of the session. A refused book is unavailable, and says so. */
  private rejectMarket(session: Session, channel: Channel, ticker: string): void {
    session.rejected.add(`${channel}|${ticker}`);
    this.counters.rejectedMarkets += 1;
    if (channel === 'trade') this.guard(() => this.o.onRefused?.(ticker))();
    if (channel !== 'orderbook_delta') return;
    const b = this.books.get(ticker);
    if (b && !b.unavailable) {
      b.unavailable = true;
      this.counters.unavailableBooks += 1;
      this.guard(() => this.o.onBook?.(ticker))();
    }
  }

  /** Counts the same command repeated without progress; at the limit the markets in it are treated as refused. Returns true if refused. */
  private refuseIfRepeating(session: Session, ch: ChannelState, channel: Channel, key: string, tickers: string[]): boolean {
    if (ch.lastCommand === key) ch.repeats += 1;
    else {
      ch.lastCommand = key;
      ch.repeats = 0;
    }
    if (ch.repeats < MAX_REPEATS) return false;
    for (const t of tickers) this.rejectMarket(session, channel, t);
    if (tickers.length === 0) session.rejected.add(`${channel}|*`);
    ch.lastCommand = '';
    ch.repeats = 0;
    this.logLimited('repeat', 'the same command made no progress: not asking again this session');
    return true;
  }

  /** Brings each channel to what is wanted: one command at a time per channel. */
  private reconcile(): void {
    const s = this.session;
    if (!s || s.closed || s.socket.readyState !== WebSocket.OPEN) return;
    for (const channel of CHANNELS) {
      const ch = s.channels.get(channel)!;
      if (ch.busy) continue;
      const want = this.wanted(channel, s);
      if (ch.sid === undefined) {
        if (want.size === 0) continue;
        const tickers = channel === 'market_lifecycle_v2' ? [] : [...want];
        if (this.refuseIfRepeating(s, ch, channel, `subscribe|${tickers.join(',')}`, tickers)) continue;
        const params: Record<string, unknown> = { channels: [channel] };
        if (channel !== 'market_lifecycle_v2') params.market_tickers = tickers;
        if (channel === 'orderbook_delta') params.use_yes_price = true; // always: NO-side levels then arrive in YES terms
        const initial = channel === 'ticker' && !s.noInitialSnapshot;
        if (initial) params.send_initial_snapshot = true;
        this.sendCommand(s, 'subscribe', params, { channel, kind: 'subscribe', tickers, initial });
        continue;
      }
      if (want.size === 0) {
        this.sendCommand(s, 'unsubscribe', { sids: [ch.sid] }, { channel, kind: 'unsubscribe', tickers: [] });
        continue;
      }
      if (channel === 'market_lifecycle_v2') continue;
      const add = [...want].filter((t) => !ch.actual.has(t));
      const del = [...ch.actual].filter((t) => !want.has(t));
      if (add.length > 0) {
        if (this.refuseIfRepeating(s, ch, channel, `add|${add.join(',')}`, add)) continue;
        const params: Record<string, unknown> = { sids: [ch.sid], market_tickers: add, action: 'add_markets' };
        const initial = channel === 'ticker' && !s.noInitialSnapshot;
        if (initial) params.send_initial_snapshot = true; // the markets added get their current ticker at once
        this.sendCommand(s, 'update_subscription', params, { channel, kind: 'add', tickers: add, initial });
      } else if (del.length > 0) {
        if (this.refuseIfRepeating(s, ch, channel, `delete|${del.join(',')}`, [])) continue;
        this.sendCommand(s, 'update_subscription', { sids: [ch.sid], market_tickers: del, action: 'delete_markets' }, { channel, kind: 'delete', tickers: del });
      }
    }
  }

  // ---- messages ------------------------------------------------------------------------

  /** Starts a channel's sequence count from this message, whichever message it was (its sid says which channel). */
  private rebase(session: Session, sid: number | null, seq: number | null): void {
    if (sid === null || seq === null) return;
    const channel = this.channelOfSid(session, sid);
    if (channel) session.channels.get(channel)!.lastSeq = seq;
  }

  private handle(session: Session, text: string): void {
    const m = parseServerMessage(text);
    this.count(m.kind);
    switch (m.kind) {
      case 'bad':
        this.counters.bad += 1;
        return;
      case 'ignored': {
        // A type improvedbroccoli drops still takes its number: Kalshi's docs give `event_lifecycle` the lifecycle subscription's sid and seq
        // ("Market & Event Lifecycle"; their examples number it with the channel's other messages). Skipped, each new event on the
        // exchange looked like a missed lifecycle message and voided every event view's proof until a read (seen 2026-11-24, the
        // event tab's distribution and Strategy panels blanking while the feed stayed live). Only the lifecycle channel is
        // followed here: a book's or trades' gap has its own handling, and a dropped message there still shows as a gap after it.
        const ch = m.sid === null ? undefined : this.channelOfSid(session, m.sid);
        if (ch === 'market_lifecycle_v2' && m.seq !== null && this.seqGap(session, ch, m.seq)) {
          this.counters.gaps += 1;
          this.guard(() => this.o.onMissedLifecycle?.())();
        }
        return;
      }
      case 'subscribed': {
        const p = this.takePending(session, m.id);
        const channel = (p?.channel ?? (CHANNELS as readonly string[]).find((c) => c === m.channel)) as Channel | undefined;
        if (!channel) return;
        const ch = session.channels.get(channel)!;
        ch.sid = m.sid;
        ch.busy = false;
        ch.lastSeq = null;
        ch.actual = new Set(p?.tickers ?? []);
        ch.lastCommand = '';
        ch.repeats = 0;
        session.errorStreak = 0;
        this.afterActualChanged(channel, ch);
        this.reconcile();
        return;
      }
      case 'ok': {
        const p = this.takePending(session, m.id);
        // An `ok` carries a seq whether or not it answers a command we are waiting for (the reply to `get_snapshot`, if Kalshi
        // sends one, does not): start the count from it, so the next message is not taken for a gap.
        this.rebase(session, m.sid, m.seq);
        if (!p) return;
        const ch = session.channels.get(p.channel)!;
        ch.busy = false;
        if (p.kind === 'subscribe' && ch.sid === undefined && m.sid !== null) ch.sid = m.sid; // a repeat subscribe is answered with the sid it joined
        if (m.tickers) ch.actual = new Set(m.tickers);
        else if (p.kind === 'add') for (const t of p.tickers) ch.actual.add(t);
        else if (p.kind === 'delete') for (const t of p.tickers) ch.actual.delete(t);
        const progressed = p.kind === 'add' ? p.tickers.every((t) => ch.actual.has(t)) : p.kind === 'delete' ? p.tickers.every((t) => !ch.actual.has(t)) : true;
        if (progressed) {
          ch.lastCommand = '';
          ch.repeats = 0;
        }
        session.errorStreak = 0;
        this.afterActualChanged(p.channel, ch);
        this.reconcile();
        return;
      }
      case 'unsubscribed': {
        const p = this.takePending(session, m.id);
        if (p) session.channels.get(p.channel)!.busy = false; // whatever sid the reply names, the command is answered
        for (const [channel, ch] of session.channels) {
          if (ch.sid === m.sid) {
            ch.sid = undefined;
            ch.busy = false;
            ch.actual = new Set();
            ch.lastSeq = null;
            if (channel === 'orderbook_delta') this.unsyncBooks();
          }
        }
        this.reconcile();
        return;
      }
      case 'error': {
        let key = String(m.code ?? 'none');
        if (!(key in this.counters.errors) && Object.keys(this.counters.errors).length >= MAX_ERROR_CODES) key = 'other';
        this.counters.errors[key] = (this.counters.errors[key] ?? 0) + 1;
        this.rebase(session, m.sid, m.seq);
        const p = this.takePending(session, m.id);
        if (!p) return;
        const ch = session.channels.get(p.channel)!;
        ch.busy = false;
        session.errorStreak += 1;
        // 26: too many markets on the subscription; 11: a bad parameter; 8: an unknown channel. Do not ask again this session.
        // (14, a missing market, would be a mistake of ours: it is logged and counted, not taken for a refusal by Kalshi.)
        if (m.code === 11 && p.initial && !session.noInitialSnapshot) {
          // The parameter, not the markets, may be what Kalshi did not like: ask again without it, once, before refusing anything.
          session.noInitialSnapshot = true;
          this.logLimited('initial', 'Kalshi did not accept an initial ticker snapshot: asking without it');
        } else if (m.code === 26 || m.code === 11 || m.code === 8) {
          // A refusal belongs to the markets being ADDED or subscribed; a refused delete leaves them usable.
          if (p.kind === 'subscribe' || p.kind === 'add') for (const t of p.tickers) this.rejectMarket(session, p.channel, t);
          if (p.kind === 'subscribe' && p.tickers.length === 0) session.rejected.add(`${p.channel}|*`);
          this.logLimited(`refused-${key}`, `Kalshi refused a subscription (code ${key})`);
        } else if (m.code === 7 && p.kind !== 'subscribe') {
          // The subscription is unknown to Kalshi (it was lost): forget it, start the books again, and subscribe again.
          ch.sid = undefined;
          ch.actual = new Set();
          if (p.channel === 'orderbook_delta') this.unsyncBooks();
        } else {
          this.logLimited(`error-${key}`, `Kalshi answered a command with an error (code ${key})`);
        }
        if (session.errorStreak >= 5) {
          this.logLimited('errors', 'too many command errors in a row: reconnecting');
          try {
            session.socket.terminate();
          } catch {
            /* gone */
          }
          return;
        }
        // Commands may be limited (27): wait a moment before the next.
        const t = setTimeout(
          this.guard(() => this.reconcile()),
          m.code === 27 ? 1000 : 250,
        );
        t.unref?.();
        return;
      }
      case 'snapshot':
        return this.onSnapshot(session, m);
      case 'delta':
        return this.onDelta(session, m);
      case 'trade': {
        const ch = this.channelOfSid(session, m.sid);
        if (ch && m.seq !== null && this.seqGap(session, ch, m.seq)) {
          this.counters.gaps += 1;
          this.signalMissedTrades();
        }
        if (this.isWatched(m.ticker)) this.guard(() => this.o.onData?.(m))();
        return;
      }
      case 'ticker': {
        if (this.books.has(m.ticker)) {
          const q = this.quotes.get(m.ticker) ?? { bid: null, ask: null };
          this.quotes.set(m.ticker, { bid: m.yesBid ?? q.bid, ask: m.yesAsk ?? q.ask });
          this.checkAgreement(m.ticker);
        }
        if (this.isWatched(m.ticker)) this.guard(() => this.o.onData?.(m))();
        return;
      }
      case 'lifecycle':
      case 'fee-update': {
        if (m.kind === 'lifecycle' && m.unreadable.length > 0) this.counters.unreadable += 1;
        const ch = this.channelOfSid(session, m.sid);
        if (ch && m.seq !== null && this.seqGap(session, ch, m.seq)) {
          // Counted and told; Kalshi replays nothing, so the owner's views read again.
          this.counters.gaps += 1;
          this.guard(() => this.o.onMissedLifecycle?.())();
        }
        // A watched market's messages; a new market or a fee update in a watched event. The rest of the exchange is dropped.
        const wanted =
          m.kind === 'fee-update'
            ? this.eventWatches.has(m.eventTicker)
            : this.isWatched(m.ticker) || (m.event === 'created' && m.eventTicker !== null && this.eventWatches.has(m.eventTicker));
        if (wanted) this.guard(() => this.o.onData?.(m))();
        return;
      }
    }
  }

  private isWatched(ticker: string): boolean {
    const w = this.watches.get(ticker);
    return !!w && (w.refs > 0 || w.lingering);
  }

  private channelOfSid(session: Session, sid: number): Channel | undefined {
    for (const [channel, ch] of session.channels) if (ch.sid === sid) return channel;
    return undefined;
  }

  /** Checks the `seq` of a message against the last on its subscription; returns true if there was a gap. */
  private seqGap(session: Session, channel: Channel, seq: number): boolean {
    const ch = session.channels.get(channel)!;
    if (session.firstSeq[channel] === undefined) {
      session.firstSeq[channel] = seq;
      this.counters.firstSeq[channel] = seq;
    }
    const gap = ch.lastSeq !== null && seq !== ch.lastSeq + 1;
    if (gap && ch.sid !== undefined) this.rawEvent({ kind: 'gap', atMs: this.now(), connection: session.connection, sid: ch.sid, expected: ch.lastSeq! + 1, got: seq });
    ch.lastSeq = seq;
    return gap;
  }

  private afterActualChanged(channel: Channel, ch: ChannelState): void {
    if (channel === 'trade') {
      for (const t of ch.actual) if (this.watches.get(t)?.recording) this.guard(() => this.o.onTradesConfirmed?.(t))();
      return;
    }
    if (channel !== 'orderbook_delta') return;
    this.snapshotAttempts = 0; // a market was added or removed: the wait for snapshots starts afresh, for every market
    this.armSnapshotWatch(); // new markets wait for their snapshot
    // A market no longer on the subscription has no book to keep.
    for (const t of [...this.books.keys()]) {
      const w = this.watches.get(t);
      const wanted = !!w && (w.bookRefs > 0 || w.bookLingering);
      if (!wanted && !ch.actual.has(t)) {
        this.books.delete(t);
        this.quotes.delete(t);
      }
    }
  }

  // ---- order books -----------------------------------------------------------------------

  private onSnapshot(session: Session, m: Extract<ServerMessage, { kind: 'snapshot' }>): void {
    const channel = this.channelOfSid(session, m.sid);
    if (channel) {
      const ch = session.channels.get(channel)!;
      if (session.firstSeq[channel] === undefined) {
        session.firstSeq[channel] = m.seq;
        this.counters.firstSeq[channel] = m.seq;
      }
      ch.lastSeq = m.seq; // a snapshot starts the count again: no gap check
    }
    const b = this.books.get(m.ticker);
    if (!b || b.unavailable) return; // a market nobody watches any more, or one given up
    b.book.snapshot(m.yes, m.no, m.clock);
    b.synced = true;
    b.failures = 0;
    this.checkCrossed(m.ticker, b);
    this.checkAgreement(m.ticker);
    this.guard(() => this.o.onBook?.(m.ticker))();
  }

  private onDelta(session: Session, m: Extract<ServerMessage, { kind: 'delta' }>): void {
    const channel = this.channelOfSid(session, m.sid);
    if (channel && this.seqGap(session, channel, m.seq)) {
      this.counters.gaps += 1;
      this.logLimited('gap', 'a gap in the order-book sequence: resyncing');
      this.requestResync('all');
      this.counters.droppedDeltas += 1;
      return;
    }
    const b = this.books.get(m.ticker);
    if (!b) return;
    if (!b.synced) {
      this.counters.droppedDeltas += 1; // no snapshot to apply it to
      return;
    }
    // Counted, not skipped: several deltas can share a clock, and clocks can go down across exchange maintenance.
    if (m.clock !== null && b.book.clock !== null && m.clock <= b.book.clock) this.counters.clockNotAbove += 1;
    if (!b.book.delta(m.side, m.price, m.delta, m.clock)) {
      this.counters.negatives += 1;
      this.requestResync([m.ticker]);
      this.guard(() => this.o.onBook?.(m.ticker))();
      return;
    }
    this.checkCrossed(m.ticker, b);
    this.checkAgreement(m.ticker);
    this.guard(() => this.o.onBook?.(m.ticker))();
  }

  private checkCrossed(ticker: string, b: BookState): void {
    if (!b.book.crossed()) {
      b.crossedUnreliable = false;
      return;
    }
    this.counters.crossed += 1;
    const t = this.now();
    if (t - b.lastCrossResync > 30_000) {
      b.lastCrossResync = t;
      this.logLimited('crossed', 'a crossed order book: resyncing');
      this.requestResync([ticker]);
    } else {
      b.crossedUnreliable = true; // crossed again soon after a resync: do not trust it
    }
  }

  /**
   * The safety net for the reading of `use_yes_price`: the book's best bid and ask must agree with the ticker's `yes_bid` and
   * `yes_ask`. They arrive on separate channels, so a short difference is normal; one that lasts `disagreeMs` is not, and the book
   * is marked unreliable until they agree again. A book with an empty side, or a ticker that has not said, is not compared.
   */
  private checkAgreement(ticker: string): void {
    const b = this.books.get(ticker);
    const q = this.quotes.get(ticker);
    if (!b || !q || !b.synced || q.bid === null || q.ask === null) return;
    const bid = b.book.bestBid();
    const ask = b.book.bestAsk();
    if (!bid || !ask) {
      b.mismatchSince = null;
      return;
    }
    if (bid.price === q.bid && ask.price === q.ask) {
      b.mismatchSince = null;
      if (b.disagrees) {
        b.disagrees = false;
        this.guard(() => this.o.onBook?.(ticker))();
      }
      return;
    }
    const t = this.now();
    b.mismatchSince ??= t;
    if (!b.disagrees && t - b.mismatchSince >= (this.o.disagreeMs ?? 10_000)) {
      b.disagrees = true;
      this.counters.disagreements += 1;
      this.logLimited('disagree', 'the order book disagrees with the ticker: marked unreliable');
      this.guard(() => this.o.onBook?.(ticker))();
    }
  }

  /** Asks for fresh snapshots, at most once per interval: the markets named, or all markets on the subscription. */
  private requestResync(what: string[] | 'all'): void {
    const s = this.session;
    if (!s || s.closed) return;
    const tickers = what === 'all' ? [...this.books.keys()] : what;
    for (const t of tickers) {
      const b = this.books.get(t);
      if (b && b.synced) {
        b.synced = false;
        this.guard(() => this.o.onBook?.(t))();
      }
      this.resyncWanted.add(t);
    }
    if (this.resyncTimer) return; // one is already queued
    const wait = Math.max(0, (this.o.resyncMinIntervalMs ?? 5_000) - (this.now() - this.lastResyncAt));
    this.resyncTimer = setTimeout(
      this.guard(() => {
        this.resyncTimer = undefined;
        this.flushResync();
      }),
      wait,
    );
    this.resyncTimer.unref?.();
  }

  private flushResync(): void {
    const s = this.session;
    const ch = s?.channels.get('orderbook_delta');
    const tickers = [...this.resyncWanted].filter((t) => this.books.has(t) && !this.books.get(t)!.unavailable && ch?.actual.has(t));
    this.resyncWanted.clear();
    if (!s || s.closed || !ch || ch.sid === undefined || tickers.length === 0) return;
    this.lastResyncAt = this.now();
    this.counters.resyncs += 1;
    this.sendCommand(s, 'update_subscription', { sids: [ch.sid], market_tickers: tickers, action: 'get_snapshot' }, null);
    this.armSnapshotWatch();
  }

  /**
   * If a book still has no snapshot after the wait, ask once more, then rebuild the subscription. A market whose snapshot
   * never comes (a closed market, say) is given up after `maxSnapshotFailures` rounds without a snapshot (two rebuilds with
   * the default), so it cannot keep every other book flapping for ever.
   */
  private armSnapshotWatch(): void {
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(
      this.guard(() => {
        const s = this.session;
        const ch = s?.channels.get('orderbook_delta');
        if (!s || s.closed || !ch) return;
        const missing = [...this.books.entries()].filter(([t, b]) => !b.synced && !b.unavailable && ch.actual.has(t)).map(([t]) => t);
        if (missing.length === 0) {
          this.snapshotAttempts = 0;
          return;
        }
        if (ch.busy || ch.sid === undefined) return this.armSnapshotWatch(); // a command is in flight: look again afterwards
        if (this.snapshotAttempts === 0) {
          this.snapshotAttempts = 1;
          this.requestResync(missing); // ask once more
          this.armSnapshotWatch();
          return;
        }
        this.snapshotAttempts = 0;
        const limit = this.o.maxSnapshotFailures ?? 3;
        for (const t of missing) {
          const b = this.books.get(t)!;
          b.failures += 1;
          if (b.failures >= limit) {
            b.unavailable = true;
            s.rejected.add(`orderbook_delta|${t}`); // and it is taken off the subscription
            this.counters.unavailableBooks += 1;
            this.logLimited('unavailable', 'no snapshot ever came for a market: its book is given up for this session');
            this.guard(() => this.o.onBook?.(t))();
          }
        }
        if (missing.every((t) => this.books.get(t)!.unavailable)) {
          this.reconcile(); // the given-up markets are removed from the subscription
          return;
        }
        this.counters.rebuilds += 1;
        this.logLimited('rebuild', 'no snapshot from Kalshi: rebuilding the order-book subscription');
        this.sendCommand(s, 'unsubscribe', { sids: [ch.sid] }, { channel: 'orderbook_delta', kind: 'unsubscribe', tickers: [] });
        // the `unsubscribed` reply subscribes again, and arms the watch when that is confirmed
      }),
      this.o.snapshotWaitMs ?? 5_000,
    );
    this.snapshotTimer.unref?.();
  }
}
