/**
 * The replay harness (test support, not shipped): `startReplayCore` starts the REAL core (`startCore`, with its real gateway, order client, tracker,
 * reconciler, ledger on a file, group keeper, never-flip guard, sweep, one-action Close, ticket service and fill catch-up) against a scripted fake
 * Kalshi (replay-player.ts): its REST answers through a stubbed global `fetch`, and both feeds' frames through the real `LiveFeed` and `PrivateFeed`
 * over fake sockets. Nothing here answers for Kalshi: an unscripted request or command is the player's failure.
 *
 * What is inert: the catalog (the core starts none without a storage worker, and none is given here), the account records, the year-end recorder and
 * the ledger's backups. What is real: everything else. The ledger runs in this thread on a file under `dir` (ledger-in-thread.ts). The live side is
 * the real `startLive` with a fixed fake feed address (no network) and the player's sockets. The order keys (the client order IDs) come from a fixed
 * list of UUID-shaped keys (`ORDER_KEYS`), so a sequence knows them in advance.
 *
 * The caller uses fake timers at their defaults: `startReplayCore` calls `vi.useFakeTimers()` and `vi.setSystemTime(player.startsAt)` before it builds
 * anything, and `stop()` puts the real timers back. Data is synthetic only; the keys are made at run time (keys.ts).
 *
 * Expectations (`inspect`), by `what`:
 *  - `result`: `of` names an act's `as`; `match` (a partial object) must be contained in that act's result.
 *  - `order`: `key` is an order key, an act's `as`, or `{{key:<as>}}`; the ledger's committed order is read: its `state` must equal `state` (the word
 *    `absent` means the ledger holds no such order) and `match` must be contained in it.
 *  - `fill`: `tradeId`; the ledger's fill by trade ID: `source` must equal the fill's first source, `state: 'absent'` means none is held, `match` must
 *    be contained in the stored fill's `fill`.
 *  - `requested` / `not-requested`: `method` and `path` (the path before `?` unless it holds one) against the player's request log; `match` must be
 *    contained in the request body (JSON); `count` is the exact number for `requested` (otherwise at least one); `not-requested` wants none.
 *  - `not-named`: `text` (an ID, say) is in no request's path, query or body (any request the player saw; `method` narrows it to that method's).
 *  - `said`: `text` is contained in a line the core sent to main (a `diagnostic`); `count` is the exact number (otherwise at least one).
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { CoreToMain, CoreToUi, MainToCore, UiToCore } from '@improvedbroccoli/protocol';
import { vi } from 'vitest';
import { startCore, type CoreDeps, type LedgerServiceLike } from '../../core-control';
import { startLive, type PrivateFeedHandle } from '../../live-wiring';
import { PrivateFeed, type PrivateFeedOptions } from '../../live/private-feed';
import type { KalshiFeedSide } from '../../kalshi-wiring';
import { FakeControl, FakePort } from './fake-control';
import { makeLedgerService, type ReplayLedgerService } from './ledger-in-thread';
import { testKeys } from './keys';
import { orderKeyFor, ReplayPlayer, type ActLine, type ExpectLine } from './replay-player';
import type { Line } from './sequence-format';

/** The fixed address of both feeds: a loopback `ws` address the feeds' own address rule takes, and nothing listens there (the sockets are the player's). */
export const REPLAY_FEED_URL = 'ws://127.0.0.1:1/trade-api/ws/v2';
/**
 * The private feed's own fixed address (the harness gives the real `PrivateFeed` this one, through `startLive`'s `privateFeed` seam), so the player
 * knows each socket's stream from its address: a public feed with nothing to subscribe to sends no command to tell it by.
 */
export const REPLAY_PRIVATE_FEED_URL = 'ws://127.0.0.1:2/trade-api/ws/v2';

