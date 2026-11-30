/**
 * The mover: covers an order's shortfall on a shard, or tops a shard up to its floor, by moving cash between the exchange shards
 * (Kenning's decision 42; docs/order-entry.md, "As built (shard funding)"). It decides, checks the stops, writes each move to the journal BEFORE
 * the request is sent, sends it through the transfer client, and (for an order) waits for the cash. Guarded: this is the money path.
 *
 * - **Never a path from a move that isn't complete to `moved`.** `forOrder` answers `moved` only when the cash was already there or
 *   when every move it waited on was `complete` and a fresh read of the shard's available cash then showed the need.
 * - **Write-ahead.** Each move is appended `intended` and flushed before `client.move`; an append that fails sends nothing
 *   (`funding-unreadable`). Only an `intended` entry can become `refused` (the amount given back), so a refusal is marked from that state.
 * - **Never resent.** An unknown outcome is followed (looked up) by the watch, never sent again. A move that times out for an order is
 *   not abandoned: the watch goes on. A move Kalshi failed (decision 28) refuses the order waiting on it (`funding-refused`).
 * - **Stops** are asked before the cash is planned, before each move's journal write and, as `mayStillSend`, inside the client's queue
 *   right before the request is signed. The journal's `movesBlocked` (a lost record of the day) is a stop of its own: `journal-blocked`.
 * - **Every move is checked once more before it is journaled:** both ends funded and different (`moveAllowed`), at most `MOVE_MAX_MICRO`,
 *   a whole centicent; an order's moves also not past the order's deadline (past it: `funding-timeout`, nothing written or sent, and a
 *   move already queued is withdrawn). A refusal of any of these is `funding-unreadable` (or `funding-timeout`) with nothing sent.
 * - **A move's cash may not show yet.** The floor never tops a shard up while a move to it is unresolved, or completed since its cash
 *   read began, or completed within `SETTLE_MS`; an order treats a move completed within `SETTLE_MS` as cash to wait for.
 * - **One at a time** through planning and sending, so two orders (or an order and the floor) can't plan the same cash twice: the second
 *   sees the first's `intended` entry as cash on its way and joins it.
 * - **Logging** is fixed phrases (prefix `funding: `): never an amount, a shard, an ID or a key; Kalshi's code only as a plain lowercase word.
 */
import { floorOf, toCenticents, TOP_UP_MIN_MICRO, SETTLE_MS, MOVE_MAX_MICRO, isFundedShard, moveAllowed, type FundingLimits } from './limits';
import type { FundingStore, MoveEntry } from './funding-store';
import type { TransferClient } from './transfer-client';
import type { ShardCash } from './shard-cash';
import type { MoveWatch } from './watch';
import type { FundingRefusal, PlanResult, PlannedTransfer } from './plan';

export type StopReason = 'shutdown' | 'latched' | 'locked' | 'production-off' | 'start-up-check' | 'group-tripped' | 'no-money-key' | 'journal-blocked';

export interface MoverDeps {
  client: Pick<TransferClient, 'move'>;
  store: Pick<FundingStore, 'append' | 'update' | 'get' | 'unresolved' | 'lastCompleteTo' | 'todayMovedMicro' | 'dateFor' | 'movesBlocked'>;
  cash: ShardCash;
  watch: MoveWatch;
  /** plan.ts's `planMoves`, bound to its deps. */
  plan(q: { to: number; shortfallMicro: number; background?: boolean }): Promise<PlanResult>;
  limits: FundingLimits;
  /** Undefined when moves may be made; the reason otherwise. A throw counts as 'latched'. */
  stopped(): StopReason | undefined;
  now(): number;
  monoNow(): number;
  sleep(ms: number): Promise<void>;
  /** A lower-case UUID v4. */
  newId(): string;
  log(line: string): void;
}

export interface Mover {
  /** The order path: covers `needMicro` on `shard` within the order's wait, counted from `startedMono`. */
  forOrder(q: { shard: number; needMicro: number; startedMono: number }): Promise<{ kind: 'moved' } | { kind: 'refused'; reason: FundingRefusal }>;
  /** The floor's top-up of one shard to its floor; resolves once the moves are sent (not complete). */
  topUp(shard: number): Promise<{ kind: 'sent' | 'none' } | { kind: 'refused'; reason: FundingRefusal | StopReason }>;
  /** The sum of `intended` and `accepted` moves to `shard` (cash on its way, not yet in cash(s)). */
  promised(shard: number): Promise<number>;
  /** Whether any move to `shard` is `unknown` (its outcome being looked up). */
  unknownTo(shard: number): Promise<boolean>;
}

