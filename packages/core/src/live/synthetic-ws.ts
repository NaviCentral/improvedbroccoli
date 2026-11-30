/**
 * A SYNTHETIC fake of Kalshi's WebSocket, on loopback. Nothing here is Kalshi data.
 *
 * It speaks the protocol as docs.kalshi.com describes it (unverified by improvedbroccoli; see docs/market-data.md): the handshake is verified like the real one
 * (`KALSHI-ACCESS-KEY`, `-TIMESTAMP`, `-SIGNATURE` over `timestamp + "GET" + "/trade-api/ws/v2"`, Ed25519 or RSA-PSS); the commands
 * `subscribe`, `unsubscribe`, `update_subscription` (`add_markets`, `delete_markets`, `get_snapshot`) and `list_subscriptions`
 * are answered with `subscribed`, `ok`, `unsubscribed` and `error`; the order-book, ticker, trade and market-lifecycle channels
 * send their messages, with `sid` and a per-subscription `seq` (which, to be harsh on the client, the `ok` and `unsubscribed`
 * replies consume too); Ping frames with body `heartbeat` go out on an interval.
 *
 * The private channels `fill`, `user_orders` and `order_group_updates` are accepted (account-wide, no market filter) but carry no data
 * of their own: the fake has no orders. Tests send on them with `pushPrivate` or `pushRaw`, refuse a subscribe with `failNextSubscribe`,
 * and have Kalshi end one with `endSubscription` (an error, then `unsubscribed`).
 *
 * Tests script it: `setBook`, `pushDelta`, `pushTrade`, `pushTicker`, `pushLifecycle`, a skipped `seq` (a gap), a dropped or
 * crossed snapshot, a disconnect, a refused handshake, silence. In synthetic mode the app starts it too, with `autoplay`
 * generating a random walk for whatever is subscribed.
 *
 * With `events` (set only by tests, as the REST fake's is) it also plays the second set (`kalshi/synthetic-events.ts`), built
 * from the same seed and start as the REST fake's, so the two agree: its markets' books follow the set's quotes, their trades
 * are the set's (with `taker_outcome_side` and `taker_book_side` beside the deprecated `taker_side`), and its scripted
 * lifecycle messages go out at their times. Every other market keeps the unseeded random walk.
 */