/** The order keys the gateway draws, in order (UUID-shaped, lower case): `KEY-A`, `KEY-B`, ... of the sequences' notes. A sequence that places more than this many orders fails loudly. */
export const ORDER_KEYS: readonly string[] = Array.from({ length: 26 }, (_, i) => `a0a0a0a0-0000-4000-8000-0000000000${(i + 10).toString(16).padStart(2, '0')}`);

/** How long a stop may take on the fake clock before it is called stuck. */
const STOP_MS = 120_000;
/** How long the owner's request for an answer waits on the fake clock (the core answers a ticket request at once or fails). */
const REPLY_WAIT_MS = 120_000;

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Whether `wanted` is contained in `actual`: objects by their wanted keys, arrays element by element (same length), anything else by deep equality of its JSON. */
function contains(actual: unknown, wanted: unknown): boolean {
  if (isObject(wanted)) {
    if (!isObject(actual)) return false;
    return Object.entries(wanted).every(([k, v]) => contains(actual[k], v));
  }
  if (Array.isArray(wanted)) {
    return Array.isArray(actual) && actual.length === wanted.length && wanted.every((v, i) => contains(actual[i], v));
  }
  return JSON.stringify(actual) === JSON.stringify(wanted);
}

function show(v: unknown): string {
  const s = JSON.stringify(v) ?? 'undefined';
  return s.length > 300 ? `${s.slice(0, 300)}...` : s;
}

/** The page's end of the data channel: it also lets a request wait for the core's reply with its `id`, on the fake clock (never through real polling). */
class ReplayPort extends FakePort {
  private readonly waiting = new Set<() => void>();
  override postMessage(message: CoreToUi): void {
    super.postMessage(message);
    for (const w of [...this.waiting]) w();
  }
  /** The core's reply to request `id` (a message with that id that is not a `ticket-state` push), or a rejection after REPLY_WAIT_MS of the fake clock. */
  replyTo(id: number): Promise<CoreToUi> {
    return new Promise<CoreToUi>((resolve, reject) => {
      const find = (): CoreToUi | undefined => this.posted.find((m) => 'id' in m && m.id === id && m.type !== 'ticket-state');
      const now = find();
      if (now) {
        resolve(now);
        return;
      }
      const timer = setTimeout(() => {
        this.waiting.delete(check);
        reject(new Error(`no reply for request ${id} within ${REPLY_WAIT_MS} ms of the fake clock`));
      }, REPLY_WAIT_MS);
      const check = (): void => {
        const m = find();
        if (!m) return;
        clearTimeout(timer);
        this.waiting.delete(check);
        resolve(m);
      };
      this.waiting.add(check);
    });
  }
}

/**
 * Main's end of the control channel. Main saves the order group the core reports (its order-groups file) and says so with `order-group-saved`: the keeper
 * carries a new group on no order until then (the report names the group's `exchangeIndex`, which main saves beside the ID; the replays read it from `control.posted`). That is main's part, not Kalshi's, so it is done here, a tick after the report. Main's other answers
 * (the owner's confirmation, a press's `kill-over` after its groups are reset) are not made: nothing asks them in the start-up, and a sequence that needs one will say so.
 */
class ReplayControl extends FakeControl {
  override postMessage(message: CoreToMain): void {
    super.postMessage(message);
    if (message.type === 'order-group') {
      const id = message.id;
      setTimeout(() => this.deliver({ type: 'order-group-saved', id }), 0);
    }
  }
}

export interface ReplayOptions {
  dir: string;
  lines: Line[];
  /** The subaccount main's `keys` message names (1 to 63): the core trades there. Default: none named (the primary account, 0). */
  subaccount?: number;
  /** The order groups main holds, as `init`'s `groups`. Default: none. */
  groups?: string[];
  /**
   * The exchange indexes the core keeps an order group on (the core's `orderGroupIndexes` seam; Kenning's decision 39). Default `[0]`: one group on index 0, so
   * a sequence that records one create stays as it is. A sequence for more says so (its start-up makes one create for each index, in this order).
   */
  orderGroupIndexes?: readonly number[];
}

