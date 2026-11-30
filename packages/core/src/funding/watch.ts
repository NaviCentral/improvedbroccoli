/**
 * Following each cash move to its end (docs/order-entry.md, "As built (shard funding)"; design section 8). A move is journalled
 * `intended`, then sent; this watch reads Kalshi until the journal says how it ended:
 *  - an `accepted` move (it has Kalshi's id) is read by its status: every POLL_FAST_MS for POLL_FAST_FOR_MS, every POLL_SLOW_MS for
 *    the next 60 s, then every 15 s, never ending while it is pending. `complete` is written with `completeAtMs`. A not-found for
 *    an id Kalshi gave is not "gone" (reads lag): it is read again 3 times, 1 s apart, and only then is the move `unknown`;
 *    a failed read changes nothing and polling goes on;
 *  - an `intended` or `unknown` move (the request's answer was lost, or the app restarted) is looked up in Kalshi's transfer list by
 *    its client id, every LOOKUP_EVERY_MS: found makes it `accepted` (or `complete` at once if it is), then it is polled; if it is not
 *    found by the end of LOOKUP_WINDOW_MS it is `lost`. Only a look that read the whole list (`complete: true`) counts: the move is
 *    never `lost` on a look that could not read, so the lookup goes on until one whole look finds nothing. Past the window, a lookup
 *    that cannot read the whole list backs off to every 15 s (logged once), and `resolveOnStart` does not wait past the window for it.
 *  - a transfer Kalshi shows `failed` (decision 28: refused after it was requested, its amount back on the source shard), read by its
 *    status or found by the lookup, ends the move `failed`: final, never resent, counted against its day as a lost move is (the owner's
 *    14a), and no longer cash leaving its shard. Like any end, it tells the end's listeners, so the floor looks again (the owner's 15a);
 *  - a transfer Kalshi shows with another amount, source or destination than the journal's entry is reported to `onMismatch` (once per
 *    move) and logged; the watch still follows it.
 *  - a `lost` move is never resent and stays counted (the journal's rule). The watch has no way to send: its client is only
 *    `status` and `findByClientId`. It never checks stops: reads are always allowed.
 *  - the journal change is what ends a move: a `store.update` that rejects leaves the move followed and is tried again on the
 *    next tick (the move is never marked ended in memory first).
 * Log lines are fixed phrases: never an ID, an amount or a shard.
 */
import { LOOKUP_EVERY_MS, LOOKUP_WINDOW_MS, POLL_FAST_FOR_MS, POLL_FAST_MS, POLL_SLOW_MS, STUCK_NOTICE_MS } from './limits';
import type { MoveEntry, FundingStore, MovePatch } from './funding-store';
import type { TransferClient, TransferRecord } from './transfer-client';

export type Settled = 'complete' | 'lost' | 'failed' | 'timeout';