/** How long the order waits between two fresh reads of the shard's cash, once its moves are complete. */
const RECHECK_MS = 250;

const STOPS: readonly string[] = ['shutdown', 'latched', 'locked', 'production-off', 'start-up-check', 'group-tripped', 'no-money-key', 'journal-blocked'];
const PLAIN_CODE = /^[a-z][a-z_]{1,40}$/;

type Sent = { ok: true; ids: string[] } | { ok: false; ids: string[]; stop?: StopReason; refusal?: FundingRefusal };

export function createMover(deps: MoverDeps): Mover {
  const log = (text: string): void => {
    try {
      deps.log(`funding: ${text}`);
    } catch {
      // a line that can't be written is lost
    }
  };

  /** The deps' stop, as it is: a throw or an unknown value is a stop. */
  const stopNow = (): StopReason | undefined => {
    try {
      const s = deps.stopped();
      if (s === undefined) return undefined;
      return STOPS.includes(s) ? s : 'latched';
    } catch {
      return 'latched';
    }
  };

  /** The deps' stop, then the journal's: a day whose record was lost (or a journal that can't say) stops every move. */
  const stopReason = async (): Promise<StopReason | undefined> => {
    const s = stopNow();
    if (s !== undefined) return s;
    try {
      return (await deps.store.movesBlocked(await deps.store.dateFor(deps.now()))) === true ? 'journal-blocked' : undefined;
    } catch {
      return 'journal-blocked';
    }
  };

  // One planning-and-sending at a time.
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };

  /** Journals each planned move, flushed, then sends it, one after another; follows what Kalshi accepted or may have accepted. */
  const sendMoves = async (moves: PlannedTransfer[], localDate: string, why: 'order' | 'floor', deadline?: number): Promise<Sent> => {
    const ids: string[] = [];
    const pastDeadline = (): boolean => deadline !== undefined && deps.monoNow() >= deadline;
    for (const m of moves) {
      const stop = await stopReason();
      if (stop !== undefined) return { ok: false, ids, stop };
      if (pastDeadline()) return { ok: false, ids, refusal: 'funding-timeout' };
      let amountCenticents: number;
      try {
        if (!moveAllowed(m.from, m.to) || !Number.isSafeInteger(m.amountMicro) || m.amountMicro > MOVE_MAX_MICRO) throw new RangeError('not allowed');
        amountCenticents = toCenticents(m.amountMicro);
      } catch {
        log('a planned move was not allowed; no move is made');
        return { ok: false, ids, refusal: 'funding-unreadable' };
      }
      const id = deps.newId();
      try {
        await deps.store.append({ clientTransferId: id, from: m.from, to: m.to, amountMicro: m.amountMicro, localDate, requestedAtMs: deps.now(), why });
      } catch {
        log('the journal could not be written; no move is made');
        return { ok: false, ids, refusal: 'funding-unreadable' };
      }
      log('a move was requested');
      let outcome: Awaited<ReturnType<TransferClient['move']>>;
      try {
        outcome = await deps.client.move({ from: m.from, to: m.to, amountCenticents, clientTransferId: id, mayStillSend: () => stopNow() === undefined && !(why === 'order' && pastDeadline()) });
      } catch {
        outcome = { kind: 'unknown' }; // the client never rejects; if it does, the request may have gone out
      }
      if (outcome.kind === 'accepted' || outcome.kind === 'unknown') {
        // The cash left the source (or may have): the views of both shards are stale now.
        invalidateViews(m.from, m.to);
      }
      if (outcome.kind === 'accepted') {
        log('a move was accepted');
        try {
          await deps.store.update(id, { state: 'accepted', transferId: outcome.transferId });
        } catch {
          // The entry stays `intended` (counted); the watch looks the move up by its ID.
          log('the journal could not be written; no move is made');
          safeFollow(id);
          return { ok: false, ids, refusal: 'funding-unknown' };
        }
        safeFollow(id);
        ids.push(id);
        continue;
      }
      if (outcome.kind === 'refused') {
        log(outcome.status === 0 ? 'a move was withdrawn or not sent' : `a move was refused${PLAIN_CODE.test(outcome.code) ? ` (${outcome.code})` : ''}`);
        try {
          await deps.store.update(id, { state: 'refused', code: outcome.code });
        } catch {
          // The entry stays `intended`: counted, never given back without the journal's say.
          log('the journal could not be written; no move is made');
          safeFollow(id); // so the lookup resolves it
        }
        if (outcome.status === 0 && outcome.code === 'withdrawn') {
          const s = stopNow();
          if (s !== undefined) return { ok: false, ids, stop: s };
          return why === 'order' && pastDeadline() ? { ok: false, ids, refusal: 'funding-timeout' } : { ok: false, ids, stop: 'latched' };
        }
        if (outcome.status === 0 && outcome.code === 'no-money-key') return { ok: false, ids, stop: 'no-money-key' };
        return { ok: false, ids, refusal: 'funding-refused' };
      }
      log("a move's outcome is unknown; it is looked up");
      try {
        await deps.store.update(id, { state: 'unknown' });
      } catch {
        // stays `intended`: the watch's lookup covers both
      }
      safeFollow(id);
      return { ok: false, ids, refusal: 'funding-unknown' };
    }
    return { ok: true, ids };
  };

  const invalidateViews = (...shards: number[]): void => {
    for (const s of shards) {
      try {
        deps.cash.invalidate(s);
      } catch {
        // a view that can't be dropped expires on its own
      }
    }
  };

  const safeFollow = (id: string): void => {
    try {
      deps.watch.follow(id);
    } catch {
      // the restart's lookup still resolves the entry
    }
  };

  const pendingTo = (entries: MoveEntry[], shard: number): MoveEntry[] => entries.filter((e) => e.to === shard);
  const sumMicro = (entries: MoveEntry[]): number => entries.reduce((n, e) => n + e.amountMicro, 0);

  const stopRefusal = (): { kind: 'refused'; reason: FundingRefusal } => ({ kind: 'refused', reason: 'funding-off' });

  /** Steps 1 to 6: the cash, what is already on its way, the checks, the plan and the sending. */
  const prepare = async (q: { shard: number; needMicro: number; startedMono: number }): Promise<{ kind: 'moved' } | { kind: 'refused'; reason: FundingRefusal } | { kind: 'wait'; ids: string[] }> => {
    const first = await deps.cash.available(q.shard, { fresh: true });
    if (first.kind !== 'ok') return { kind: 'refused', reason: 'funding-unreadable' };
    if (first.availableMicro >= q.needMicro) return { kind: 'moved' };
    const deadline = q.startedMono + deps.limits.orderWaitMs;
    if (deps.monoNow() >= deadline) return { kind: 'refused', reason: 'funding-timeout' };
    const shortfall = q.needMicro - first.availableMicro;
    const pending = pendingTo(await deps.store.unresolved(), q.shard);
    if (pending.some((e) => e.state === 'unknown')) return { kind: 'refused', reason: 'funding-unknown' };
    const onItsWay = pending.filter((e) => e.state === 'intended' || e.state === 'accepted');
    const joined = onItsWay.map((e) => e.clientTransferId);
    // The checks: a shard that isn't funded, or any stop.
    if (!isFundedShard(q.shard) || (await stopReason()) !== undefined) return stopRefusal();
    // A move to this shard completed a moment ago: its cash may not show in Kalshi's balance yet. Wait for it (the read loop in
    // `forOrder`), never move again for it.
    const lastComplete = await deps.store.lastCompleteTo(q.shard);
    if (lastComplete !== undefined && lastComplete > deps.now() - SETTLE_MS) return { kind: 'wait', ids: joined };
    const uncovered = shortfall - sumMicro(onItsWay);
    if (uncovered <= 0) return { kind: 'wait', ids: joined };
    const plan = await deps.plan({ to: q.shard, shortfallMicro: uncovered });
    if (!plan.ok) return { kind: 'refused', reason: plan.reason };
    if (deps.monoNow() >= deadline) return { kind: 'refused', reason: 'funding-timeout' };
    const sent = await sendMoves(plan.moves, plan.localDate, 'order', deadline);
    if (!sent.ok) {
      return { kind: 'refused', reason: sent.stop !== undefined ? 'funding-off' : (sent.refusal ?? 'funding-unreadable') };
    }
    return { kind: 'wait', ids: [...joined, ...sent.ids] };
  };

  const forOrder: Mover['forOrder'] = async (q) => {
    try {
      if (!Number.isSafeInteger(q?.needMicro) || q.needMicro < 0 || !Number.isFinite(q.startedMono)) return { kind: 'refused', reason: 'funding-unreadable' };
      const got = await exclusive(() => prepare(q));
      if (got.kind !== 'wait') return got;
      const deadline = q.startedMono + deps.limits.orderWaitMs;
      for (const id of got.ids) {
        const settled = await deps.watch.settled(id, deadline);
        if (settled === 'timeout') {
          log('a move is still pending; it is still followed');
          return { kind: 'refused', reason: 'funding-timeout' };
        }
        // Kalshi failed the move (decision 28): it refused it, so the order is refused as Kalshi's refusal of a move is.
        if (settled === 'failed') return { kind: 'refused', reason: 'funding-refused' };
        if (settled !== 'complete') return { kind: 'refused', reason: 'funding-unknown' };
      }
      // Every move is complete: read the shard's cash again until it shows the need, or the wait ends.
      for (;;) {
        const read = await deps.cash.available(q.shard, { fresh: true });
        if (read.kind === 'ok' && read.availableMicro >= q.needMicro) return { kind: 'moved' };
        const left = deadline - deps.monoNow();
        if (left <= 0) return { kind: 'refused', reason: 'funding-short' };
        await deps.sleep(Math.min(RECHECK_MS, left));
      }
    } catch {
      return { kind: 'refused', reason: 'funding-unreadable' };
    }
  };

  const topUpOnce = async (shard: number): Promise<{ kind: 'sent' | 'none' } | { kind: 'refused'; reason: FundingRefusal | StopReason }> => {
    if (!isFundedShard(shard)) return { kind: 'refused', reason: 'funding-off' };
    // None while the caps are lifted (Kenning's decision 61): no top-up then.
    const floor = floorOf(deps.limits, shard);
    if (typeof floor !== 'number' || !Number.isSafeInteger(floor) || floor <= 0) return { kind: 'none' };
    // A move already on its way (or being looked up) to this shard: the floor waits for it, and reads nothing.
    if (pendingTo(await deps.store.unresolved(), shard).length > 0) return { kind: 'none' };
    const readBegan = deps.now();
    const read = await deps.cash.available(shard, { fresh: true, background: true });
    if (read.kind !== 'ok') return { kind: 'refused', reason: 'funding-unreadable' };
    const shortfall = floor - read.availableMicro;
    if (shortfall < TOP_UP_MIN_MICRO) return { kind: 'none' };
    // Look again: a move may have been sent while the read was in flight (the read can't show it), or may have completed since the
    // read began, or too recently for its cash to show. Hold the shard off until a read began after the move's cash could show.
    if (pendingTo(await deps.store.unresolved(), shard).length > 0) return { kind: 'none' };
    const lastComplete = await deps.store.lastCompleteTo(shard);
    if (lastComplete !== undefined && (lastComplete >= readBegan || lastComplete > deps.now() - SETTLE_MS)) return { kind: 'none' };
    const stop = await stopReason();
    if (stop !== undefined) return { kind: 'refused', reason: stop };
    const plan = await deps.plan({ to: shard, shortfallMicro: shortfall, background: true });
    if (!plan.ok) return { kind: 'refused', reason: plan.reason };
    const sent = await sendMoves(plan.moves, plan.localDate, 'floor');
    if (!sent.ok) return { kind: 'refused', reason: sent.stop ?? sent.refusal ?? 'funding-unreadable' };
    return { kind: 'sent' };
  };

  const topUp: Mover['topUp'] = async (shard) => {
    try {
      return await exclusive(() => topUpOnce(shard));
    } catch {
      return { kind: 'refused', reason: 'funding-unreadable' };
    }
  };

  const promised: Mover['promised'] = async (shard) => {
    try {
      const entries = pendingTo(await deps.store.unresolved(), shard);
      return sumMicro(entries.filter((e) => e.state === 'intended' || e.state === 'accepted'));
    } catch {
      return 0;
    }
  };

  const unknownTo: Mover['unknownTo'] = async (shard) => {
    try {
      return pendingTo(await deps.store.unresolved(), shard).some((e) => e.state === 'unknown');
    } catch {
      return true; // can't tell: treat as unresolved
    }
  };

  return { forOrder, topUp, promised, unknownTo };
}