export interface ReplayCore {
  readonly player: ReplayPlayer;
  /** Main's end of the control channel: everything the core told main (`posted`). */
  readonly control: FakeControl;
  /** The page's end of the data channel. */
  readonly port: FakePort;
  /** The core's own log lines. */
  readonly logs: string[];
  /** The codes the core ended with, if it asked to exit. */
  readonly exits: number[];
  /** The ledger the core runs on (the real one, in this thread). */
  readonly ledger: LedgerServiceLike;
  /** Performs an act line as the owner would (see the top of this file); the player gives it each `act`. */
  owner(act: ActLine): Promise<unknown>;
  /** Checks an `expect` line (see the top of this file): undefined when it holds, else what is wrong. */
  inspect(e: ExpectLine, results: Map<string, unknown>): Promise<string | undefined>;
  /** A real shutdown, then the ledger closed and the real timers and `fetch` back. Throws when the shutdown did not complete or when the player had any failure or unmatched request by its end (the timers are put back first). Safe to call twice. */
  stop(): Promise<void>;
}

/**
 * Starts the real core against the scripted Kalshi (see the top of this file). If the start fails part-way, what it had installed (the fake
 * timers, the stubbed `fetch`, the ledger) is undone before the error is thrown, so one failed start cannot leak into the next test.
 */
export async function startReplayCore(o: ReplayOptions): Promise<ReplayCore> {
  const undo: Array<() => Promise<unknown>> = [];
  try {
    return await start(o, undo);
  } catch (e) {
    vi.useRealTimers(); // first: the ledger's stop must not wait on a fake clock
    vi.unstubAllGlobals();
    for (const u of undo) await u().catch(() => undefined);
    throw e;
  }
}