export interface MoveWatchDeps {
  client: Pick<TransferClient, 'status' | 'findByClientId'>;
  store: Pick<FundingStore, 'get' | 'update' | 'unresolved'>;
  /** Wall clock, for `completeAtMs`. */
  now(): number;
  /** Steady clock, for deadlines. */
  monoNow(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
  log(line: string): void;
  /** Called (guarded) when a transfer Kalshi shows has a different amount, source or destination than the journal entry. */
  onMismatch?(entry: MoveEntry): void;
}

export interface MoveWatch {
  /** Follows an entry: `accepted` (with transferId) by its status; `intended` or `unknown` by the lookup. Idempotent per clientTransferId. */
  follow(clientTransferId: string): void;
  /** Resolves 'complete' once the store has the entry `complete`, 'failed' once it is `failed`, 'lost' once it is `lost` or `refused`, or 'timeout' at `deadlineMono` (or when the watch stops). */
  settled(clientTransferId: string, deadlineMono?: number): Promise<Settled>;
  /** At start: follows every unresolved entry; resolves once each is complete, lost, failed or still pending with a known transferId. */
  resolveOnStart(): Promise<void>;
  /** Called with the entry each time one ends (complete, lost or failed). */
  onEnded(fn: (entry: MoveEntry) => void): void;
  /** Entries followed and not ended; and whether any accepted one has been pending longer than STUCK_NOTICE_MS. */
  following(): number;
  stuck(): boolean;
  stop(): void;
}

/** The fixed phrases this file logs. */
export const LOG_COMPLETED = 'funding: a move completed';
/**
 * The start of the line that says how long a completed move took from its request (seconds, one decimal): the production check's
 * measure of Kalshi's transfer latency, which sets the order's wait (Kenning's decision 42 point 5). A duration only: never an amount or an ID.
 */
export const LOG_TOOK = 'funding: a move took';
const DAY_MS = 86_400_000;
/** The latency line for an entry just made complete, or undefined when its times can't give one. */
function tookLine(e: MoveEntry): string | undefined {
  const ms = (e.completeAtMs ?? Number.NaN) - e.requestedAtMs;
  if (!Number.isFinite(ms) || ms < 0 || ms > DAY_MS) return undefined;
  return `${LOG_TOOK} ${(ms / 1000).toFixed(1)} s from its request to complete`;
}
export const LOG_ACCEPTED = 'funding: a move was accepted';
export const LOG_UNKNOWN = "funding: a move's outcome is unknown; it is looked up";
export const LOG_PENDING = 'funding: a move is still pending';
export const LOG_LOST = 'funding: a lost move was not found';
export const LOG_FAILED = 'funding: Kalshi failed a move; its cash stays on its source shard';
export const LOG_WRITE_FAILED = 'funding: the journal could not be updated; it is tried again';
export const LOG_READ_FAILED = 'funding: the journal could not be read; it is tried again';
export const LOG_MISMATCH = 'funding: a transfer on Kalshi differs from the journal; it is still followed';
export const LOG_LOOKUP_SLOW = 'funding: a move could not be looked up in full; it is looked up less often';

/** After a not-found for an accepted id: read again this many times, this far apart, before the move is `unknown`. */
const NOT_FOUND_REREADS = 3;
const NOT_FOUND_REREAD_MS = 1000;
/** Status polling: the slow pace lasts this long after the fast one; then the long pace. */
const POLL_SLOW_FOR_MS = 60_000;
const POLL_LONG_MS = 15_000;
/** A failed journal read or write is tried again after this long (a lookup or status read paces the later tries). */
const RETRY_MS = 1000;

const finalResult = (state: MoveEntry['state']): Settled | undefined =>
  state === 'complete' ? 'complete' : state === 'failed' ? 'failed' : state === 'lost' || state === 'refused' ? 'lost' : undefined;

interface Follow {
  id: string;
  phase: 'loading' | 'status' | 'lookup';
  entry: MoveEntry | undefined;
  timer: unknown;
  ended: boolean;
  followedMono: number;
  /** When the current phase began (its cadence counts from here). */
  phaseMono: number;
  /** Consecutive not-found reads of the status. */
  notFound: number;
  /** The last journal write failed: the entry is read again before the next try. */
  writeFailed: boolean;
  pendingLogged: boolean;
  mismatchReported: boolean;
  slowLogged: boolean;
}

interface Waiter {
  finish(result: Settled): void;
}

export function createMoveWatch(deps: MoveWatchDeps): MoveWatch {
  const follows = new Map<string, Follow>();
  const waiters = new Map<string, Set<Waiter>>();
  const knownWaiters = new Map<string, Array<() => void>>();
  const sleepers = new Set<{ timer: unknown; done: () => void }>();
  const endedHandlers: Array<(entry: MoveEntry) => void> = [];
  let stopped = false;

  /** Logging never changes what the watch does (a throwing log must not leave a move unended). */
  const log = (line: string): void => {
    try {
      deps.log(line);
    } catch {
      // a line that can't be written is lost
    }
  };
  /** A transfer Kalshi shows that is not the entry's amount, source and destination: told once, still followed. */
  const checkTransfer = (f: Follow, t: TransferRecord): void => {
    const e = f.entry;
    if (f.mismatchReported || e === undefined) return;
    if (t.amountMicro === e.amountMicro && t.sourceShard === e.from && t.destinationShard === e.to) return;
    f.mismatchReported = true;
    log(LOG_MISMATCH);
    try {
      deps.onMismatch?.({ ...e });
    } catch {
      // a listener's failure never changes the journal or the watch
    }
  };

  const resolveWaiters = (id: string, result: Settled): void => {
    for (const w of [...(waiters.get(id) ?? [])]) w.finish(result);
  };
  const markKnown = (id: string): void => {
    const list = knownWaiters.get(id);
    knownWaiters.delete(id);
    for (const fn of list ?? []) fn();
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopped) return resolve();
      const s = {
        timer: undefined as unknown,
        done: () => {
          sleepers.delete(s);
          resolve();
        },
      };
      sleepers.add(s);
      s.timer = deps.setTimer(s.done, ms);
    });

  const schedule = (f: Follow, ms: number): void => {
    if (stopped || f.ended) return;
    if (f.timer !== undefined) deps.clearTimer(f.timer);
    f.timer = deps.setTimer(() => {
      f.timer = undefined;
      void run(f);
    }, ms);
  };

  /** The entry is over in the journal: forget it, tell the waiters; `ours` also tells the end's listeners. */
  const finish = (f: Follow, entry: MoveEntry, ours: boolean): void => {
    const result = finalResult(entry.state);
    if (result === undefined) return;
    f.ended = true;
    f.entry = entry;
    if (f.timer !== undefined) deps.clearTimer(f.timer);
    f.timer = undefined;
    if (follows.get(f.id) === f) follows.delete(f.id);
    resolveWaiters(f.id, result);
    markKnown(f.id);
    if (!ours) return;
    for (const fn of [...endedHandlers]) {
      try {
        fn({ ...entry });
      } catch {
        // a listener's failure never changes the journal or the watch
      }
    }
  };

  /** Writes a change; the entry afterwards, or undefined when it could not be written (tried again at the next tick). */
  const commit = async (f: Follow, patch: MovePatch): Promise<MoveEntry | undefined> => {
    try {
      const entry = await deps.store.update(f.id, patch);
      f.writeFailed = false;
      f.entry = entry;
      return entry;
    } catch {
      f.writeFailed = true;
      log(LOG_WRITE_FAILED);
      return undefined;
    }
  };

  const enterStatus = (f: Follow): void => {
    f.phase = 'status';
    f.phaseMono = deps.monoNow();
    f.notFound = 0;
    markKnown(f.id);
    schedule(f, POLL_FAST_MS);
  };

  const enterLookup = (f: Follow): void => {
    f.phase = 'lookup';
    f.phaseMono = deps.monoNow();
    f.notFound = 0;
    log(LOG_UNKNOWN);
    schedule(f, 0);
  };

  const statusDelay = (f: Follow): number => {
    const elapsed = deps.monoNow() - f.phaseMono;
    if (elapsed < POLL_FAST_FOR_MS) return POLL_FAST_MS;
    if (elapsed < POLL_FAST_FOR_MS + POLL_SLOW_FOR_MS) return POLL_SLOW_MS;
    return POLL_LONG_MS;
  };

  /** Kalshi showed the move's transfer `failed`: the journal says so, and the move ends (decision 28). */
  const endFailed = async (f: Follow, patch: { transferId?: string }): Promise<number> => {
    const entry = await commit(f, { state: 'failed', ...patch });
    if (entry === undefined) return RETRY_MS;
    if (stopped) return 0;
    log(LOG_FAILED);
    finish(f, entry, true);
    return 0;
  };

  /** One status read; the delay before the next tick. */
  const statusStep = async (f: Follow): Promise<number> => {
    const transferId = f.entry?.transferId;
    if (f.entry === undefined || transferId === undefined) {
      enterLookup(f);
      return 0;
    }
    const read = await deps.client.status(transferId);
    if (stopped || f.ended) return 0;
    if (read.kind === 'complete') {
      checkTransfer(f, read.transfer);
      const entry = await commit(f, { state: 'complete', completeAtMs: deps.now() });
      if (entry === undefined) return RETRY_MS;
      if (stopped) return 0;
      log(LOG_COMPLETED);
      const took = tookLine(entry);
      if (took !== undefined) log(took);
      finish(f, entry, true);
      return 0;
    }
    if (read.kind === 'failed') {
      checkTransfer(f, read.transfer);
      return endFailed(f, {});
    }
    if (read.kind === 'pending') {
      checkTransfer(f, read.transfer);
      f.notFound = 0;
      return statusDelay(f);
    }
    if (read.kind === 'not-found') {
      f.notFound += 1;
      if (f.notFound <= NOT_FOUND_REREADS) return NOT_FOUND_REREAD_MS;
      const entry = await commit(f, { state: 'unknown' });
      if (entry === undefined) return RETRY_MS;
      if (stopped) return 0;
      enterLookup(f);
      return 0;
    }
    return statusDelay(f); // failed-read: nothing learnt; keep polling
  };

  /** One lookup in Kalshi's list; the delay before the next tick. */
  const lookupStep = async (f: Follow): Promise<number> => {
    const read = await deps.client.findByClientId(f.id);
    if (stopped || f.ended) return 0;
    if (read.kind === 'found') {
      const transferId = read.transfer.transferId;
      checkTransfer(f, read.transfer);
      if (read.transfer.status === 'failed') return endFailed(f, { transferId });
      if (read.transfer.status === 'complete') {
        const entry = await commit(f, { state: 'complete', transferId, completeAtMs: deps.now() });
        if (entry === undefined) return RETRY_MS;
        if (stopped) return 0;
        log(LOG_COMPLETED);
        const took = tookLine(entry);
        if (took !== undefined) log(took);
        finish(f, entry, true);
        return 0;
      }
      const entry = await commit(f, { state: 'accepted', transferId });
      if (entry === undefined) return RETRY_MS;
      if (stopped) return 0;
      log(LOG_ACCEPTED);
      enterStatus(f);
      return POLL_FAST_MS;
    }
    // Only a look that read the whole list and found nothing counts; it ends the lookup once the window is over.
    if (read.kind === 'not-found' && read.complete && deps.monoNow() - f.phaseMono >= LOOKUP_WINDOW_MS) {
      const entry = await commit(f, { state: 'lost' });
      if (entry === undefined) return RETRY_MS;
      if (stopped) return 0;
      log(LOG_LOST);
      finish(f, entry, true);
      return 0;
    }
    // Past the window, a look that could not read the whole list is tried less often (a fixed-phrase log, once).
    if (deps.monoNow() - f.phaseMono >= LOOKUP_WINDOW_MS) {
      if (!f.slowLogged) {
        f.slowLogged = true;
        log(LOG_LOOKUP_SLOW);
      }
      return POLL_LONG_MS;
    }
    return LOOKUP_EVERY_MS;
  };

  const run = async (f: Follow): Promise<void> => {
    if (stopped || f.ended) return;
    let next = RETRY_MS;
    try {
      if (f.writeFailed) {
        // The journal may have been changed by someone else in the meantime (a final entry can't be written again).
        const now = await deps.store.get(f.id);
        if (stopped || f.ended) return;
        if (now !== undefined && finalResult(now.state) !== undefined) {
          finish(f, now, false);
          return;
        }
        if (now !== undefined) f.entry = now;
      }
      next = f.phase === 'status' ? await statusStep(f) : await lookupStep(f);
    } catch {
      next = RETRY_MS;
    }
    if (stopped || f.ended) return;
    // A step that entered a phase has already scheduled its first tick.
    if (f.timer === undefined) schedule(f, next);
    if (!f.pendingLogged && f.entry?.state === 'accepted' && pendingMs(f) > STUCK_NOTICE_MS) {
      f.pendingLogged = true;
      log(LOG_PENDING);
    }
  };

  const load = async (f: Follow): Promise<void> => {
    let entry: MoveEntry | undefined;
    try {
      entry = await deps.store.get(f.id);
    } catch {
      if (stopped || f.ended) return;
      log(LOG_READ_FAILED);
      f.timer = deps.setTimer(() => {
        f.timer = undefined;
        void load(f);
      }, RETRY_MS);
      return;
    }
    if (stopped || f.ended) return;
    if (entry === undefined) {
      follows.delete(f.id); // nothing in the journal to follow
      f.ended = true;
      markKnown(f.id); // whoever waits for it to be known is not kept waiting
      return;
    }
    f.entry = entry;
    if (finalResult(entry.state) !== undefined) {
      finish(f, entry, false);
    } else if (entry.state === 'accepted' && entry.transferId !== undefined) {
      enterStatus(f);
    } else {
      enterLookup(f);
    }
  };

  const pendingMs = (f: Follow): number => {
    const sinceMono = deps.monoNow() - f.followedMono;
    const sinceWall = f.entry === undefined ? 0 : deps.now() - f.entry.requestedAtMs;
    return Math.max(sinceMono, sinceWall);
  };

  const watch: MoveWatch = {
    follow(clientTransferId) {
      if (stopped || follows.has(clientTransferId)) return;
      const f: Follow = {
        id: clientTransferId,
        phase: 'loading',
        entry: undefined,
        timer: undefined,
        ended: false,
        followedMono: deps.monoNow(),
        phaseMono: deps.monoNow(),
        notFound: 0,
        writeFailed: false,
        pendingLogged: false,
        mismatchReported: false,
        slowLogged: false,
      };
      follows.set(clientTransferId, f);
      void load(f);
    },

    settled(clientTransferId, deadlineMono) {
      return new Promise<Settled>((resolve) => {
        if (stopped) return resolve('timeout');
        let done = false;
        let timer: unknown;
        const w: Waiter = {
          finish(result) {
            if (done) return;
            done = true;
            if (timer !== undefined) deps.clearTimer(timer);
            const set = waiters.get(clientTransferId);
            set?.delete(w);
            if (set?.size === 0) waiters.delete(clientTransferId);
            resolve(result);
          },
        };
        let set = waiters.get(clientTransferId);
        if (!set) waiters.set(clientTransferId, (set = new Set()));
        set.add(w);
        const left = deadlineMono === undefined ? undefined : deadlineMono - deps.monoNow();
        if (left !== undefined && left > 0) timer = deps.setTimer(() => w.finish('timeout'), left);
        // The journal may already say how it ended (a past deadline still looks once).
        deps.store.get(clientTransferId).then(
          (entry) => {
            const result = entry === undefined ? undefined : finalResult(entry.state);
            if (result !== undefined) w.finish(result);
            else if (left !== undefined && left <= 0) w.finish('timeout');
          },
          () => {
            if (left !== undefined && left <= 0) w.finish('timeout');
          },
        );
      });
    },

    async resolveOnStart() {
      let entries: MoveEntry[] | undefined;
      while (entries === undefined) {
        if (stopped) return;
        try {
          entries = await deps.store.unresolved();
        } catch {
          log(LOG_READ_FAILED);
          await sleep(RETRY_MS);
        }
      }
      const each: Array<Promise<unknown>> = [];
      for (const e of entries) {
        // An accepted move with Kalshi's id is pending with a known id: nothing more to wait for.
        if (e.state === 'accepted' && e.transferId !== undefined) {
          watch.follow(e.clientTransferId);
          continue;
        }
        const known = new Promise<void>((resolve) => {
          const list = knownWaiters.get(e.clientTransferId) ?? [];
          list.push(resolve);
          knownWaiters.set(e.clientTransferId, list);
        });
        watch.follow(e.clientTransferId);
        // Past the lookup window it is not waited for (a lookup that can't read the whole list goes on in the background).
        each.push(Promise.race([known, watch.settled(e.clientTransferId, deps.monoNow() + LOOKUP_WINDOW_MS)]));
      }
      await Promise.all(each);
    },

    onEnded(fn) {
      endedHandlers.push(fn);
    },

    following() {
      let n = 0;
      for (const f of follows.values()) if (!f.ended) n += 1;
      return n;
    },

    stuck() {
      for (const f of follows.values()) {
        if (!f.ended && f.entry?.state === 'accepted' && pendingMs(f) > STUCK_NOTICE_MS) return true;
      }
      return false;
    },

    stop() {
      if (stopped) return;
      stopped = true;
      for (const f of follows.values()) {
        if (f.timer !== undefined) deps.clearTimer(f.timer);
        f.timer = undefined;
      }
      for (const s of [...sleepers]) {
        deps.clearTimer(s.timer);
        s.done();
      }
      // Whoever waits is told "timeout": the move is not abandoned, the watch is.
      for (const set of [...waiters.values()]) for (const w of [...set]) w.finish('timeout');
      for (const id of [...knownWaiters.keys()]) markKnown(id);
    },
  };
  return watch;
}
