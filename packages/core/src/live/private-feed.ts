/**
 * The private WebSocket feed: one authenticated connection, apart from the public market feed, that carries the account's own
 * messages (`fill`, `user_orders`, `order_group_updates`) and hands them on. Runs in the core only: the read key arrives as a signer.
 *
 * It follows `LiveFeed` (feed.ts) where the two do the same thing: the address rule (`addressVerdict`), a handshake signed afresh at
 * every attempt, the socket options, the reconnect backoff with jitter, the healthy-session reset, the wait after a 429, the silence
 * watchdog (a ping counts), the slow retry after a refused key, the deadline on every command, the raw recorder's hooks, and a guard
 * round every callback and timer.
 *
 * What is different:
 *  - the three channels are account-wide: one `subscribe` each, with no market filter and no `update_subscription`;
 *  - the feed is `live` only once Kalshi has confirmed all three (until then the session is open, and the state says `connecting`);
 *  - Kalshi replays nothing after a reconnect, and sends no snapshot, and `fill` and `user_orders` carry no sequence number, so the feed
 *    cannot tell what it missed; it tells the caller when it might have, and the caller reads its orders, fills and order groups over REST:
 *      `onStreamStart` at every confirmation of a channel (the first of the feed's life, a new session's, and one made again after a
 *      subscription was lost), from which that channel's messages flow;
 *      `onMissed` when a message may have been lost: one that could not be read, one for a subscription this session never confirmed for
 *      its channel, a gap in the `order_group_updates` sequence, or a step back in it; a message of a type this feed does not use that
 *      comes on a subscription of this session (a type Kalshi renamed or added on `fill` or `user_orders` must not drop a fill silently:
 *      `unreadable`); an `unsubscribed` that names no subscription of this session (`channel-error`); and an error other than 10, 25,
 *      8 or 9 that names a confirmed subscription (`channel-error`, the subscription stays as it is);
 *  - a message whose sid this session confirmed earlier for the same channel (a late one, from a subscription that has since ended, say
 *    between an error 10 and the `unsubscribed`) is delivered and counted (`late`), with no missed signal; a repeated or backward
 *    `order_group_updates` sequence number is dropped (`duplicates`); an `unsubscribed` for such a past sid is the normal follow-up and
 *    stays silent;
 *  - a refused channel (error 9 or 8) is tried again once at once (the usual backoff); a second refusal in a row, with the feed not live
 *    in between, closes the session and waits ten minutes;
 *  - a lost or failed subscription is made again, but a channel that keeps being lost counts: its streak is not cleared by a confirmation
 *    unless the channel stayed confirmed for `healthyMs`, so a confirm / error 10 loop ends, after five, in a new connection (the backoff).
 *
 * Nothing but counts and fixed phrases leaves this module: no message text, no order, fill or group ID, no price.
 */