async function start(o: ReplayOptions, undo: Array<() => Promise<unknown>>): Promise<ReplayCore> {
  let ledger: ReplayLedgerService | undefined;
  undo.push(() => ledger?.stop(200) ?? Promise.resolve());
  const player = new ReplayPlayer({
    lines: o.lines,
    streamOf: (address) => (address === REPLAY_PRIVATE_FEED_URL ? 'private' : address === REPLAY_FEED_URL ? 'public' : undefined),
    // The ledger's writes go over a real channel and need real turns of the event loop: the player lets it go idle before each line.
    quiesce: () => ledger?.untilIdle() ?? Promise.resolve(),
  });
  vi.useFakeTimers();
  vi.setSystemTime(player.startsAt);
  vi.stubGlobal('fetch', player.fetch);

  const control = new ReplayControl();
  const port = new ReplayPort();
  const logs: string[] = [];
  const exits: number[] = [];
  let stopped = false;
  let drawn = 0;

  const feedSide = async (): Promise<KalshiFeedSide> => ({ feedUrl: () => REPLAY_FEED_URL, registerKey: () => undefined, stop: () => Promise.resolve() });

  const deps: CoreDeps = {
    control,
    parentPid: 4242,
    exit: (code) => void exits.push(code),
    heartbeat: false,
    log: (line) => void logs.push(line),
    pid: 777,
    orderGroupIndexes: o.orderGroupIndexes ?? [0],
    parentProbe: () => undefined, // the parent is there
    parentWatchMs: 60_000,
    // Inert: the catalog (none starts without a storage worker; this one refuses to), the account records, the year-end recorder and the backups.
    startCatalog: () => {
      throw new Error('the replay core has no catalog');
    },
    startAccountRecords: () => ({ start: () => undefined, stop: () => undefined }),
    startYearEnd: () => ({ start: () => undefined, stop: () => undefined }),
    startLedgerBackups: () => ({ start: () => undefined, stop: () => undefined }),
    createPerpsRest: () => ({ client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }), // the perps' reads never answer: nothing off the script
    createMarginFeed: () => ({ setKey: () => undefined, stop: () => undefined, isLive: () => false }) as never, // a real run's core, so no margin feed to Kalshi
    // The perps side (step 5e-2) sends margin orders: the replays are event contracts' and script none, so a real run's core gets a side that does nothing.
    createMarginOrderClient: () => ({}) as never,
    createPerpsReads: () => ({}) as never,
    // The perps cash move (decision 50) sends to Kalshi: a stand-in that sends nothing.
    createPerpsSubaccountTransfer: () => ({ move: async () => ({ kind: 'refused', reason: 'synthetic' }) }),
    createPerpsSide: () => ({
      place: async () => ({ kind: 'refused', reason: 'stopped' }) as never,
      close: async () => ({ kind: 'stopped' }) as never,
      positionsIn: async () => [],
      onFill: () => undefined,
      onOrderUpdate: () => undefined,
      onGroupUpdate: () => undefined,
      onFeedState: () => undefined,
      onSaved: () => undefined,
      onHeldKnown: () => undefined,
      onKeysChanged: () => undefined,
      // Nothing of the app's perps rests here: a press's perps sweep ends at once (decision 52's 143a).
      pressSweep: (onDone: () => void) => onDone(),
      stop: () => undefined,
    }),
    // The real ledger, in this thread, on the core's own file under `dir`.
    startLedger: (l) => {
      mkdirSync(path.dirname(l.file), { recursive: true });
      ledger = makeLedgerService({ file: l.file, environment: 'production', log: l.log });
      return ledger;
    },
    // The real live side: no network address, the player's sockets.
    startLive: (l) =>
      startLive({
        ...l,
        feedSide,
        socketFactory: player.socketFactory,
        // The real private feed, on its own fixed address (see REPLAY_PRIVATE_FEED_URL); everything else in its options is the live module's.
        privateFeed: (po: PrivateFeedOptions): PrivateFeedHandle => new PrivateFeed({ ...po, url: REPLAY_PRIVATE_FEED_URL }),
      }),
    newOrderKey: () => {
      const key = ORDER_KEYS[drawn];
      if (key === undefined) throw new Error('the replay ran out of order keys');
      drawn += 1;
      return key;
    },
  };
  startCore(deps);

  const toCore = (m: MainToCore): void => control.deliver(m);
  toCore({ type: 'init', environment: 'production', dataDir: o.dir, synthetic: false, ...(o.groups === undefined ? {} : { groups: o.groups }) });
  toCore({ type: 'trading-lock', locked: false });
  // A held group is checked once at init, which finds no read key yet (main's keys come after `init`); let that check end before the keys arrive, as it does in a real run.
  if (o.groups !== undefined) for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(0);
  const keys = testKeys();
  toCore({ type: 'keys', read: keys.read, trading: keys.trading, ...(o.subaccount === undefined ? {} : { subaccount: o.subaccount }) });
  control.deliver({ type: 'attach-data-port' }, [port]);
  for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(0);

  let requestId = 0;
  const request = async (message: (id: number) => UiToCore): Promise<CoreToUi> => {
    requestId += 1;
    const id = requestId;
    const reply = port.replyTo(id);
    port.send(message(id));
    const got = await reply;
    if (got.type === 'error') throw new Error(`the core answered an error: ${got.message}`);
    return got;
  };

  /** The order key a name stands for: `{{key:<as>}}`, an act's `as` (its result string, its result's `orderKey`, or the act line's own `orderKey`), else the text itself. */
  const keyOf = (name: string, results: Map<string, unknown>): string => {
    const as = /^\{\{key:([^}]+)\}\}$/.exec(name)?.[1] ?? name;
    return orderKeyFor(as, results, o.lines) ?? name;
  };

  const owner = async (act: ActLine): Promise<unknown> => {
    const ticker = act.ticker ?? (typeof act.intent?.ticker === 'string' ? act.intent.ticker : undefined);
    switch (act.do) {
      case 'place': {
        // The act's `intent.postOnly` is the owner's post-only toggle: it goes on the `ticket-place` message itself, never in the intent, and
        // exactly as written (a sequence can send a malformed one). Without it the message carries none, which the core takes as post-only.
        const { postOnly, ...fields }: Record<string, unknown> = act.intent ?? {};
        const intent = { ...fields, ...(ticker === undefined ? {} : { ticker }) } as unknown as Extract<UiToCore, { type: 'ticket-place' }>['intent'];
        const toggle = postOnly === undefined ? {} : { postOnly: postOnly as boolean };
        const got = await request((id) => ({ type: 'ticket-place', id, intent, ...toggle }));
        return got.type === 'ticket-place-result' ? got.result : got;
      }
      case 'cancel': {
        if (act.orderKey === undefined) throw new Error('a cancel act needs an orderKey');
        const orderKey = act.orderKey;
        const got = await request((id) => ({ type: 'ticket-cancel', id, orderKey }));
        return got.type === 'ticket-cancel-result' ? got.result : got;
      }
      case 'move': {
        // A move (fluffyfiesta's decisions 29 point 1 and 30): the order's key and the intent's fields exactly as the sequence writes them (its YES price and count),
        // so the validator judges what the sequence says: a move written the old way, with a side, is refused, never replayed as a YES price.
        if (act.orderKey === undefined) throw new Error('a move act needs an orderKey');
        const orderKey = act.orderKey;
        const fields: Record<string, unknown> = act.intent ?? {};
        const got = await request((id) => ({ ...fields, type: 'ticket-amend', id, orderKey }) as unknown as Extract<UiToCore, { type: 'ticket-amend' }>);
        return got.type === 'ticket-amend-result' ? got.result : got;
      }
      case 'close': {
        if (ticker === undefined) throw new Error('a close act needs a ticker');
        const got = await request((id) => ({ type: 'ticket-close', id, ticker }));
        return got.type === 'ticket-close-result' ? got.result : got;
      }
      case 'put-back': {
        if (ticker === undefined) throw new Error('a put-back act needs a ticker');
        const got = await request((id) => ({ type: 'ticket-put-back', id, ticker }));
        return got.type === 'ticket-put-back-result' ? got.result : got;
      }
      case 'subscribe': {
        if (ticker === undefined) throw new Error('a subscribe act needs a ticker');
        requestId += 1;
        const id = requestId;
        port.send({ type: 'ticket-subscribe', id, ticker });
        return { subscription: id };
      }
      case 'account': {
        requestId += 1;
        const id = requestId;
        port.send({ type: 'account-subscribe', id });
        return { subscription: id };
      }
      case 'kill':
      case 'kill-over': {
        // A press of the kill switch and its end, as main sends them (decision 43): the press's id, 1 unless the sequence names one.
        toCore({ type: act.do, id: act.id ?? 1 });
        return undefined;
      }
    }
  };

  const requestsOf = (method: string | undefined, wantedPath: string | undefined, body: Json | undefined): number => {
    const withQuery = wantedPath?.includes('?') === true;
    return player.requests.filter((r) => {
      if (method !== undefined && r.method !== method.toUpperCase()) return false;
      if (wantedPath !== undefined && (withQuery ? r.path : r.path.split('?')[0]) !== wantedPath) return false;
      if (body !== undefined) {
        let parsed: unknown;
        try {
          parsed = r.body === undefined ? undefined : JSON.parse(r.body);
        } catch {
          return false;
        }
        if (!contains(parsed, body)) return false;
      }
      return true;
    }).length;
  };

  const inspect = async (e: ExpectLine, results: Map<string, unknown>): Promise<string | undefined> => {
    switch (e.what) {
      case 'result': {
        if (e.of === undefined) return 'a result expectation needs `of`';
        if (!results.has(e.of)) return `no result for ${e.of} yet`;
        const got = results.get(e.of);
        return contains(got, e.match ?? {}) ? undefined : `the result of ${e.of} is ${show(got)}, which does not hold ${show(e.match)}`;
      }
      case 'order': {
        if (e.key === undefined) return 'an order expectation needs `key`';
        if (ledger === undefined) return 'the ledger is not there';
        const key = keyOf(e.key, results);
        const order = await ledger.getOrder(key);
        if (e.state === 'absent') return order === undefined ? undefined : `the ledger holds order ${key} (state ${order.state}), but none was expected`;
        if (order === undefined) return `the ledger holds no order ${key}`;
        if (e.state !== undefined && order.state !== e.state) return `order ${key} is in state ${order.state}, not ${e.state}`;
        return contains(order, e.match ?? {}) ? undefined : `order ${key} is ${show(order)}, which does not hold ${show(e.match)}`;
      }
      case 'fill': {
        if (e.tradeId === undefined) return 'a fill expectation needs `tradeId`';
        if (ledger === undefined) return 'the ledger is not there';
        const fill = await ledger.getFill(e.tradeId);
        if (e.state === 'absent') return fill === undefined ? undefined : `the ledger holds fill ${e.tradeId} (from ${fill.source}), but none was expected`;
        if (fill === undefined) return `the ledger holds no fill ${e.tradeId}`;
        if (e.source !== undefined && fill.source !== e.source) return `fill ${e.tradeId} first came from ${fill.source}, not ${e.source}`;
        return contains(fill.fill, e.match ?? {}) ? undefined : `fill ${e.tradeId} is ${show(fill.fill)}, which does not hold ${show(e.match)}`;
      }
      case 'requested':
      case 'not-requested': {
        const n = requestsOf(e.method, e.path, e.match);
        const what = `${e.method ?? 'any'} ${e.path ?? 'any path'}${e.match === undefined ? '' : ` with ${show(e.match)}`}`;
        if (e.what === 'not-requested') return n === 0 ? undefined : `${what} was requested ${n} time(s), but none was expected`;
        if (e.count !== undefined) return n === e.count ? undefined : `${what} was requested ${n} time(s), not ${e.count}`;
        return n > 0 ? undefined : `${what} was never requested`;
      }
      case 'not-named': {
        if (e.text === undefined || e.text === '') return 'a not-named expectation needs `text`';
        const text = e.text;
        const named = player.requests.filter((r) => (e.method === undefined || r.method === e.method.toUpperCase()) && (r.path.includes(text) || (r.body ?? '').includes(text)));
        const where = e.method === undefined ? 'a request' : `a ${e.method.toUpperCase()} request`;
        return named.length === 0 ? undefined : `"${text}" is named by ${where}, but none was expected: ${named.map((r) => `${r.method} ${r.path}`).join('; ')}`;
      }
      case 'said': {
        if (e.text === undefined) return 'a said expectation needs `text`';
        const text = e.text;
        const said = control.posted.filter((m: CoreToMain) => m.type === 'diagnostic' && m.detail.includes(text)).length;
        if (e.count !== undefined) return said === e.count ? undefined : `the core said "${text}" ${said} time(s) to main, not ${e.count}`;
        return said > 0 ? undefined : `the core never said "${text}" to main`;
      }
    }
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try {
      const before = control.count('shutdown-complete');
      control.deliver({ type: 'shutdown' });
      let waited = 0;
      while (control.count('shutdown-complete') <= before && waited < STOP_MS) {
        await vi.advanceTimersByTimeAsync(100);
        waited += 100;
      }
      if (control.count('shutdown-complete') <= before) throw new Error(`the core's shutdown did not complete within ${STOP_MS} ms of the fake clock`);
      // Nothing may have gone wrong during the shutdown either (a request then, say, that the script has no answer for).
      const problems = [...player.failures, ...player.requests.filter((r) => !r.matched).map((r) => `${r.method} ${r.path} had no scripted answer`)];
      if (problems.length > 0) throw new Error(`the replay went wrong by the end of the shutdown:\n- ${problems.join('\n- ')}`);
    } finally {
      try {
        await ledger?.stop(); // the core's shutdown stopped it; this makes sure the file is closed
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    }
  };

  return { player, control, port, logs, exits, get ledger() { return ledger as LedgerServiceLike; }, owner, inspect, stop };
}
