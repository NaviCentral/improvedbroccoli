/**
 * The replay player (test support, not shipped): plays a sequence of lines (sequence-format.ts) as a scripted fake Kalshi against the
 * real order side. It never invents an answer: a request with no scripted answer, a request that differs from the scripted one, a frame
 * for a socket that does not exist and a command the feed was not scripted to send are all failures (`failures`, and `assertClean`).
 *
 * What it plays:
 *  - REST: `fetch` (for `vi.stubGlobal('fetch', player.fetch)`) answers from the `rest` lines. The next unconsumed line for the request's
 *    method and path (the path before `?`; the whole path and query when the line says `exact`), in file order per (method, path). The
 *    answer resolves when the clock reaches the line's `t` (at once when that is past), with `status`, the text `m` and a `Date` header
 *    from that `t` (HTTP date form, whole seconds, as Kalshi's: `Thu, 19 Nov 2026 18:21:25 GMT`). `err` rejects (network: a TypeError;
 *    aborted: an AbortError). A line with `req` also checks the request's body (as JSON, after `{{key:<as>}}` is replaced by the order key
 *    of that act: the act's result when it is a string or has an `orderKey`, else the act line's own `orderKey`); a body that differs is a
 *    failure and a rejection, and the line stays unconsumed. A `repeat` line is consumed by its first request and then answers every
 *    further matching request too (a line after it for the same method and path is never reached). A request is aborted by its
 *    `signal` as a real one would be.
 *  - Sockets: `socketFactory` (for both feeds' `socketFactory`) makes a `FakeWs` per connection. With `autoSubscribe` (the default) the
 *    socket opens at once (a microtask later) and the player answers what the feed sends as Kalshi does: `subscribe` with
 *    `{"id":N,"type":"subscribed","msg":{"channel":C,"sid":S}}` (a sid per channel, assigned from 1 in the order of first use on that
 *    connection, as Kalshi assigns them per connection, and kept for its life), `update_subscription` with an `ok` (nothing for
 *    `get_snapshot`, which Kalshi answers with the book's snapshot: the sequence says so) and `unsubscribe` with `unsubscribed`; in `in`
 *    lines (and `out` lines) `{{sid:<channel>}}` becomes that channel's sid on the line's own connection. Without it, an `open` line opens the oldest socket not yet opened.
 *  - Which stream a socket is: with `streamOf` (address to stream) at its creation; without it, from the first command it sends (a
 *    `subscribe` of `fill`, `user_orders` or `order_group_updates` is the private stream, anything else the public one), because both
 *    feeds are given the same address. Connection numbers `c` count from 1 per stream in the order the streams were told. A line
 *    for a socket that is not known yet is a failure.
 *  - `out` lines: the commands the feed sends on a (stream, c) socket are compared, in order, with the socket's `out` lines (as JSON, `id`
 *    ignored): a command that is not the next one is a failure (an `optional` line may be skipped). Once a socket has no `out` line left,
 *    its further commands are not checked.
 *
 * `run` plays the lines in `t` order (ties in file order): `open`, `close`, `ping` and `in` act on the sockets; `act` hands the line to
 * `owner` WITHOUT waiting for it (an act's answer may need the clock to move on: it is stored under its `as` when it ends; one that is
 * still not done 10 s of fake clock after the last line is a failure; a throw is a failure); `expect` is handed to `inspect` (a returned text is a failure). `start`,
 * `gap`, `note` and the `rest` lines are not played (a `rest` line is answered when its request comes). The last `stop` line is not played
 * either, but its `t` is where the run ends: the clock runs on to it and settles (the real side quiet) before `run` returns, so what the core
 * does until then is part of the sequence. A `stop` earlier than the last line's t changes nothing.
 *
 * The caller's side of the clock: `vi.useFakeTimers()` (the defaults of Vitest 5: `setTimeout`, `setInterval`, `setImmediate`, `Date`,
 * `performance` and `process.hrtime` are all faked; `queueMicrotask` and `process.nextTick` stay real: the sockets use `queueMicrotask`;
 * a bound on REAL time must take the clock before the fake one is installed, as ledger-in-thread.ts does), and `vi.setSystemTime(player.startsAt)` BEFORE anything that reads
 * the clock is built (the lines' `t` are epoch milliseconds; `run` refuses to jump more than a day). The player needs no real timer: all
 * its waiting is on the fake clock, advanced with `vi.advanceTimersByTimeAsync`.
 */