import './ws-env';
import type { KalshiEnvironment, Signer } from '@improvedbroccoli/kalshi-sign';
import { addressVerdict, authHeaders, FEED_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import WebSocket from 'ws';
import type { RawEvent, RawFrame } from './feed';
import { parsePrivateMessage, type PrivateFill, type PrivateFrame, type PrivateGroupUpdate, type PrivateOrderUpdate } from './private-messages';
import type { WsFactory } from './ws-factory';

export type PrivateChannel = 'fill' | 'user_orders' | 'order_group_updates';
export const PRIVATE_CHANNELS: readonly PrivateChannel[] = ['fill', 'user_orders', 'order_group_updates'];
/**
 * Why `onMissed` was called: `unreadable` (a message that could not be read, or of a type this feed does not use on one of this session's
 * subscriptions), `unknown-subscription` (a message for a subscription this session never confirmed for its channel), `gap` (a gap or step
 * back in the `order_group_updates` sequence), `channel-error` (an `unsubscribed` that names no subscription of this session, or an error
 * that names a confirmed subscription, other than codes 10, 25, 8 and 9).
 */
export type PrivateMissedWhy = 'unreadable' | 'unknown-subscription' | 'gap' | 'channel-error';
export type PrivateFeedState = 'no-key' | 'connecting' | 'live' | 'reconnecting' | 'auth-failed' | 'refused' | 'stopped';

const WS_PATH = '/trade-api/ws/v2';
const MAX_PAYLOAD = 2 * 1024 * 1024;
const MAX_ERROR_CODES = 30;
/** This many failed or lost subscriptions of one channel in a row, with it not confirmed in between, and the connection is dropped and made again. */
const MAX_STREAK = 5;
const SUBSCRIBING = 'subscribing to the account channels';

export interface PrivateFeedOptions<F = PrivateFill, O = PrivateOrderUpdate, G = PrivateGroupUpdate> {
  environment: KalshiEnvironment;
  /** The path the handshake is signed for. Default the event feed's, `/trade-api/ws/v2`; the margin feed's is its own (margin-private-feed.ts). */
  signedPath?: string;
  /** Reads one frame. Default the event feed's (`parsePrivateMessage`); the margin feed gives its own readers (margin-private-messages.ts). */
  parse?: (text: string) => PrivateFrame<F, O, G>;
  /** The same rules as `FeedOptions.url`: a string is checked at construction (a refused one throws), a function's address at every attempt (a refused one stops the feed). */
  url: string | (() => string);
  now?: () => number;
  /** The time the connection's headers are signed with (step 9c-i: Kalshi's time by the measured offset). Default: `now`. */
  signNow?: () => number;
  random?: () => number;
  onState?: (state: PrivateFeedState, detail: string) => void;
  /** A fill on the current subscription or a late one (a past sid of this session). `raw` is the whole frame's text exactly as Kalshi sent it (before parsing), for the ledger to keep beside the parsed fields. It holds account data: it must never reach a log line, a diagnostic, a count's label or an error message. */
  onFill?: (fill: F, raw: string) => void;
  onOrder?: (order: O) => void;
  onGroup?: (update: G) => void;
  /** Kalshi confirmed this channel's subscription (`subscribed`, or `ok` with a sid): its messages flow from here. Fired at every confirmation, the first of the feed's life included, and again after a subscription lost and made again within a session. Nothing before it is replayed: the caller reads orders and fills (and order groups) over REST after this. */
  onStreamStart?: (info: { channel: PrivateChannel }) => void;
  /** A message of the account's may have been missed: one that could not be read (`channel` from the parser's `what`, undefined when not known), a message of an unused type on one of this session's subscriptions, one for a subscription this session never confirmed for its channel, a gap or step back in the order-group sequence, or a channel error (an `unsubscribed` naming no subscription of this session, or an error other than 10, 25, 8 or 9 naming a confirmed one: `channel` undefined when no subscription is named). The caller reads over REST after this. */
  onMissed?: (info: { channel: PrivateChannel | undefined; why: PrivateMissedWhy }) => void;
  onRaw?: (frame: RawFrame) => void;
  onRawEvent?: (event: RawEvent) => void;
  log?: (line: string) => void;
  /** Timings, injectable for tests; the defaults are `LiveFeed`'s (backoff 1 s to 60 s with jitter 0.2, healthy 60 s, silence 30 s checked every 5 s, commands 10 s, 429 wait 60 s, slow retry 10 minutes). */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  jitter?: number;
  healthyMs?: number;
  pingTimeoutMs?: number;
  watchdogMs?: number;
  commandTimeoutMs?: number;
  rateLimitWaitMs?: number;
  /** How long before a refused key (`auth-failed`) or, after a second refusal in a row, refused channels (`refused`) are tried again. Default 10 minutes. */
  authRetryMs?: number;
  /** The wait before a lost or failed subscription is made again. Default 250 ms. */
  resubscribeMs?: number;
  /** The same line is logged at most this often. Default 5 s. */
  logEveryMs?: number;
  /** Opens the feed's socket (default: `new WebSocket(address, options)` from `ws`, exactly as before). A test seam only (the replay tests, KaDesk's decision 48 point 7). */
  socketFactory?: WsFactory;
}

export interface PrivateFeedStats {
  /** Messages received per kind since the start. */
  received: Record<string, number>;
  /** Messages that could not be read, and callbacks that threw. */
  bad: number;
  /** Messages of a kind this feed does not use. */
  ignored: number;
  /** Fill, order or group messages for a subscription that is not the one Kalshi confirmed for their channel. */
  unknownSid: number;
  /** Fill, order or group messages delivered although their subscription had ended: a sid this session confirmed earlier for their channel. */
  late: number;
  /** Gaps in the `order_group_updates` sequence. */
  gaps: number;
  /** Order-group messages dropped because their sequence number repeated or stepped back. */
  duplicates: number;
  reconnects: number;
  commandTimeouts: number;
  /** Subscriptions made again after Kalshi ended them or answered with an error. */
  resubscribes: number;
  /** Kalshi error codes received, as `code -> count`. */
  errors: Record<string, number>;
}

interface ChannelState {
  /** Kalshi's subscription ID: set only once it has confirmed the channel. */
  sid: number | undefined;
  /** The `subscribe` command waiting for its answer. */
  pendingId: number | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  lastSeq: number | null;
  /** Failures or losses of this channel's subscription in a row: cleared only when it had stayed confirmed for `healthyMs` before it was lost. */
  streak: number;
  /** When the channel was confirmed (while it is); undefined when not confirmed. */
  confirmedAt: number | undefined;
  /** Sids this session confirmed for the channel and has since lost: their late messages are still the account's. */
  pastSids: Set<number>;
}

interface Session {
  socket: WebSocket;
  closed: boolean;
  connection: number;
  opened: boolean;
  /** Kalshi refused a channel: the session is being closed and the feed waits before the next one. */
  refused: boolean;
  channels: Map<PrivateChannel, ChannelState>;
  nextId: number;
  lastRx: number;
  timers: Set<ReturnType<typeof setTimeout>>;
}

export class PrivateFeed<F = PrivateFill, O = PrivateOrderUpdate, G = PrivateGroupUpdate> {
  private readonly o: PrivateFeedOptions<F, O, G>;
  private readonly signedPath: string;
  private readonly parse: (text: string) => PrivateFrame<F, O, G>;
  private readonly environment: KalshiEnvironment;
  private readonly now: () => number;
  private readonly signNow: () => number;
  private readonly random: () => number;
  private key: { signer: Signer; keyId: string } | undefined;
  private session: Session | undefined;
  private st: PrivateFeedState = 'no-key';
  private everOpened = false;
  private attempts = 0;
  /** Refusals of the account channels (error 8 or 9) since the feed was last live. */
  private refusals = 0;
  private stopped = false;
  private generation = 0;
  private connections = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private slowTimer: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private healthyTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly logTimes = new Map<string, number>();
  private readonly counters: PrivateFeedStats = { received: {}, bad: 0, ignored: 0, unknownSid: 0, late: 0, gaps: 0, duplicates: 0, reconnects: 0, commandTimeouts: 0, resubscribes: 0, errors: {} };

  constructor(o: PrivateFeedOptions<F, O, G>) {
    if (o?.environment !== 'production') throw new Error('the private feed needs its environment: production');
    if (typeof o.url === 'string' && !this.allowed(o.url, o.environment)) throw new Error(`a ${o.environment} private feed can't use that address`);
    this.o = o;
    this.environment = o.environment;
    this.now = o.now ?? Date.now;
    this.signNow = o.signNow ?? this.now;
    this.random = o.random ?? Math.random;
    this.signedPath = o.signedPath ?? WS_PATH;
    // Without `parse`, the frames are the event feed's, which is what F, O and G default to.
    this.parse = o.parse ?? (parsePrivateMessage as unknown as (text: string) => PrivateFrame<F, O, G>);
  }

  // ---- public ---------------------------------------------------------------------------

  state(): PrivateFeedState {
    return this.st;
  }

  /**
   * True only while connected with all three channels subscribed (confirmed by Kalshi). It can stay true for up to about 35 s of a silently
   * lost connection, until the watchdog notices (30 s without a ping or message, checked every 5 s; Kalshi pings every 10 s): the order
   * gateway must not rely on it alone.
   */
  isLive(): boolean {
    const s = this.session;
    return this.st === 'live' && !!s && !s.closed && s.socket.readyState === WebSocket.OPEN;
  }

  /**
   * How long since Kalshi was last heard on the connection (a message or a ping), in ms: with `isLive()`, the order gateway's guard (step 9c-ii,
   * KaDesk's decision 41 point 1). Undefined unless live.
   */
  silentMs(): number | undefined {
    const s = this.session;
    if (!this.isLive() || !s) return undefined;
    return this.now() - s.lastRx;
  }

  stats(): PrivateFeedStats {
    return { ...this.counters, received: { ...this.counters.received }, errors: { ...this.counters.errors } };
  }

  /** The read key from now on; null: the feed stops and waits (`no-key`). The same key ID again doesn't disturb a live session (or a wait after a refusal of the channels), but starts afresh from `no-key`, `auth-failed` and `stopped` (an address that was refused). */
  setKey(key: { signer: Signer; keyId: string } | null): void {
    if (this.stopped) return;
    if (key && this.key && key.keyId === this.key.keyId && this.st !== 'no-key' && this.st !== 'auth-failed' && this.st !== 'stopped') {
      this.key = key;
      return;
    }
    this.key = key ?? undefined;
    this.attempts = 0;
    this.refusals = 0;
    this.dropSession();
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.slowTimer);
    if (!key) return this.setState('no-key', 'no read key');
    this.connect();
  }

  /** Wake from sleep, or the network changed: reconnect at once. */
  resume(): void {
    if (this.stopped || !this.key) return;
    this.attempts = 0;
    this.refusals = 0;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.slowTimer);
    this.dropSession();
    this.connect();
  }

  /** Closes for good. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.slowTimer);
    clearTimeout(this.healthyTimer);
    clearInterval(this.watchdog);
    this.dropSession();
    this.setState('stopped', 'stopped');
  }

  // ---- small helpers ---------------------------------------------------------------------

  private allowed(address: string, environment: KalshiEnvironment): boolean {
    return addressVerdict(address, environment, FEED_SCHEMES) === 'taken';
  }

  private setState(state: PrivateFeedState, detail: string, force = false): void {
    if (state === 'live') this.refusals = 0;
    if (this.st === state && !force && state !== 'auth-failed' && state !== 'refused') return;
    this.st = state;
    this.guard(() => this.o.onState?.(state, detail))();
  }

  private logLimited(key: string, line: string): void {
    const t = this.now();
    const last = this.logTimes.get(key);
    if (last !== undefined && t - last < (this.o.logEveryMs ?? 5_000)) return;
    this.logTimes.set(key, t);
    try {
      this.o.log?.(line);
    } catch {
      /* a throwing log is ignored: it must not skip the signal that follows */
    }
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

  private rawEvent(event: RawEvent): void {
    if (this.o.onRawEvent) this.guard(() => this.o.onRawEvent?.(event))();
  }

  private terminate(s: Session): void {
    try {
      s.socket.terminate(); // the close event follows
    } catch {
      /* gone */
    }
  }

  private after(s: Session, ms: number, f: () => void): void {
    const t = setTimeout(
      this.guard(() => {
        s.timers.delete(t);
        if (!s.closed) f();
      }),
      ms,
    );
    t.unref?.();
    s.timers.add(t);
  }

  private clearSession(s: Session): void {
    for (const t of s.timers) clearTimeout(t);
    s.timers.clear();
    for (const ch of s.channels.values()) {
      clearTimeout(ch.timer);
      ch.timer = undefined;
    }
  }

  // ---- connecting ------------------------------------------------------------------------

  private connect(): void {
    if (this.stopped || !this.key) return;
    const gen = ++this.generation;
    let address: string | undefined;
    try {
      address = typeof this.o.url === 'function' ? this.o.url() : this.o.url;
    } catch {
      address = undefined; // the attempt fails below, as any that cannot start
    }
    if (address !== undefined && !this.allowed(address, this.environment)) {
      // No attempt and no retry; nothing about the address is said. `resume()` or a new key asks again.
      this.setState('stopped', 'the connection address is not one this environment may use');
      return;
    }
    this.setState(this.everOpened ? 'reconnecting' : 'connecting', 'connecting');
    let socket: WebSocket;
    try {
      if (address === undefined) throw new Error('no address');
      // Fresh headers for every attempt: the timestamp is part of what is signed.
      const headers: Record<string, string> = { ...authHeaders(this.key.signer, this.key.keyId, 'GET', this.signedPath, this.signNow()) };
      const socketOptions = { headers, handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: MAX_PAYLOAD };
      socket = this.o.socketFactory ? this.o.socketFactory(address, socketOptions) : new WebSocket(address, socketOptions);
    } catch {
      this.scheduleReconnect(0, 'could not start the connection');
      return;
    }
    const session: Session = {
      socket,
      closed: false,
      connection: ++this.connections,
      opened: false,
      refused: false,
      channels: new Map(PRIVATE_CHANNELS.map((c) => [c, { sid: undefined, pendingId: undefined, timer: undefined, lastSeq: null, streak: 0, confirmedAt: undefined, pastSids: new Set<number>() }])),
      nextId: 1,
      lastRx: this.now(),
      timers: new Set(),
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
        this.everOpened = true;
        // Open, but not live: that waits for Kalshi to confirm all three channels.
        this.setState('connecting', SUBSCRIBING, true);
        this.startWatchdog();
        clearTimeout(this.healthyTimer);
        this.healthyTimer = setTimeout(
          this.guard(() => {
            this.attempts = 0;
          }),
          this.o.healthyMs ?? 60_000,
        );
        this.healthyTimer.unref?.();
        for (const c of PRIVATE_CHANNELS) this.subscribe(session, c);
      }),
    );
    socket.on(
      'message',
      this.guard((data: WebSocket.RawData, isBinary?: boolean) => {
        if (!live()) return;
        const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        const binary = isBinary === true;
        const text = typeof data === 'string' ? data : bytes.toString('utf8');
        // Handed over first, before anything parses or acts on the frame.
        if (this.o.onRaw) {
          const frame: RawFrame = { atMs: this.now(), connection: session.connection, direction: 'in', data: binary ? bytes.toString('base64') : text, binary };
          this.guard(() => this.o.onRaw?.(frame))();
        }
        session.lastRx = this.now();
        if (!session.refused) this.handle(session, this.parse(text), text);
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
    this.clearSession(session);
    if (session.opened) this.rawEvent({ kind: 'close', atMs: this.now(), connection: session.connection, ...(code !== undefined ? { code } : {}) });
    if (this.stopped || !this.key) return;
    if (session.refused) {
      // The state was set when Kalshi refused. The first refusal since the feed was last live gets one quick retry (the usual backoff): a hiccup mends itself.
      this.refusals += 1;
      if (this.refusals === 1) {
        this.counters.reconnects += 1;
        return this.scheduleReconnect(0, 'Kalshi refused the account channels; trying once more');
      }
      return this.waitSlowly('refused');
    }
    if (handshakeStatus === 401 || handshakeStatus === 403) {
      this.setState('auth-failed', "Kalshi did not accept the read key (if the key is right, check the PC's clock); improvedbroccoli tries again in a few minutes");
      return this.waitSlowly('auth-failed');
    }
    this.counters.reconnects += 1;
    const wait = handshakeStatus === 429 ? (this.o.rateLimitWaitMs ?? 60_000) : 0;
    this.scheduleReconnect(wait, handshakeStatus === 429 ? 'Kalshi is limiting connections' : 'connection lost');
  }

  /**
   * A slow retry, not a quick one: a wrong key (or channels a key may not read) would be refused again, but a refusal from a clock that
   * was off, or a hiccup, mends itself. A new key (setKey) or a wake (resume) starts afresh at once.
   */
  private waitSlowly(state: 'auth-failed' | 'refused'): void {
    clearTimeout(this.slowTimer);
    this.slowTimer = setTimeout(
      this.guard(() => {
        if (this.st === state && !this.stopped && this.key) this.connect();
      }),
      this.o.authRetryMs ?? 10 * 60_000,
    );
    this.slowTimer.unref?.();
  }

  private scheduleReconnect(minWaitMs: number, detail: string): void {
    clearTimeout(this.reconnectTimer);
    const base = this.o.backoffBaseMs ?? 1000;
    const max = this.o.backoffMaxMs ?? 60_000;
    const jitter = this.o.jitter ?? 0.2;
    const raw = Math.min(max, base * 2 ** this.attempts);
    const delay = Math.max(minWaitMs, Math.round(raw * (1 + (this.random() * 2 - 1) * jitter)));
    this.attempts += 1;
    this.setState(this.everOpened ? 'reconnecting' : 'connecting', detail);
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
    if (!s) return;
    s.closed = true;
    this.session = undefined;
    this.clearSession(s);
    this.terminate(s);
    if (s.opened) this.rawEvent({ kind: 'close', atMs: this.now(), connection: s.connection });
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
          this.terminate(s);
        }
      }),
      this.o.watchdogMs ?? 5_000,
    );
    this.watchdog.unref?.();
  }

  // ---- subscriptions -----------------------------------------------------------------------

  private send(s: Session, command: Record<string, unknown>): void {
    if (s.socket.readyState !== WebSocket.OPEN) return;
    try {
      const text = JSON.stringify(command);
      s.socket.send(text);
      if (this.o.onRaw) {
        const frame: RawFrame = { atMs: this.now(), connection: s.connection, direction: 'out', data: text, binary: false };
        this.guard(() => this.o.onRaw?.(frame))();
      }
    } catch {
      /* the close event follows */
    }
  }

  /** Asks for a channel, account-wide (no market filter). One command at a time per channel, with a deadline: an unanswered one means the connection cannot be trusted. */
  private subscribe(s: Session, channel: PrivateChannel): void {
    const ch = s.channels.get(channel)!;
    if (s.closed || s.refused || ch.pendingId !== undefined || ch.sid !== undefined) return;
    const id = s.nextId++;
    ch.pendingId = id;
    ch.timer = setTimeout(
      this.guard(() => {
        if (s.closed || ch.pendingId !== id) return;
        this.counters.commandTimeouts += 1;
        this.logLimited('timeout', 'Kalshi did not answer a command: reconnecting');
        this.terminate(s);
      }),
      this.o.commandTimeoutMs ?? 10_000,
    );
    ch.timer.unref?.();
    this.send(s, { id, cmd: 'subscribe', params: { channels: [channel] } });
  }

  /** A subscription was lost or refused with an error: ask again soon, and after a few in a row with none confirmed, start the connection afresh. */
  private again(s: Session, channel: PrivateChannel): void {
    const ch = s.channels.get(channel)!;
    // The streak starts from nothing only for a channel that had stayed confirmed for `healthyMs` before it was lost: a confirm / error 10 loop counts.
    if (ch.confirmedAt !== undefined && this.now() - ch.confirmedAt >= (this.o.healthyMs ?? 60_000)) ch.streak = 0;
    ch.confirmedAt = undefined;
    ch.streak += 1;
    if (ch.streak >= MAX_STREAK) {
      this.logLimited('streak', 'the account channels keep failing: reconnecting');
      this.terminate(s);
      return;
    }
    this.counters.resubscribes += 1;
    this.after(s, this.o.resubscribeMs ?? 250, () => this.subscribe(s, channel));
  }

  private channelOfSid(s: Session, sid: number | undefined): PrivateChannel | undefined {
    if (sid === undefined) return undefined;
    for (const [c, ch] of s.channels) if (ch.sid === sid) return c;
    return undefined;
  }

  /** The channel this sid belongs to in this session: its current subscription or an earlier one. */
  private channelOfAnySid(s: Session, sid: number | undefined): PrivateChannel | undefined {
    if (sid === undefined) return undefined;
    for (const [c, ch] of s.channels) if (ch.sid === sid || ch.pastSids.has(sid)) return c;
    return undefined;
  }

  private channelOfId(s: Session, id: number | undefined): PrivateChannel | undefined {
    if (id === undefined) return undefined;
    for (const [c, ch] of s.channels) if (ch.pendingId === id) return c;
    return undefined;
  }

  /** The subscription is over (ended by Kalshi, or answered with an error): the channel is not confirmed, and so the feed is not live. */
  private lose(s: Session, channel: PrivateChannel): void {
    const ch = s.channels.get(channel)!;
    clearTimeout(ch.timer);
    ch.timer = undefined;
    ch.pendingId = undefined;
    if (ch.sid !== undefined) ch.pastSids.add(ch.sid);
    ch.sid = undefined;
    ch.lastSeq = null;
    this.updateLive(s);
  }

  /** `live` exactly while all three channels are confirmed. */
  private updateLive(s: Session): void {
    if (s.closed || s.refused || this.session !== s) return;
    if (PRIVATE_CHANNELS.every((c) => s.channels.get(c)!.sid !== undefined)) this.setState('live', 'connected, the account channels are subscribed');
    else if (this.st === 'live') this.setState('connecting', SUBSCRIBING);
  }

  /**
   * Kalshi answered error 9 ("Authentication required": the key may not read that channel) or 8 (an unknown channel). A read key is expected
   * to have access to all three (order-entry.md, open question 6), and the first production check will show it. Nothing is hammered:
   * the session is closed; the first refusal since the feed was last live is tried again after the usual backoff, a second in a row waits
   * (`authRetryMs`, ten minutes).
   */
  private refuse(s: Session): void {
    if (s.refused) return;
    s.refused = true;
    this.setState('refused', 'Kalshi refused the account channels for this key');
    this.terminate(s);
  }

  // ---- messages ----------------------------------------------------------------------------

  private handle(s: Session, m: PrivateFrame<F, O, G>, raw: string): void {
    this.counters.received[m.kind] = (this.counters.received[m.kind] ?? 0) + 1;
    switch (m.kind) {
      case 'bad':
        this.counters.bad += 1;
        this.logLimited('bad', 'a message from Kalshi could not be read');
        this.missed(m.what === 'fill' ? 'fill' : m.what === 'order' ? 'user_orders' : m.what === 'group' ? 'order_group_updates' : undefined, 'unreadable');
        return;
      case 'ignored':
        this.counters.ignored += 1;
        this.logLimited('ignored', 'a message of a kind this feed does not use');
        // On a subscription of this session (current or past), an unused type may be a renamed or new kind of fill or order message: possibly missed.
        {
          const channel = this.channelOfAnySid(s, m.sid);
          if (channel) this.missed(channel, 'unreadable');
        }
        return;
      case 'subscribed': {
        const channel = this.channelOfId(s, m.id) ?? PRIVATE_CHANNELS.find((c) => c === m.channel);
        if (!channel) {
          this.counters.ignored += 1;
          this.logLimited('ignored', 'a message of a kind this feed does not use');
          return;
        }
        this.confirmed(s, channel, m.sid);
        return;
      }
      case 'ok': {
        // A repeated subscribe is applied to the existing subscription, and answered with it. Without a sid there is nothing confirmed: the deadline decides.
        const channel = this.channelOfId(s, m.id);
        if (!channel || m.sid === undefined) return;
        this.confirmed(s, channel, m.sid);
        return;
      }
      case 'unsubscribed': {
        // After error 10 or 25 the channel is already being asked for again, and no longer has this sid: nothing to do.
        const channel = this.channelOfSid(s, m.sid);
        if (!channel) {
          // One for a past sid is that normal follow-up; one that names no subscription of this session is not understood: possibly missed.
          if (!this.channelOfAnySid(s, m.sid)) this.missed(undefined, 'channel-error');
          return;
        }
        this.lose(s, channel);
        this.again(s, channel);
        return;
      }
      case 'error': {
        let key = String(m.code);
        if (!(key in this.counters.errors) && Object.keys(this.counters.errors).length >= MAX_ERROR_CODES) key = 'other';
        this.counters.errors[key] = (this.counters.errors[key] ?? 0) + 1;
        if (m.code === 9 || m.code === 8) {
          this.logLimited('refused', `Kalshi refused an account channel (code ${key})`);
          return this.refuse(s);
        }
        const ended = (m.code === 10 || m.code === 25) && this.channelOfSid(s, m.sid);
        const failed = this.channelOfId(s, m.id);
        const channel = ended || failed;
        this.logLimited(`error-${key}`, `Kalshi answered with an error (code ${key})`);
        // Any other error that names a confirmed subscription: it stays as it is, but something may have gone wrong with it.
        const named = m.code === 10 || m.code === 25 ? undefined : this.channelOfSid(s, m.sid);
        if (named) this.missed(named, 'channel-error');
        if (!channel) return;
        // Kalshi follows an ended subscription with `unsubscribed`, which then finds no channel with that sid: subscribe again.
        this.lose(s, channel);
        this.again(s, channel);
        return;
      }
      case 'fill': {
        const route = this.routeOf(s, m.sid, 'fill');
        if (route === 'unknown') return this.unknown('fill');
        if (route === 'late') this.counters.late += 1;
        this.guard(() => this.o.onFill?.(m.fill, raw))();
        return;
      }
      case 'order': {
        const route = this.routeOf(s, m.sid, 'user_orders');
        if (route === 'unknown') return this.unknown('user_orders');
        if (route === 'late') this.counters.late += 1;
        this.guard(() => this.o.onOrder?.(m.order))();
        return;
      }
      case 'group': {
        const route = this.routeOf(s, m.sid, 'order_group_updates');
        if (route === 'unknown') return this.unknown('order_group_updates');
        if (route === 'late') {
          // The sequence belongs to the new subscription: a late message is delivered without it.
          this.counters.late += 1;
          this.guard(() => this.o.onGroup?.(m.update))();
          return;
        }
        const ch = s.channels.get('order_group_updates')!;
        if (ch.lastSeq !== null && m.seq <= ch.lastSeq) {
          // A repeat or a step back: dropped, and lastSeq never moves back. A step back means the sequence is not what was thought, so something may be missed.
          this.counters.duplicates += 1;
          this.logLimited('duplicate', 'a repeated or out-of-order order-group message');
          if (m.seq < ch.lastSeq) this.missed('order_group_updates', 'gap');
          return;
        }
        let gap = false;
        if (ch.lastSeq !== null && m.seq !== ch.lastSeq + 1) {
          // No snapshot exists to start from again: a missed group message is made good only by the caller reading its order groups over REST.
          gap = true;
          this.counters.gaps += 1;
          this.logLimited('gap', 'a gap in the order-group sequence');
          this.rawEvent({ kind: 'gap', atMs: this.now(), connection: s.connection, sid: m.sid, expected: ch.lastSeq + 1, got: m.seq });
        }
        ch.lastSeq = m.seq;
        this.guard(() => this.o.onGroup?.(m.update))();
        if (gap) this.missed('order_group_updates', 'gap');
        return;
      }
    }
  }

  /** A channel's subscription is confirmed with this sid: it is the one now, and `live` is looked at again. */
  private confirmed(s: Session, channel: PrivateChannel, sid: number): void {
    const ch = s.channels.get(channel)!;
    clearTimeout(ch.timer);
    ch.timer = undefined;
    ch.pendingId = undefined;
    if (ch.sid !== undefined && ch.sid !== sid) ch.pastSids.add(ch.sid);
    ch.sid = sid;
    ch.lastSeq = null;
    ch.confirmedAt = this.now();
    this.updateLive(s);
    this.guard(() => this.o.onStreamStart?.({ channel }))();
  }

  /** A fill, order or group message's subscription: the channel's current one, one it had earlier in this session (a late message), or none it ever had. */
  private routeOf(s: Session, sid: number | undefined, channel: PrivateChannel): 'current' | 'late' | 'unknown' {
    const ch = s.channels.get(channel)!;
    if (sid === undefined) return 'unknown';
    if (ch.sid === sid) return 'current';
    return ch.pastSids.has(sid) ? 'late' : 'unknown';
  }

  private missed(channel: PrivateChannel | undefined, why: PrivateMissedWhy): void {
    this.guard(() => this.o.onMissed?.({ channel, why }))();
  }

  private unknown(channel: PrivateChannel): void {
    this.counters.unknownSid += 1;
    this.logLimited('unknown-sid', 'a message for a subscription that is not confirmed');
    this.missed(channel, 'unknown-subscription');
  }
}