import { constants, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import './ws-env'; // must load before `ws`: it switches off ws's optional native add-ons
import { WebSocketServer, type WebSocket } from 'ws';
import { SyntheticKalshi } from '../kalshi/synthetic';
import { SLOT_SECONDS, SyntheticEventSet } from '../kalshi/synthetic-events';

export const WS_PATH = '/trade-api/ws/v2';

type PublicChannel = 'orderbook_delta' | 'ticker' | 'trade' | 'market_lifecycle_v2';
/** The private channels: account-wide, with no market filter. The fake has no orders, so it never sends data on them by itself; tests push it (`pushPrivate`, `pushRaw`). */
export type PrivateChannel = 'fill' | 'user_orders' | 'order_group_updates';
type Channel = PublicChannel | PrivateChannel;
const PUBLIC_CHANNELS: readonly string[] = ['orderbook_delta', 'ticker', 'trade', 'market_lifecycle_v2'];
const PRIVATE_CHANNELS: readonly string[] = ['fill', 'user_orders', 'order_group_updates'];
const CHANNELS: readonly string[] = [...PUBLIC_CHANNELS, ...PRIVATE_CHANNELS];

interface Sub {
  sid: number;
  channel: Channel;
  tickers: Set<string>;
  seq: number;
  /** Skip the seq number on the next message that carries one (a gap the client must notice). */
  gapNext: boolean;
}

interface Conn {
  socket: WebSocket;
  subs: Map<number, Sub>;
  keyId: string;
}

interface Book {
  yes: Map<number, number>;
  no: Map<number, number>;
}

export interface SyntheticWsOptions {
  /** Milliseconds. Injectable for tests. */
  now?: () => number;
  /** Interval of the Ping frames. Kalshi pings only after 10 s (10 000 ms) without a data message; the fake pings on a fixed timer. */
  pingIntervalMs?: number;
  /** In synthetic mode the app lets the core's own key in: any registered key is verified, an unregistered one is refused. */
  keys?: Map<string, KeyObject>;
  /** New handshakes beyond this many open connections get a 429, like Kalshi's connection limit. */
  maxConnections?: number;
  /** Plays the second set as well; only tests set it. Off by default. */
  events?: boolean;
  /** Seeds the second set; give it the REST fake's. Default 1. */
  seed?: number;
  /** Unix SECONDS (unlike `now`): the instant the second set's schedule hangs from; give it the REST fake's. Default: the clock at construction. */
  startTs?: number;
  /** The REST fake whose history the walk joins; give it the app's own, so both share one clock origin. Default: one built lazily on this clock. */
  rest?: SyntheticKalshi;
}

/** A scripted message waits this long (seconds after its time) for a lifecycle subscriber, then is dropped. */
const SCRIPT_WAIT_SECONDS = 60;

/** After a pause, at most this many trade slots are caught up (a minute's worth). */
const MAX_CATCH_UP_SLOTS = 30;

/**
 * The walk's open interest may lead the REST fake's count by this much (in hundredths: 100 contracts) before it holds still for the REST count to
 * catch up. At 0.01 contract a tick that takes about an hour of a quiet market, longer than any check's session, so the line keeps moving (a
 * 3-contract lead stalled it within two minutes), and a REST re-read after an hour falls by 100 contracts at most.
 */
const OPEN_INTEREST_LEAD = 10_000;

/** The spread (in $0.0001) of a market the REST fake doesn't hold: 2 cents. */
const DEFAULT_SPREAD = 200;

const dollars = (units: number): string => `${Math.floor(units / 10000)}.${String(units % 10000).padStart(4, '0')}`;
const count = (units: number): string => `${Math.trunc(units / 100)}.${String(Math.abs(units % 100)).padStart(2, '0')}`;
const signed = (units: number): string => (units < 0 ? `-${count(-units)}` : count(units));

export class SyntheticKalshiWs {
  private readonly now: () => number;
  private readonly pingIntervalMs: number;
  private readonly keys: Map<string, KeyObject>;
  private maxConnections: number;
  private http: Server | undefined;
  private wss: WebSocketServer | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private autoTimer: ReturnType<typeof setInterval> | undefined;
  private nextSid = 1;
  private readonly conns = new Set<Conn>();
  private readonly books = new Map<string, Book>();
  private readonly mids = new Map<string, number>();

  /** Every command received, in order: `cmd` and, for `update_subscription`, its `action`. */
  readonly commands: { cmd: string; action?: string; channels?: string[]; tickers?: string[]; useYesPrice?: boolean; initialSnapshot?: boolean }[] = [];
  /** How many handshakes were accepted, and how they were refused. */
  accepted = 0;
  readonly refused: number[] = [];
  /** Pings are sent while this is true. */
  pinging = true;
  /** Answer the next handshake(s) with this status instead of upgrading. */
  private failHandshakes: number[] = [];
  /** Answer the next command(s) with this error code. */
  private failCommands: number[] = [];
  /** Ignore `get_snapshot` (the client must fall back to unsubscribe and subscribe). */
  ignoreGetSnapshot = false;
  /** Send the next snapshot with a crossed book (a conversion applied twice, say). */
  crossNextSnapshot = false;
  /** Answer `get_snapshot` with an `ok` (which takes a seq number, like any message), before or after the snapshots; or not at all. */
  getSnapshotOk: false | 'before' | 'after' = false;
  /** Markets for which no snapshot is ever sent (a closed market, say). */
  readonly withheld = new Set<string>();
  /** The `ok` to an `add_markets` lists only the markets added, not the whole subscription (to test a client against a misreading of the docs). */
  okListsOnlyAdded = false;
  /** Ignore the next N commands without any reply. */
  private dropCommands = 0;
  /** Per channel: error codes to answer the next subscribes of that channel with (see `failNextSubscribe`). */
  private readonly failSubscribes = new Map<string, number[]>();

  constructor(opts: SyntheticWsOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.pingIntervalMs = opts.pingIntervalMs ?? 10_000;
    this.keys = opts.keys ?? new Map();
    this.maxConnections = opts.maxConnections ?? Infinity;
    this.rest = opts.rest;
    if (opts.events) this.world = new SyntheticEventSet({ seed: opts.seed, startTs: opts.startTs ?? Math.floor(this.now() / 1000) });
  }

  /** The second set, when `events` is on. */
  private readonly world: SyntheticEventSet | undefined;
  /** How many of the script's steps have been sent. */
  private scriptSent = 0;
  /** Per market of the second set: the last trade slot sent. */
  private readonly slotsSent = new Map<string, number>();
  /** Per market of the second set: what its last ticker message said. */
  private readonly tickerSent = new Map<string, string>();

  /** Registers a key the way Kalshi's website would. */
  addKey(keyId: string, publicKeyPem: string | KeyObject): void {
    this.keys.set(keyId, typeof publicKeyPem === 'string' ? createPublicKey(publicKeyPem) : publicKeyPem);
  }

  async start(port = 0): Promise<{ url: string; port: number }> {
    const http = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    this.http = http;
    this.wss = new WebSocketServer({ noServer: true });
    http.on('upgrade', (req, socket, head) => {
      const refuse = (status: number) => {
        this.refused.push(status);
        socket.on('error', () => undefined); // the client may already be gone; a write to it must not take the process down
        socket.end(`HTTP/1.1 ${status} ${status === 429 ? 'Too Many Requests' : status === 401 ? 'Unauthorized' : 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      };
      const forced = this.failHandshakes.shift();
      if (forced !== undefined) return refuse(forced);
      if (this.conns.size >= this.maxConnections) return refuse(429);
      const keyId = this.authenticate(req);
      if (keyId === null) return refuse(401);
      this.wss!.handleUpgrade(req, socket, head, (ws) => {
        this.accepted += 1;
        this.attach(ws, keyId);
      });
    });
    // A port that cannot be taken (in use, say) rejects here, instead of leaving the caller waiting for a server that never listens.
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(port, '127.0.0.1', () => {
        http.off('error', reject);
        resolve();
      });
    });
    this.pingTimer = setInterval(() => {
      if (!this.pinging) return;
      for (const c of this.conns) if (c.socket.readyState === 1) c.socket.ping(Buffer.from('heartbeat'));
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
    const p = (http.address() as AddressInfo).port;
    return { url: `ws://127.0.0.1:${p}${WS_PATH}`, port: p };
  }

  async stop(): Promise<void> {
    clearInterval(this.pingTimer);
    clearInterval(this.autoTimer);
    clearInterval(this.faultTimer);
    for (const c of this.conns) c.socket.terminate();
    this.conns.clear();
    this.wss?.close();
    // Every connection is closed alongside `close()`, not after it: a half-open one (a handshake that never finished) would otherwise
    // hold `close()`'s callback, and so this stop, for as long as it lasted.
    const closed = new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
    this.http?.closeAllConnections?.();
    await closed;
  }

  // ---- authentication ---------------------------------------------------------------

  private authenticate(req: IncomingMessage): string | null {
    const h = req.headers;
    const keyId = h['kalshi-access-key'];
    const timestamp = h['kalshi-access-timestamp'];
    const signature = h['kalshi-access-signature'];
    if (typeof keyId !== 'string' || typeof timestamp !== 'string' || typeof signature !== 'string') return null;
    if (req.url?.split('?')[0] !== WS_PATH) return null;
    const key = this.keys.get(keyId);
    if (!key) return null;
    // The 5-minute tolerance is this fake's own choice; Kalshi's docs don't state one. A timestamp that isn't a finite number is refused.
    const sentMs = Number(timestamp);
    if (!Number.isFinite(sentMs) || Math.abs(this.now() - sentMs) > 5 * 60_000) return null;
    const signedText = Buffer.from(`${timestamp}GET${WS_PATH}`);
    const sig = Buffer.from(signature, 'base64');
    try {
      const ok =
        key.asymmetricKeyType === 'ed25519'
          ? verify(null, signedText, key, sig)
          : verify('sha256', signedText, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig);
      return ok ? keyId : null;
    } catch {
      return null; // a key of a type verify() can't use is a refused key, not a crash inside the upgrade handler
    }
  }

  // ---- scripting (for tests) ------------------------------------------------------------

  failNextHandshake(status: number, times = 1): void {
    for (let i = 0; i < times; i++) this.failHandshakes.push(status);
  }
  /** The next command is received and never answered. */
  dropNextCommand(times = 1): void {
    this.dropCommands += times;
  }
  failNextCommand(code: number, times = 1): void {
    for (let i = 0; i < times; i++) this.failCommands.push(code);
  }
  /**
   * The next subscribe that names `channel` is answered with this error (9, say) instead of `subscribed`, and creates no subscription.
   * Checked after `failNextCommand`'s queue, per channel.
   */
  failNextSubscribe(channel: string, code: number, times = 1): void {
    const list = this.failSubscribes.get(channel) ?? [];
    for (let i = 0; i < times; i++) list.push(code);
    this.failSubscribes.set(channel, list);
  }
  /**
   * One raw text frame, exactly as given, to every open connection that holds a subscription on `channel`, or, with no channel, to every
   * open connection. Nothing is added: no `sid`, no `seq`, no `sending_ts_ms`. Returns how many connections it went to.
   */
  pushRaw(text: string, channel?: Channel): number {
    let n = 0;
    for (const c of this.conns) {
      if (c.socket.readyState !== 1) continue;
      if (channel !== undefined && ![...c.subs.values()].some((s) => s.channel === channel)) continue;
      c.socket.send(text);
      n += 1;
    }
    return n;
  }
  /**
   * A message on a private channel, as the real one sends it: `{ type, sid, seq, msg, sending_ts_ms }`, to every connection subscribed
   * to `channel` (`type` is `fill` or `user_order` and so on, as given). Only `order_group_updates` messages carry a `seq`: real `fill` and
   * `user_order` messages have none. Returns how many connections it went to.
   */
  pushPrivate(channel: PrivateChannel, type: string, msg: Record<string, unknown>): number {
    let n = 0;
    for (const c of this.conns) {
      for (const s of c.subs.values()) {
        if (s.channel !== channel || c.socket.readyState !== 1) continue;
        this.send(c, s, { type, msg }, channel === 'order_group_updates');
        n += 1;
      }
    }
    return n;
  }
  /**
   * Ends every subscription on `channel` the way Kalshi does when it takes one away (10, "unauthorized", or 25, say): an `error` carrying
   * the `sid`, then `unsubscribed` with the `sid`, and the subscription is gone. Neither takes a seq number. Returns how many it ended.
   */
  endSubscription(channel: Channel, code = 10): number {
    let n = 0;
    for (const c of this.conns) {
      for (const s of [...c.subs.values()]) {
        if (s.channel !== channel) continue;
        this.send(c, s, { type: 'error', msg: { code, msg: 'synthetic error' } }, false);
        this.send(c, s, { type: 'unsubscribed' }, false);
        c.subs.delete(s.sid);
        n += 1;
      }
    }
    return n;
  }
  /** Closes every connection from the server's side. */
  disconnectAll(code = 1006): void {
    for (const c of [...this.conns]) {
      if (code === 1006) c.socket.terminate();
      else c.socket.close(code);
    }
  }
  get connectionCount(): number {
    return this.conns.size;
  }
  /** The next message with a `seq` on this channel skips one number (a gap). */
  skipSeq(channel: Channel): void {
    for (const c of this.conns) for (const s of c.subs.values()) if (s.channel === channel) s.gapNext = true;
  }
  /** What the connections are subscribed to, as `channel -> tickers`. */
  subscriptions(): Record<string, string[]> {
    const out: Record<string, Set<string>> = {};
    for (const c of this.conns) for (const s of c.subs.values()) (out[s.channel] ??= new Set()).add([...s.tickers].sort().join(',') || '*');
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v]]));
  }
  tickersOf(channel: Channel): string[] {
    const all = new Set<string>();
    for (const c of this.conns) for (const s of c.subs.values()) if (s.channel === channel) for (const t of s.tickers) all.add(t);
    return [...all].sort();
  }

  setBook(ticker: string, yes: [number, number][], no: [number, number][]): void {
    this.following.delete(ticker); // a scripted book is the test's, not the walk's
    this.books.set(ticker, { yes: new Map(yes), no: new Map(no) });
  }

  /** Changes a level on the server's book and tells the subscribers. */
  pushDelta(ticker: string, side: 'yes' | 'no', price: number, delta: number, clock?: number): void {
    const book = this.book(ticker);
    const map = side === 'yes' ? book.yes : book.no;
    const next = (map.get(price) ?? 0) + delta;
    if (next > 0) map.set(price, next);
    else map.delete(price);
    this.each('orderbook_delta', ticker, (c, s) =>
      this.send(c, s, { type: 'orderbook_delta', msg: { market_ticker: ticker, market_id: 'id', clock: clock ?? this.clock++, price_dollars: dollars(price), delta_fp: signed(delta), side, ts_ms: this.now() } }),
    );
  }

  /**
   * A public trade. `takerSide` null leaves the deprecated `taker_side` out; `extra` adds fields (`taker_outcome_side`,
   * `taker_book_side`, ...) or replaces them (`trade_id`).
   */
  pushTrade(ticker: string, yesPrice: number, qty: number, takerSide: 'yes' | 'no' | null = 'yes', tsMs = this.now(), extra: Record<string, unknown> = {}): void {
    this.each('trade', ticker, (c, s) =>
      this.send(c, s, {
        type: 'trade',
        msg: {
          trade_id: `t-${this.clock++}`,
          market_ticker: ticker,
          yes_price_dollars: dollars(yesPrice),
          no_price_dollars: dollars(10000 - yesPrice),
          count_fp: count(qty),
          ...(takerSide === null ? {} : { taker_side: takerSide }),
          ts_ms: tsMs,
          ...extra,
        },
      }),
    );
  }

  pushTicker(ticker: string, f: { last?: number; bid?: number; ask?: number; volume?: number; openInterest?: number }): void {
    this.lastTickers.set(ticker, { ...this.lastTickers.get(ticker), ...f });
    this.each('ticker', ticker, (c, s) =>
      this.send(c, s, {
        type: 'ticker',
        msg: {
          market_ticker: ticker,
          ...(f.last !== undefined ? { price_dollars: dollars(f.last) } : {}),
          ...(f.bid !== undefined ? { yes_bid_dollars: dollars(f.bid) } : {}),
          ...(f.ask !== undefined ? { yes_ask_dollars: dollars(f.ask) } : {}),
          ...(f.volume !== undefined ? { volume_fp: count(f.volume) } : {}),
          ...(f.openInterest !== undefined ? { open_interest_fp: count(f.openInterest) } : {}),
          ts_ms: this.now(),
        },
      }),
    );
  }

  pushLifecycle(ticker: string, event: string, extra: Record<string, unknown> = {}): void {
    for (const c of this.conns) {
      for (const s of c.subs.values()) {
        if (s.channel === 'market_lifecycle_v2') this.send(c, s, { type: 'market_lifecycle_v2', msg: { market_ticker: ticker, event_type: event, ...extra } });
      }
    }
  }

  /**
   * Any message of the lifecycle channel, as given: `event_fee_update` and `event_lifecycle` are message types of their own on
   * it. The channel has no market filter, so every subscription gets it, except a combo's (`KXMVE…`), which Kalshi sends on
   * another channel.
   */
  pushLifecycleMessage(type: 'market_lifecycle_v2' | 'event_fee_update' | 'event_lifecycle', msg: Record<string, unknown>): void {
    if (typeof msg.market_ticker === 'string' && msg.market_ticker.startsWith('KXMVE')) return;
    for (const c of this.conns) for (const s of c.subs.values()) if (s.channel === 'market_lifecycle_v2') this.send(c, s, { type, msg });
  }

  /** An event's fee override set (or cleared, with nulls), as Kalshi sends it on the lifecycle channel. */
  pushEventFeeUpdate(eventTicker: string, feeTypeOverride: string | null, feeMultiplierOverride: number | null): void {
    this.pushLifecycleMessage('event_fee_update', { event_ticker: eventTicker, fee_type_override: feeTypeOverride, fee_multiplier_override: feeMultiplierOverride });
  }

  private clock = 1;
  /** The last ticker fields pushed per market: what a subscription asking for an initial snapshot is sent. */
  private readonly lastTickers = new Map<string, { last?: number; bid?: number; ask?: number; volume?: number; openInterest?: number }>();
  /** Ignore `send_initial_snapshot` (the markets then get no ticker until the next change). */
  ignoreInitialTicker = false;
  /** Answer any command that carries `send_initial_snapshot` with error 11 (invalid parameter). */
  rejectInitialSnapshot = false;

  /**
   * A random walk for whatever is subscribed, for synthetic mode. With `faults`, every `faultEveryMs` it also breaks something
   * on purpose, in turn: a gap in the order-book sequence, a dropped connection, a crossed snapshot after a resync (so the
   * client's recovery can be watched in the real app).
   */
  startAutoplay(intervalMs = 400, faults?: { everyMs: number }): void {
    this.autoTimer = setInterval(() => this.tick(), intervalMs);
    this.autoTimer.unref?.();
    if (faults) {
      let n = 0;
      this.faultTimer = setInterval(() => {
        const kind = n++ % 3;
        if (kind === 0) this.skipSeq('orderbook_delta');
        else if (kind === 1) this.disconnectAll();
        else this.crossNextSnapshot = true;
      }, faults.everyMs);
      this.faultTimer.unref?.();
    }
  }
  private faultTimer: ReturnType<typeof setInterval> | undefined;

  /** One autoplay step at the clock's present. The timer calls it; tests can call it directly. */
  tick(): void {
    for (const ticker of this.tickersOf('ticker')) if (!this.world?.has(ticker)) this.walk(ticker);
    for (const ticker of this.tickersOf('orderbook_delta')) if (!this.world?.has(ticker)) this.walkBook(ticker);
    if (this.world) this.playEvents(this.world);
  }

  /**
   * The second set at the clock's present: the script's due messages, then each market's book brought to the set's (removals
   * first, so it is never crossed on the way), its trades for every slot that has ended, and a ticker message when its best
   * prices change. Everything is a function of the seed and the clock, so the same clock gives the same messages.
   */
  private playEvents(world: SyntheticEventSet): void {
    const nowMs = this.now();
    const ts = nowMs / 1000;
    // Each scripted message once, to whoever is subscribed: Kalshi doesn't replay them. One that falls due before anyone listens
    // (the app connects some seconds after it starts) waits for the first lifecycle subscriber, up to SCRIPT_WAIT_SECONDS after its
    // time; after that it is DROPPED, as a message sent to an empty room would have been.
    const script = world.script();
    while (this.scriptSent < script.length && script[this.scriptSent]!.atTs <= ts) {
      const step = script[this.scriptSent]!;
      if (!this.hasLifecycleSubscriber()) {
        if (ts - step.atTs <= SCRIPT_WAIT_SECONDS) break; // still waiting; later steps wait behind it
        this.scriptSent++; // too late: dropped
        continue;
      }
      this.scriptSent++;
      this.pushLifecycleMessage(step.type, step.msg);
    }
    const ours = (list: string[]) => list.filter((t) => world.has(t));
    // Books: every market of the set that is subscribed or has a book here, so a later snapshot is current.
    for (const ticker of new Set([...ours(this.tickersOf('orderbook_delta')), ...ours(this.tickersOf('ticker')), ...ours([...this.books.keys()])])) {
      this.syncBook(world, ticker, ts);
    }
    // Trades: each slot once it has ended, stamped with the trade's own time.
    const lastEnded = Math.floor(nowMs / (SLOT_SECONDS * 1000)) - 1;
    const trading = new Set(ours(this.tickersOf('trade')));
    for (const ticker of trading) {
      const from = Math.max((this.slotsSent.get(ticker) ?? lastEnded) + 1, lastEnded - MAX_CATCH_UP_SLOTS + 1);
      for (let slot = from; slot <= lastEnded; slot++) {
        const t = world.trade(ticker, slot);
        if (!t) continue;
        this.pushTrade(ticker, t.yesPrice, t.count, t.takerOutcomeSide, t.tsMs, {
          trade_id: t.id,
          taker_outcome_side: t.takerOutcomeSide,
          taker_book_side: t.takerOutcomeSide === 'yes' ? 'bid' : 'ask',
          is_block_trade: false,
          ts: Math.floor(t.tsMs / 1000),
        });
      }
      this.slotsSent.set(ticker, lastEnded);
    }
    for (const ticker of this.slotsSent.keys()) if (!trading.has(ticker)) this.slotsSent.delete(ticker); // no replay on a new subscription
    // Ticker messages: the book's own best prices, and the last trade already sent. The REST fake's last price is the trade as of
    // its clock, so it can lead this by up to a slot (SLOT_SECONDS) plus a tick (the autoplay's 0.4 s): about 2.4 s.
    const sentUpTo = ((lastEnded + 1) * SLOT_SECONDS * 1000 - 1) / 1000;
    for (const ticker of ours(this.tickersOf('ticker'))) {
      if (!world.isActive(ticker, ts)) continue;
      const book = this.book(ticker);
      const bid = book.yes.size > 0 ? Math.max(...book.yes.keys()) : undefined;
      const ask = book.no.size > 0 ? Math.min(...book.no.keys()) : undefined;
      const last = world.lastTrade(ticker, sentUpTo)?.yesPrice;
      const said = `${bid}|${ask}|${last}`;
      if (this.tickerSent.get(ticker) === said) continue;
      this.tickerSent.set(ticker, said);
      this.pushTicker(ticker, { last, bid, ask, volume: world.volume(ticker, world.openTs(ticker), ts), openInterest: world.openInterest(ticker) });
    }
  }

  /** True while an open connection holds a `market_lifecycle_v2` subscription (the channel has no market filter). */
  private hasLifecycleSubscriber(): boolean {
    for (const c of this.conns) {
      if (c.socket.readyState !== 1) continue;
      for (const s of c.subs.values()) if (s.channel === 'market_lifecycle_v2') return true;
    }
    return false;
  }

  /** Brings the server's book for a market of the second set to the set's book at `ts`, telling the subscribers. */
  private syncBook(world: SyntheticEventSet, ticker: string, ts: number): void {
    const target = world.book(ticker, ts);
    this.applyBook(ticker, { yes: new Map(target.yes), no: new Map(target.no) });
  }

  /** Brings the server's book to `want`, telling the subscribers: removals first, so it is never crossed on the way. */
  private applyBook(ticker: string, want: Book): void {
    const book = this.book(ticker);
    const sides = ['yes', 'no'] as const;
    for (const side of sides) {
      const have = side === 'yes' ? book.yes : book.no;
      for (const [price, size] of [...have]) if (!want[side].has(price)) this.pushDelta(ticker, side, price, -size);
    }
    for (const side of sides) {
      const have = side === 'yes' ? book.yes : book.no;
      for (const [price, size] of want[side]) {
        const change = size - (have.get(price) ?? 0);
        if (change !== 0) this.pushDelta(ticker, side, price, change);
      }
    }
  }

  /** The REST fake whose history the walk joins: the app's own when given (one clock origin), else built lazily on this clock. */
  private rest: SyntheticKalshi | undefined;
  private restFake(): SyntheticKalshi {
    return (this.rest ??= new SyntheticKalshi({ now: () => this.now() / 1000 }));
  }
  /** Per market: the open interest (in hundredths of a contract) the walk has reached. */
  private readonly openInterests = new Map<string, number>();
  /** Per market: the volume the ticker says (in hundredths): the REST fake's as of the walk's start, plus what the walk has traded. */
  private readonly volumes = new Map<string, number>();
  /** Markets whose book is the walk's own (not scripted by `setBook`): their best levels follow the REST fake's spread. */
  private readonly following = new Set<string>();

  /**
   * The walk's centre: the market's last REST price as is (so the live bar joins the history, even at 97 cents),
   * or, for a ticker the REST fake doesn't hold, a price made from its name.
   */
  private mid(ticker: string): number {
    let m = this.mids.get(ticker);
    if (m === undefined) {
      const start = this.restFake().walkStart(ticker, this.now() / 1000);
      if (start) {
        m = Math.round(start.last / 100) * 100;
        this.volumes.set(ticker, start.volume);
      } else {
        let h = 0;
        for (const ch of ticker) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        m = Math.round((2500 + (h % 5000)) / 100) * 100;
      }
      this.mids.set(ticker, m);
    }
    return m;
  }

  /**
   * The best bid and ask the market has now: around the walk's centre, with the spread of the REST fake's quote for this minute
   * (1 to 4 cents, so the live quote's spread moves like the history's), the bid below the centre by half of it rounded down. Both
   * stay within 100..9900. The pair is never its own NO mirror (bid + ask = 10000, which a centre of exactly 50 cents with a
   * symmetric spread gives): the NO view shows the pair as (10000 - ask, 10000 - bid), which would then look the same as the YES
   * view, so such a pair is moved up one cent.
   */
  private quote(ticker: string): { bid: number; ask: number } {
    const q = this.restFake().quoteAt(ticker, this.now() / 1000);
    const spread = q ? Math.max(100, Math.round((q.ask - q.bid) / 100) * 100) : DEFAULT_SPREAD;
    const mid = this.mid(ticker);
    let bid = mid - Math.floor(spread / 200) * 100;
    if (bid + spread > 9900) bid = 9900 - spread;
    if (bid < 100) bid = 100;
    if (bid + bid + spread === 10000) bid = bid + spread + 100 <= 9900 ? bid + 100 : bid - 100;
    return { bid, ask: bid + spread };
  }

  /** The book's levels for a quote: eight a side, a cent apart, those outside 100..9900 dropped (the best level always stays). Sizes are kept from `from` where a level was already there. */
  private levels(q: { bid: number; ask: number }, from?: Book): Book {
    const b: Book = { yes: new Map(), no: new Map() };
    for (let i = 0; i < 8; i++) {
      const yes = q.bid - 100 * i;
      const no = q.ask + 100 * i;
      if (yes >= 100) b.yes.set(yes, from?.yes.get(yes) ?? 1000 * (i + 1));
      if (no <= 9900) b.no.set(no, from?.no.get(no) ?? 1000 * (i + 1));
    }
    return b;
  }

  /** The book's best prices, as the ticker message says them. */
  private best(book: Book): { bid: number | undefined; ask: number | undefined } {
    return { bid: book.yes.size > 0 ? Math.max(...book.yes.keys()) : undefined, ask: book.no.size > 0 ? Math.min(...book.no.keys()) : undefined };
  }

  /** Brings the walk's own book to this minute's quote, sending the changes as deltas. */
  private follow(ticker: string): void {
    const book = this.book(ticker);
    if (!this.following.has(ticker)) return;
    const q = this.quote(ticker);
    const have = this.best(book);
    if (have.bid === q.bid && have.ask === q.ask) return;
    this.applyBook(ticker, this.levels(q, book));
  }

  /** The last traded price per market: a random walk that stays within reach of the book (see `mid`), so it never crosses it. */
  private readonly lasts = new Map<string, number>();

  private walk(ticker: string): void {
    this.follow(ticker);
    const mid = this.mid(ticker);
    const first = !this.lasts.has(ticker);
    // The first print is at most a cent from the history's last price, so the live bar joins it.
    const step = (Math.random() < 0.5 ? -1 : 1) * 100 * (first ? 1 : 1 + Math.floor(Math.random() * 2));
    const next = Math.min(9900, mid + 500, Math.max(100, mid - 500, Math.round(((this.lasts.get(ticker) ?? mid) + step) / 100) * 100));
    this.lasts.set(ticker, next);
    const qty = 100 * (1 + Math.floor(Math.random() * 20));
    this.volumes.set(ticker, (this.volumes.get(ticker) ?? 1_000_000) + qty);
    // The open interest follows the REST fake's own count: never falling, up one hundredth a tick while it is less than
    // OPEN_INTEREST_LEAD ahead of that count, else holding for the count to catch up. A market the REST fake doesn't hold grows by what is traded.
    const rest = this.restFake().openInterestNow(ticker, this.now() / 1000);
    const previous = this.openInterests.get(ticker);
    let openInterest: number;
    if (rest === undefined) {
      openInterest = (previous ?? 50_000) + qty;
    } else {
      const floor = Math.max(previous ?? 0, rest);
      openInterest = floor - rest < OPEN_INTEREST_LEAD ? floor + 1 : floor;
    }
    this.openInterests.set(ticker, openInterest);
    // The ticker's best bid and ask are the book's own, as they are on Kalshi.
    const { bid, ask } = this.best(this.book(ticker));
    this.pushTicker(ticker, { last: next, bid, ask, volume: this.volumes.get(ticker), openInterest });
    this.pushTrade(ticker, next, qty, Math.random() < 0.5 ? 'yes' : 'no');
  }

  /**
   * Keeps the book uncrossed around the best levels: bids at or below the best bid, asks at or above the best ask. A best level's size changes but
   * never empties (its price is the quote's), so the book keeps moving without ever going empty.
   */
  private walkBook(ticker: string): void {
    this.follow(ticker);
    const book = this.book(ticker);
    const q = this.best(book);
    const side = Math.random() < 0.5 ? 'yes' : 'no';
    const level = 100 * Math.floor(Math.random() * 8);
    const edge = side === 'yes' ? q.bid : q.ask;
    if (edge === undefined) return;
    const price = side === 'yes' ? edge - level : edge + level;
    if (price < 100 || price > 9900) return;
    const map = side === 'yes' ? book.yes : book.no;
    const have = map.get(price) ?? 0;
    const floor = level === 0 ? 100 : 0; // the best level keeps at least one contract
    const add = 100 * (1 + Math.floor(Math.random() * 5));
    const change = have > floor && Math.random() < 0.4 ? -Math.min(have - floor, add) : add;
    if (change !== 0) this.pushDelta(ticker, side, price, change);
  }

  private book(ticker: string): Book {
    let b = this.books.get(ticker);
    if (!b) {
      if (this.world?.has(ticker)) {
        // The second set's book is the set's, as of now (empty while the market isn't open).
        const t = this.world.book(ticker, this.now() / 1000);
        b = { yes: new Map(t.yes), no: new Map(t.no) };
      } else {
        b = this.levels(this.quote(ticker));
        this.following.add(ticker);
      }
      this.books.set(ticker, b);
    }
    return b;
  }

  // ---- the protocol --------------------------------------------------------------------

  private attach(socket: WebSocket, keyId: string): void {
    const conn: Conn = { socket, subs: new Map(), keyId };
    this.conns.add(conn);
    socket.on('close', () => this.conns.delete(conn));
    socket.on('error', () => undefined);
    socket.on('message', (raw) => this.handle(conn, raw.toString()));
  }

  private each(channel: Channel, ticker: string, f: (c: Conn, s: Sub) => void): void {
    for (const c of this.conns) for (const s of c.subs.values()) if (s.channel === channel && s.tickers.has(ticker)) f(c, s);
  }

  /** Sends a message on a subscription, numbering it unless it is a ticker message. */
  private send(c: Conn, s: Sub | null, body: Record<string, unknown>, withSeq = true): void {
    if (c.socket.readyState !== 1) return;
    const out: Record<string, unknown> = { ...body, sending_ts_ms: this.now() };
    if (s) {
      out.sid = s.sid;
      if (withSeq && body.type !== 'ticker') {
        if (s.gapNext) {
          s.gapNext = false;
          s.seq += 1; // a number that is never sent
        }
        s.seq += 1;
        out.seq = s.seq;
      }
    }
    c.socket.send(JSON.stringify(out));
  }

  private error(c: Conn, id: number, code: number, sid?: Sub | null): void {
    this.send(c, sid ?? null, { type: 'error', id, msg: { code, msg: 'synthetic error' } });
  }

  /** The ticker a market has now, sent to one subscription (for `send_initial_snapshot`), if any has been pushed. */
  private initialTicker(c: Conn, s: Sub, ticker: string): void {
    const f = this.lastTickers.get(ticker);
    if (!f || this.ignoreInitialTicker) return;
    this.send(c, s, {
      type: 'ticker',
      msg: {
        market_ticker: ticker,
        ...(f.last !== undefined ? { price_dollars: dollars(f.last) } : {}),
        ...(f.bid !== undefined ? { yes_bid_dollars: dollars(f.bid) } : {}),
        ...(f.ask !== undefined ? { yes_ask_dollars: dollars(f.ask) } : {}),
        ...(f.volume !== undefined ? { volume_fp: count(f.volume) } : {}),
        ...(f.openInterest !== undefined ? { open_interest_fp: count(f.openInterest) } : {}),
        ts_ms: this.now(),
      },
    });
  }

  private snapshot(c: Conn, s: Sub, ticker: string): void {
    if (this.withheld.has(ticker)) return;
    const book = this.book(ticker);
    const side = (m: Map<number, number>) => [...m.entries()].sort((a, b) => a[0] - b[0]).map(([p, q]) => [dollars(p), count(q)]);
    let yes = side(book.yes);
    const no = side(book.no);
    if (this.crossNextSnapshot) {
      this.crossNextSnapshot = false;
      yes = [...yes, [dollars(9900), count(100)]]; // a bid above every ask
    }
    this.send(c, s, {
      type: 'orderbook_snapshot',
      msg: { market_ticker: ticker, market_id: 'id', clock: this.clock++, ...(yes.length ? { yes_dollars_fp: yes } : {}), ...(no.length ? { no_dollars_fp: no } : {}) },
    });
  }

  private handle(c: Conn, text: string): void {
    let cmd: { id?: unknown; cmd?: unknown; params?: Record<string, unknown> };
    try {
      cmd = JSON.parse(text);
    } catch {
      return this.error(c, 0, 1);
    }
    if (typeof cmd !== 'object' || cmd === null) return this.error(c, 0, 1); // `null`, a number...
    const id = typeof cmd.id === 'number' ? cmd.id : 0;
    const params = cmd.params ?? {};
    const name = String(cmd.cmd);
    this.commands.push({
      cmd: name,
      action: typeof params.action === 'string' ? params.action : undefined,
      channels: Array.isArray(params.channels) ? (params.channels as string[]) : undefined,
      tickers: Array.isArray(params.market_tickers) ? (params.market_tickers as string[]) : undefined,
      useYesPrice: typeof params.use_yes_price === 'boolean' ? params.use_yes_price : undefined,
      initialSnapshot: typeof params.send_initial_snapshot === 'boolean' ? params.send_initial_snapshot : undefined,
    });
    if (this.rejectInitialSnapshot && params.send_initial_snapshot !== undefined) return this.error(c, id, 11);
    if (this.dropCommands > 0) {
      this.dropCommands -= 1;
      return;
    }
    const forced = this.failCommands.shift();
    if (forced !== undefined) return this.error(c, id, forced);
    const tickers = (): string[] => {
      const list = Array.isArray(params.market_tickers) ? (params.market_tickers as unknown[]) : params.market_ticker !== undefined ? [params.market_ticker] : [];
      return list.filter((t): t is string => typeof t === 'string');
    };

    switch (name) {
      case 'subscribe': {
        const channels = Array.isArray(params.channels) ? (params.channels as unknown[]) : null;
        if (!channels || channels.length === 0) return this.error(c, id, 3);
        for (const ch of channels) {
          if (typeof ch !== 'string' || !CHANNELS.includes(ch)) return this.error(c, id, 8);
        }
        for (const ch of channels as string[]) {
          const failure = this.failSubscribes.get(ch)?.shift();
          if (failure !== undefined) return this.error(c, id, failure);
        }
        for (const ch of channels as string[]) {
          const channel = ch as Channel;
          const isPrivate = PRIVATE_CHANNELS.includes(channel);
          // One subscription per channel per connection: a repeated subscribe on any channel adds markets to it.
          const existing = [...c.subs.values()].find((s) => s.channel === channel);
          const sub = existing ?? { sid: this.nextSid++, channel, tickers: new Set<string>(), seq: 0, gapNext: false };
          // A private channel is account-wide: a market filter, if one is sent, is ignored.
          const fresh = isPrivate ? [] : tickers().filter((t) => !sub.tickers.has(t));
          if (!isPrivate) for (const t of tickers()) sub.tickers.add(t);
          if (!existing) {
            c.subs.set(sub.sid, sub);
            this.send(c, sub, { type: 'subscribed', id, msg: { channel, sid: sub.sid } }, false);
          } else {
            this.send(c, sub, { type: 'ok', id, msg: { market_tickers: [...sub.tickers] } });
          }
          if (channel === 'orderbook_delta') for (const t of fresh) this.snapshot(c, sub, t);
          if (channel === 'ticker' && params.send_initial_snapshot === true) for (const t of fresh) this.initialTicker(c, sub, t);
        }
        return;
      }
      case 'unsubscribe': {
        const sids = Array.isArray(params.sids) ? (params.sids as unknown[]) : null;
        if (!sids || sids.length === 0) return this.error(c, id, 4);
        for (const sid of sids) {
          const sub = typeof sid === 'number' ? c.subs.get(sid) : undefined;
          if (!sub) return this.error(c, id, 7);
          this.send(c, sub, { type: 'unsubscribed', id });
          c.subs.delete(sub.sid);
        }
        return;
      }
      case 'update_subscription': {
        const sidList = params.sid !== undefined ? [params.sid] : Array.isArray(params.sids) ? (params.sids as unknown[]) : [];
        if (sidList.length !== 1) return this.error(c, id, 12);
        const sub = typeof sidList[0] === 'number' ? c.subs.get(sidList[0]) : undefined;
        if (!sub) return this.error(c, id, 7);
        const action = params.action;
        if (action === 'add_markets') {
          const fresh = tickers().filter((t) => !sub.tickers.has(t));
          for (const t of tickers()) sub.tickers.add(t);
          this.send(c, sub, { type: 'ok', id, msg: { market_tickers: this.okListsOnlyAdded ? fresh : [...sub.tickers] } });
          if (sub.channel === 'orderbook_delta') for (const t of fresh) this.snapshot(c, sub, t);
          if (sub.channel === 'ticker' && params.send_initial_snapshot === true) for (const t of fresh) this.initialTicker(c, sub, t);
        } else if (action === 'delete_markets') {
          for (const t of tickers()) sub.tickers.delete(t);
          this.send(c, sub, { type: 'ok', id, msg: { market_tickers: [...sub.tickers] } });
        } else if (action === 'get_snapshot') {
          if (this.ignoreGetSnapshot) return;
          const okReply = () => this.send(c, sub, { type: 'ok', id, msg: { market_tickers: [...sub.tickers] } });
          if (this.getSnapshotOk === 'before') okReply();
          for (const t of tickers()) if (sub.tickers.has(t)) this.snapshot(c, sub, t);
          if (this.getSnapshotOk === 'after') okReply();
        } else {
          return this.error(c, id, 13);
        }
        return;
      }
      case 'list_subscriptions':
        return this.send(c, null, { type: 'ok', id, msg: [...c.subs.values()].map((s) => ({ channel: s.channel, sid: s.sid })) });
      default:
        return this.error(c, id, 5);
    }
  }
}