import { vi } from 'vitest';
import type WebSocket from 'ws';
import type { WsFactory } from '../../live/ws-factory';
import { FakeWs } from './fake-ws';
import type { Line, Stream } from './sequence-format';

export type ActLine = Extract<Line, { k: 'act' }>;
export type ExpectLine = Extract<Line, { k: 'expect' }>;
type RestLine = Extract<Line, { k: 'rest' }>;
type OutLine = Extract<Line, { k: 'out' }>;

export interface PlayerOptions {
  lines: Line[];
  /** Default true (synthetic sequences): sockets open at once and the feed's commands are answered. */
  autoSubscribe?: boolean;
  /** Which stream an address is; without it a socket's stream is read from its first command. */
  streamOf?: (address: string) => Stream | undefined;
  /**
   * Resolves when the parts that need real turns of the event loop (the ledger's channel) have nothing in flight; the player waits for it after
   * each step of the clock and before each line is played, and a rejection is a failure. Without it the player trusts the clock's own turns.
   */
  quiesce?: () => Promise<void>;
}

/** One request the fake `fetch` saw (never its headers). */
export interface RequestRecord {
  t: number;
  method: string;
  /** The path and query, without the scheme and host. */
  path: string;
  body: string | undefined;
  /** A scripted line was found for it (and its `req`, if any, matched). */
  matched: boolean;
}

interface Sock {
  ws: FakeWs;
  stream: Stream | undefined;
  c: number | undefined;
  opened: boolean;
  /** The sid of each channel this connection subscribed to (Kalshi assigns sids per connection, from 1, in the order of first use). */
  sids: Map<string, number>;
}

/**
 * The order key an act's `as` stands for: its result (a string, or an object with an `orderKey`), else the `orderKey` of the act line that
 * has that `as`; undefined when there is none. The one definition, for the player's `{{key:<as>}}` and the harness's expectations.
 */
export function orderKeyFor(as: string, results: ReadonlyMap<string, unknown>, lines: readonly Line[]): string | undefined {
  const v = results.get(as);
  if (typeof v === 'string' && v !== '') return v;
  if (isObject(v) && typeof v.orderKey === 'string' && v.orderKey !== '') return v.orderKey;
  for (const l of lines) if (l.k === 'act' && l.as === as && l.orderKey !== undefined) return l.orderKey;
  return undefined;
}

const PRIVATE_CHANNELS = new Set(['fill', 'user_orders', 'order_group_updates']);
/** A jump of the fake clock longer than this means the caller never set the system time to `startsAt`. */
const MAX_JUMP_MS = 24 * 60 * 60 * 1000;
/** After the last line, an act still running gets this many steps of this length of the fake clock to end. */
const DRAIN_STEPS = 100;
const DRAIN_STEP_MS = 100;
const SIZE = 300;
/** The clock moves in steps of this length (longer when a jump would take more than MAX_STEPS of them), the real side quiet after each. */
const STEP_MS = 20;
const MAX_STEPS = 300;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function cut(text: string | undefined): string {
  if (text === undefined) return '(none)';
  return text.length > SIZE ? `${text.slice(0, SIZE)}...` : text;
}

function stripQuery(path: string): string {
  const i = path.indexOf('?');
  return i < 0 ? path : path.slice(0, i);
}

/** JSON text with the keys of every object sorted, so two texts of the same JSON compare equal. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isObject(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Whether two texts are the same JSON (or, when either is not JSON, the same text). `ignoreId`: the top-level `id` is left out of both. */
function sameJson(a: string, b: string, ignoreId = false): boolean {
  try {
    const x: unknown = JSON.parse(a);
    const y: unknown = JSON.parse(b);
    if (ignoreId && isObject(x) && isObject(y)) {
      const { id: _x, ...rx } = x;
      const { id: _y, ...ry } = y;
      return canonical(rx) === canonical(ry);
    }
    return canonical(x) === canonical(y);
  } catch {
    return a === b;
  }
}

function abortError(): Error {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function describeLine(l: Line): string {
  switch (l.k) {
    case 'rest':
      return `rest ${l.method} ${l.path} (t=${l.t})`;
    case 'out':
      return `out ${l.s} c=${l.c} ${cut(l.m)} (t=${l.t})`;
    case 'act':
      return `act ${l.do}${l.as ? ` as ${l.as}` : ''} (t=${l.t})`;
    case 'expect':
      return `expect ${l.what}${l.of ? ` of ${l.of}` : ''} (t=${l.t})`;
    default:
      return `${l.k} (t=${l.t ?? '?'})`;
  }
}

export class ReplayPlayer {
  /** Everything that went wrong so far, in order. */
  readonly failures: string[] = [];
  /** Every request the fake `fetch` saw, in order. */
  readonly requests: RequestRecord[] = [];
  /** The first `t` in the lines (0 when there is none): `vi.setSystemTime(player.startsAt)` before anything is built. */
  readonly startsAt: number;
  /** Each act's result by its `as` (the map `inspect` is given). */
  readonly results = new Map<string, unknown>();

  private readonly lines: Line[];
  private readonly autoSubscribe: boolean;
  private readonly streamOf: ((address: string) => Stream | undefined) | undefined;
  private readonly quiesce: (() => Promise<void>) | undefined;
  private readonly restLines: RestLine[];
  private readonly outLines: OutLine[];
  private readonly consumed = new Set<Line>();
  private readonly repeating: RestLine[] = [];
  private readonly sockets: Sock[] = [];
  private readonly counts: Record<Stream, number> = { public: 0, private: 0 };

  constructor(o: PlayerOptions) {
    this.lines = [...o.lines];
    this.autoSubscribe = o.autoSubscribe ?? true;
    this.streamOf = o.streamOf;
    this.quiesce = o.quiesce;
    this.restLines = this.lines.filter((l): l is RestLine => l.k === 'rest');
    this.outLines = this.lines.filter((l): l is OutLine => l.k === 'out');
    const times = this.lines.map((l) => l.t).filter((t): t is number => typeof t === 'number');
    this.startsAt = times.length > 0 ? Math.min(...times) : 0;
  }

  // ---- REST ---------------------------------------------------------------------------------------

  /** See the top of this file. */
  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? 'GET').toUpperCase();
    let base: string;
    let full: string;
    try {
      const u = new URL(url, 'http://replay.invalid');
      base = u.pathname;
      full = u.pathname + u.search;
    } catch {
      base = stripQuery(url);
      full = url;
    }
    const body = typeof init?.body === 'string' ? init.body : init?.body === undefined || init.body === null ? undefined : '(a body that is not text)';
    const record: RequestRecord = { t: Date.now(), method, path: full, body, matched: false };
    this.requests.push(record);
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortError();

    const matches = (l: RestLine): boolean => l.method === method && (l.exact === true ? l.path === full : stripQuery(l.path) === base);
    const line = this.repeating.find(matches) ?? this.restLines.find((l) => !this.consumed.has(l) && matches(l));
    if (!line) {
      const next = this.restLines.filter((l) => !this.consumed.has(l)).slice(0, 3).map(describeLine);
      return this.reject(`no scripted answer for ${method} ${full} (body ${cut(body)}); next unconsumed rest lines: ${next.length > 0 ? next.join('; ') : '(none)'}`);
    }
    if (line.req !== undefined) {
      const wanted = this.substitute(line.req, describeLine(line));
      if (wanted === undefined) throw new Error(`replay: an unresolved key in ${describeLine(line)}`);
      if (body === undefined || !sameJson(wanted, body)) {
        return this.reject(`the request ${method} ${full} differs from the scripted one in ${describeLine(line)}: sent ${cut(body)}, wanted ${cut(wanted)}`);
      }
    }
    this.consumed.add(line);
    if (line.repeat === true && !this.repeating.includes(line)) this.repeating.push(line);
    record.matched = true;

    const wait = line.t - Date.now();
    if (wait > 0) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(abortError());
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, wait);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (line.err === 'network') throw new TypeError('fetch failed');
    if (line.err === 'aborted') throw abortError();
    try {
      const noBody = line.status === 204 || line.status === 205 || line.status === 304;
      return new Response(noBody ? null : (line.m ?? ''), { status: line.status, headers: { 'content-type': 'application/json', date: new Date(line.t).toUTCString() } });
    } catch (e) {
      return this.reject(`${describeLine(line)} cannot be made into an answer: ${errorText(e)}`);
    }
  };

  // ---- sockets ------------------------------------------------------------------------------------

  /** See the top of this file. */
  readonly socketFactory: WsFactory = (address, options) => {
    const ws = new FakeWs(address, options);
    const sock: Sock = { ws, stream: undefined, c: undefined, opened: false, sids: new Map() };
    const stream = this.streamOf?.(address);
    if (stream !== undefined) this.classify(sock, stream);
    this.sockets.push(sock);
    ws.onSend = (text) => this.onSend(sock, text);
    if (this.autoSubscribe) {
      sock.opened = true;
      ws.openSoon();
    }
    return ws as unknown as WebSocket;
  };

  private classify(sock: Sock, stream: Stream, c?: number): void {
    sock.stream = stream;
    if (c !== undefined) {
      sock.c = c;
      this.counts[stream] = Math.max(this.counts[stream], c);
    } else {
      this.counts[stream] += 1;
      sock.c = this.counts[stream];
    }
  }

  private socketFor(stream: Stream, c: number): Sock | undefined {
    return this.sockets.find((s) => s.stream === stream && s.c === c);
  }

  /** A command the feed sent on this socket. */
  private onSend(sock: Sock, text: string): void {
    let cmd: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) cmd = parsed;
    } catch {
      cmd = undefined;
    }
    if (sock.stream === undefined) {
      const params = cmd && isObject(cmd.params) ? cmd.params : undefined;
      const channels = Array.isArray(params?.channels) ? params.channels : [];
      this.classify(sock, channels.some((c) => typeof c === 'string' && PRIVATE_CHANNELS.has(c)) ? 'private' : 'public');
    }
    this.checkOut(sock, text);
    if (this.autoSubscribe && cmd) this.autoAnswer(sock, cmd);
  }

  private checkOut(sock: Sock, text: string): void {
    const queue = this.outLines.filter((l) => l.s === sock.stream && l.c === sock.c && !this.consumed.has(l));
    if (queue.length === 0) return;
    let skipped: OutLine[] = [];
    for (const l of queue) {
      const wanted = this.substitute(l.m, describeLine(l), sock);
      if (wanted !== undefined && sameJson(wanted, text, true)) {
        this.consumed.add(l);
        for (const s of skipped) this.consumed.add(s);
        return;
      }
      if (l.optional !== true) {
        this.failures.push(`the feed sent ${cut(text)} on ${sock.stream} c=${sock.c}, but ${describeLine(l)} was next`);
        return;
      }
      skipped = [...skipped, l];
    }
    this.failures.push(`the feed sent ${cut(text)} on ${sock.stream} c=${sock.c}, which matches none of the scripted out lines left`);
  }

  private sidFor(sock: Sock, channel: string): number {
    let sid = sock.sids.get(channel);
    if (sid === undefined) {
      sid = sock.sids.size + 1;
      sock.sids.set(channel, sid);
    }
    return sid;
  }

  private autoAnswer(sock: Sock, cmd: Record<string, unknown>): void {
    const id = cmd.id;
    if (typeof id !== 'number') return;
    const params = isObject(cmd.params) ? cmd.params : {};
    const sids = Array.isArray(params.sids) ? params.sids.filter((s): s is number => typeof s === 'number') : [];
    const reply = (m: Record<string, unknown>): void => {
      queueMicrotask(() => sock.ws.receive(JSON.stringify(m)));
    };
    switch (cmd.cmd) {
      case 'subscribe': {
        const channels = Array.isArray(params.channels) ? params.channels.filter((c): c is string => typeof c === 'string') : [];
        for (const channel of channels) reply({ id, type: 'subscribed', msg: { channel, sid: this.sidFor(sock, channel) } });
        return;
      }
      case 'update_subscription':
        if (params.action === 'get_snapshot') return;
        reply({ id, sid: sids[0], type: 'ok', msg: {} });
        return;
      case 'unsubscribe':
        reply({ id, sid: sids[0], type: 'unsubscribed' });
        return;
      default:
        return;
    }
  }

  // ---- substitution ---------------------------------------------------------------------------------

  /**
   * `{{sid:<channel>}}` (the sid that channel has on `sock`, the socket the text is for) and `{{key:<as>}}` replaced; an unresolved one,
   * a `sid` with no socket included, is a failure (named `where`) and gives undefined.
   */
  private substitute(text: string, where: string, sock?: Sock): string | undefined {
    if (!text.includes('{{')) return text;
    let ok = true;
    const out = text.replace(/\{\{(sid|key):([^}]+)\}\}/g, (whole, kind: string, name: string) => {
      const v = kind === 'sid' ? sock?.sids.get(name) : orderKeyFor(name, this.results, this.lines);
      if (v === undefined) {
        ok = false;
        this.failures.push(`${where}: ${whole} has nothing to stand for yet`);
        return whole;
      }
      return String(v);
    });
    return ok ? out : undefined;
  }

  private reject(message: string): never {
    this.failures.push(message);
    throw new Error(`replay: ${message}`);
  }

  // ---- playing --------------------------------------------------------------------------------------

  /** Lets the parts that need real turns of the event loop (the ledger's channel) finish what they were given; a failure is the sequence's. */
  private async quiet(): Promise<void> {
    if (this.quiesce === undefined) return;
    try {
      await this.quiesce();
    } catch (e) {
      const message = `the real side did not go quiet: ${errorText(e)}`;
      this.failures.push(message);
      throw new Error(`replay: ${message}`);
    }
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(0);
    await this.quiet();
    // What the finished writes' answers started (a decision waiting on a write) runs on the same instant.
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(0);
  }

  private async advanceTo(t: number): Promise<void> {
    const dt = t - Date.now();
    if (dt > MAX_JUMP_MS) {
      const message = `the clock is ${Math.round(dt / 1000)} s before a line's t=${t}: call vi.setSystemTime(player.startsAt) before building anything`;
      this.failures.push(message);
      throw new Error(`replay: ${message}`);
    }
    if (dt > 0) {
      // In steps, with the real side let to go quiet after each: a write started by a timer's callback is answered (and what waits on it
      // runs) before the clock moves on, as it would be in real time, not whenever the loop next had a turn to spare.
      const step = Math.max(STEP_MS, Math.ceil(dt / MAX_STEPS));
      for (let left = dt; left > 0; left -= step) {
        await vi.advanceTimersByTimeAsync(Math.min(step, left));
        await this.quiet();
      }
    }
    await this.settle();
  }

  /** See the top of this file. */
  async run(o: {
    owner: (act: ActLine) => Promise<unknown>;
    inspect: (e: ExpectLine, results: Map<string, unknown>) => Promise<string | undefined>;
  }): Promise<void> {
    const order = this.lines
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => {
        if (typeof line.t !== 'number') return false;
        if (line.k === 'open') return !this.autoSubscribe;
        return line.k === 'close' || line.k === 'ping' || line.k === 'in' || line.k === 'act' || line.k === 'expect';
      })
      .sort((a, b) => (a.line.t ?? 0) - (b.line.t ?? 0) || a.i - b.i)
      .map(({ line }) => line);
    const inflight: { line: ActLine; done: boolean }[] = [];

    for (const line of order) {
      await this.advanceTo(line.t ?? 0);
      switch (line.k) {
        case 'open': {
          const sock = this.sockets.find((s) => !s.opened && (s.stream === undefined || s.stream === line.s));
          if (!sock) {
            this.failures.push(`${describeLine(line)}: the feed has no socket waiting to open`);
            break;
          }
          if (sock.stream === undefined) this.classify(sock, line.s, line.c);
          sock.opened = true;
          sock.ws.open();
          break;
        }
        case 'close':
        case 'ping':
        case 'in': {
          const sock = this.socketFor(line.s, line.c);
          if (!sock) {
            this.failures.push(`${describeLine(line)}: no ${line.s} socket with connection number ${line.c} is known`);
            break;
          }
          if (line.k === 'close') sock.ws.serverClose(line.code);
          else if (sock.ws.readyState !== FakeWs.OPEN) this.failures.push(`${describeLine(line)}: the socket is not open`);
          else if (line.k === 'ping') sock.ws.ping();
          else {
            const text = this.substitute(line.m, describeLine(line), sock);
            if (text !== undefined) sock.ws.receive(text);
          }
          break;
        }
        case 'act': {
          const entry = { line, done: false };
          inflight.push(entry);
          void (async () => {
            try {
              const v = await o.owner(line);
              if (line.as !== undefined) this.results.set(line.as, v);
            } catch (e) {
              this.failures.push(`${describeLine(line)} failed: ${errorText(e)}`);
            } finally {
              entry.done = true;
            }
          })();
          break;
        }
        case 'expect': {
          try {
            const message = await o.inspect(line, this.results);
            if (typeof message === 'string') this.failures.push(`${describeLine(line)}: ${message}`);
          } catch (e) {
            this.failures.push(`${describeLine(line)} threw: ${errorText(e)}`);
          }
          break;
        }
        default:
          break;
      }
      await this.settle();
    }
    // The sequence ends at its last `stop` line's t: the clock runs on to it (what the core does until then is the sequence's too).
    const stops = this.lines.filter((l) => l.k === 'stop' && typeof l.t === 'number').map((l) => l.t ?? 0);
    if (stops.length > 0) await this.advanceTo(Math.max(...stops));
    // An act whose answer is still due (its request is answered after the last line's t) gets up to 10 s more of the fake clock.
    for (let i = 0; i < DRAIN_STEPS && inflight.some((e) => !e.done); i++) {
      await vi.advanceTimersByTimeAsync(DRAIN_STEP_MS);
      await this.quiet();
    }
    for (const e of inflight) if (!e.done) this.failures.push(`${describeLine(e.line)} had not finished when the sequence ended`);
  }

  /** Throws listing every failure and every unconsumed `rest` or `out` line not marked `optional`. */
  assertClean(): void {
    const problems = [...this.failures];
    for (const l of this.restLines) if (!this.consumed.has(l) && l.optional !== true) problems.push(`not consumed: ${describeLine(l)}`);
    for (const l of this.outLines) if (!this.consumed.has(l) && l.optional !== true) problems.push(`not consumed: ${describeLine(l)}`);
    if (problems.length > 0) throw new Error(`the replay was not clean:\n- ${problems.join('\n- ')}`);
  }
}
