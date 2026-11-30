import { describe, expect, it } from 'vitest';
import { createMover, type MoverDeps, type StopReason } from './mover';
import type { MoveEntry, MovePatch, NewMoveEntry } from './funding-store';
import type { MoveOutcome } from './transfer-client';
import type { CashRead } from './shard-cash';
import type { PlanResult } from './plan';
import type { Settled } from './watch';
import { FLOOR_MICRO, ORDER_WAIT_MS, SETTLE_MS } from './limits';

const ok = (availableMicro: number): CashRead => ({ kind: 'ok', cashMicro: availableMicro, holdsMicro: 0, availableMicro, readAtMs: 0 });
const DATE = '2026-11-23';

function setup(o: {
  /** Fresh reads of available cash, per shard, in order; the last repeats. */
  cash?: Record<number, CashRead[]>;
  /** The caps are lifted: the floors are none (Kenning's decision 61). */
  lifted?: boolean;
  plan?: PlanResult | (() => PlanResult);
  moves?: MoveOutcome[];
  stops?: (call: number) => StopReason | undefined;
  settled?: (id: string, call: number) => Settled;
  blocked?: boolean;
  appendFails?: boolean;
  seed?: MoveEntry[];
  /** Patch states whose journal write fails. */
  updateFails?: Array<MovePatch['state']>;
  /** movesBlocked rejects (the journal can't say). */
  blockedThrows?: boolean;
  /** Runs inside each cash read (a move completing, the clock passing, while the read is in flight). */
  onRead?: (shard: number, n: number, ctl: { entries: MoveEntry[]; advanceNow(ms: number): void }) => void;
  /** Runs inside each journal append. */
  onAppend?: () => void;
} = {}) {
  const events: string[] = [];
  const readOpts: Array<{ shard: number; fresh?: boolean; background?: boolean }> = [];
  const invalidated: Array<number | undefined> = [];
  let nowMs = 1_700_000_000_000;
  const entries: MoveEntry[] = [...(o.seed ?? [])];
  const logs: string[] = [];
  const followed: string[] = [];
  const planAsked: Array<{ to: number; shortfallMicro: number }> = [];
  const sent: Array<{ from: number; to: number; amountCenticents: number; id: string }> = [];
  const reads: Record<number, number> = {};
  let mono = 1000;
  let stopCalls = 0;
  let idN = 0;
  let settledCalls = 0;
  const moves = [...(o.moves ?? [])];
  let mayStillSend: (() => boolean) | undefined;

  const deps: MoverDeps = {
    client: {
      async move(r) {
        events.push('move');
        mayStillSend = r.mayStillSend;
        if (!r.mayStillSend()) return { kind: 'refused', status: 0, code: 'withdrawn' };
        sent.push({ from: r.from, to: r.to, amountCenticents: r.amountCenticents, id: r.clientTransferId });
        return moves.shift() ?? { kind: 'accepted', transferId: `t-${r.clientTransferId}` };
      },
    },
    store: {
      async append(input: NewMoveEntry) {
        events.push('append');
        if (o.appendFails) throw new Error('disk');
        o.onAppend?.();
        const e = { ...input, state: input.state ?? 'intended' } as MoveEntry;
        entries.push(e);
        return { ...e };
      },
      async update(id: string, patch: MovePatch) {
        const e = entries.find((x) => x.clientTransferId === id);
        if (!e) throw new Error('no such');
        if (patch.state === 'refused' && e.state !== 'intended') throw new Error('only unsent');
        if (o.updateFails?.includes(patch.state)) throw new Error('disk');
        events.push(`update:${patch.state}`);
        Object.assign(e, patch);
        return { ...e };
      },
      async get(id: string) {
        return entries.find((x) => x.clientTransferId === id);
      },
      async unresolved() {
        return entries.filter((e) => ['intended', 'accepted', 'unknown'].includes(e.state)).map((e) => ({ ...e }));
      },
      async todayMovedMicro() {
        return 0;
      },
      async dateFor() {
        return DATE;
      },
      async lastCompleteTo(shard: number) {
        const times = entries.filter((e) => e.state === 'complete' && e.to === shard && e.completeAtMs !== undefined).map((e) => e.completeAtMs!);
        return times.length > 0 ? Math.max(...times) : undefined;
      },
      async movesBlocked() {
        if (o.blockedThrows) throw new Error('journal');
        return o.blocked === true;
      },
    },
    cash: {
      async available(shard, opts) {
        const list = o.cash?.[shard] ?? [{ kind: 'unreadable' } as CashRead];
        const i = Math.min(reads[shard] ?? 0, list.length - 1);
        reads[shard] = (reads[shard] ?? 0) + 1;
        events.push(`read:${shard}`);
        readOpts.push({ shard, fresh: opts?.fresh, ...(opts?.background !== undefined ? { background: opts.background } : {}) });
        o.onRead?.(shard, reads[shard]!, { entries, advanceNow: (ms) => (nowMs += ms) });
        return list[i]!;
      },
      invalidate(shard) {
        invalidated.push(shard);
      },
    },
    watch: {
      follow: (id) => {
        followed.push(id);
        events.push('follow');
      },
      async settled(id) {
        settledCalls += 1;
        events.push('settled');
        return o.settled ? o.settled(id, settledCalls) : 'complete';
      },
      async resolveOnStart() {},
      onEnded() {},
      following: () => 0,
      stuck: () => false,
      stop() {},
    },
    async plan(q) {
      planAsked.push(q);
      events.push('plan');
      const p = o.plan ?? { ok: true as const, moves: [{ from: 0, to: q.to, amountMicro: Math.ceil(q.shortfallMicro / 100) * 100 }], localDate: DATE };
      return typeof p === 'function' ? p() : p;
    },
    limits: { floorMicro: FLOOR_MICRO, orderWaitMs: ORDER_WAIT_MS, ...(o.lifted ? { capsLifted: () => true } : {}) },
    stopped: () => {
      stopCalls += 1;
      return o.stops?.(stopCalls);
    },
    now: () => nowMs,
    monoNow: () => mono,
    async sleep(ms) {
      mono += ms;
    },
    newId: () => `id-${(idN += 1)}`,
    log: (l) => logs.push(l),
  };
  return {
    mover: createMover(deps), deps, events, entries, logs, followed, planAsked, sent, readOpts, invalidated,
    advance: (ms: number) => (mono += ms), mayStill: () => mayStillSend, stopCalls: () => stopCalls, nowMs: () => nowMs,
  };
}

const NOW = 1_700_000_000_000;
const completeTo = (to: number, completeAtMs: number, id = 'c1'): MoveEntry => ({
  clientTransferId: id, from: 0, to, amountMicro: 4_000_000, localDate: DATE, requestedAtMs: 1, why: 'floor', state: 'complete', completeAtMs,
});

const order = (shard = 2, needMicro = 5_000_000) => ({ shard, needMicro, startedMono: 1000 });

describe('forOrder: the cash is there', () => {
  it('moves with no plan and no move when the shard already has the need', async () => {
    const t = setup({ cash: { 2: [ok(5_000_000)] } });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'moved' });
    expect(t.planAsked).toEqual([]);
    expect(t.sent).toEqual([]);
  });
  it('refuses funding-unreadable when the cash cannot be read', async () => {
    const t = setup({ cash: { 2: [{ kind: 'unreadable' }] } });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(t.sent).toEqual([]);
  });
});

describe('forOrder: a shortfall', () => {
  it('plans exactly the uncovered shortfall, journals intended before the move, sends centicents, waits and moves', async () => {
    const t = setup({ cash: { 2: [ok(1_000_000), ok(1_000_000), ok(5_000_000)] } });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'moved' });
    expect(t.planAsked).toEqual([{ to: 2, shortfallMicro: 4_000_000 }]);
    expect(t.events.indexOf('append')).toBeGreaterThan(-1);
    expect(t.events.indexOf('append')).toBeLessThan(t.events.indexOf('move'));
    expect(t.sent).toEqual([{ from: 0, to: 2, amountCenticents: 40_000, id: 'id-1' }]);
    expect(t.entries[0]).toMatchObject({ state: 'accepted', transferId: 't-id-1', why: 'order', localDate: DATE, amountMicro: 4_000_000 });
    expect(t.followed).toEqual(['id-1']);
    expect(t.events.indexOf('follow')).toBeLessThan(t.events.indexOf('settled'));
  });

  it('sends nothing and refuses funding-unreadable when the journal cannot be written', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, appendFails: true });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(t.events).not.toContain('move');
  });

  it('sends the plan sources and split moves one after another, all before the wait', async () => {
    const t = setup({
      cash: { 2: [ok(0), ok(0), ok(60_000_000)] },
      plan: {
        ok: true,
        localDate: DATE,
        moves: [
          { from: 0, to: 2, amountMicro: 25_000_000 },
          { from: 0, to: 2, amountMicro: 25_000_000 },
          { from: 3, to: 2, amountMicro: 10_000_000 },
        ],
      },
    });
    expect(await t.mover.forOrder(order(2, 60_000_000))).toEqual({ kind: 'moved' });
    expect(t.sent.map((s) => [s.from, s.amountCenticents])).toEqual([[0, 250_000], [0, 250_000], [3, 100_000]]);
    const firstWait = t.events.indexOf('settled');
    expect(t.events.lastIndexOf('move')).toBeLessThan(firstWait);
    // each move was journaled before it was sent
    expect(t.events.filter((e) => e === 'append' || e === 'move')).toEqual(['append', 'move', 'append', 'move', 'append', 'move']);
    expect(t.events.filter((e) => e === 'settled')).toHaveLength(3);
  });

  it('passes the plan\'s refusal on and sends nothing', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, plan: { ok: false, reason: 'funding-limit' } });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-limit' });
    expect(t.events).not.toContain('append');
  });

  it('stops sending the rest when one move is refused, and keeps the first one followed', async () => {
    const t = setup({
      cash: { 2: [ok(0)] },
      plan: { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 25_000_000 }, { from: 0, to: 2, amountMicro: 5_000_000 }] },
      moves: [{ kind: 'accepted', transferId: 't1' }, { kind: 'refused', status: 400, code: 'invalid_parameters' }],
    });
    expect(await t.mover.forOrder(order(2, 30_000_000))).toEqual({ kind: 'refused', reason: 'funding-refused' });
    expect(t.entries.map((e) => e.state)).toEqual(['accepted', 'refused']);
    expect(t.entries[1]!.code).toBe('invalid_parameters');
    expect(t.followed).toEqual(['id-1']);
  });

  it('marks a Kalshi refusal refused while it is still intended and refuses funding-refused', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'refused', status: 400, code: 'insufficient_balance' }] });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-refused' });
    expect(t.entries[0]).toMatchObject({ state: 'refused', code: 'insufficient_balance' });
    expect(t.followed).toEqual([]);
  });

  it('marks an unknown outcome unknown, follows it, never resends, and refuses funding-unknown', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'unknown' }] });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(t.entries[0]!.state).toBe('unknown');
    expect(t.followed).toEqual(['id-1']);
    expect(t.sent.length + t.events.filter((e) => e === 'move').length).toBeLessThanOrEqual(2);
    expect(t.events.filter((e) => e === 'move')).toHaveLength(1);
  });
});

describe('forOrder: pending moves are joined', () => {
  const pending = (state: MoveEntry['state'], to = 2, amountMicro = 4_000_000): MoveEntry => ({
    clientTransferId: 'p1', from: 0, to, amountMicro, localDate: DATE, requestedAtMs: 1, why: 'floor', state,
  });
  it.each(['intended', 'accepted'] as const)('joins a %s move that covers the shortfall: no plan, no new move, waits on it', async (state) => {
    const t = setup({ cash: { 2: [ok(1_000_000), ok(5_000_000)] }, seed: [pending(state, 2, 4_000_000)] });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'moved' });
    expect(t.planAsked).toEqual([]);
    expect(t.events).not.toContain('move');
    expect(t.events).toContain('settled');
    expect(t.followed).toEqual([]);
  });
  it('plans only the part a pending move does not cover, and waits on both', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(5_000_000)] }, seed: [pending('accepted', 2, 3_000_000)] });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'moved' });
    expect(t.planAsked).toEqual([{ to: 2, shortfallMicro: 2_000_000 }]);
    expect(t.events.filter((e) => e === 'settled')).toHaveLength(2);
  });
  it('ignores a pending move to another shard', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(5_000_000)] }, seed: [pending('accepted', 3, 9_000_000)] });
    await t.mover.forOrder(order(2, 5_000_000));
    expect(t.planAsked).toEqual([{ to: 2, shortfallMicro: 5_000_000 }]);
  });
  it('refuses funding-unknown for an unknown move to the shard, with no move', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, seed: [pending('unknown')] });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(t.events).not.toContain('move');
  });
});

describe('forOrder: stops', () => {
  it.each(['shutdown', 'latched', 'locked', 'production-off', 'start-up-check', 'group-tripped', 'no-money-key'] as const)('a %s stop at the first ask is funding-off with no plan and no move', async (reason) => {
    const t = setup({ cash: { 2: [ok(0)] }, stops: () => reason });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.events).not.toContain('plan');
    expect(t.events).not.toContain('move');
  });
  it('a stop that appears before the journal write sends nothing and writes nothing', async () => {
    // asks: 1 at the decision, 2 before the first append
    const t = setup({ cash: { 2: [ok(0)] }, stops: (n) => (n >= 2 ? 'latched' : undefined) });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.events).not.toContain('append');
    expect(t.events).not.toContain('move');
  });
  it('a stop that appears while the move is queued withdraws it: refused while intended, nothing sent', async () => {
    // asks: 1 decision, 2 before append, 3 is mayStillSend inside the client
    const t = setup({ cash: { 2: [ok(0)] }, stops: (n) => (n >= 3 ? 'locked' : undefined) });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.entries[0]).toMatchObject({ state: 'refused', code: 'withdrawn' });
    expect(t.sent).toEqual([]);
    expect(t.followed).toEqual([]);
  });
  it('mayStillSend answers exactly whether no stop stands', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(5_000_000)] } });
    await t.mover.forOrder(order());
    expect(t.mayStill()!()).toBe(true);
    const u = setup({ cash: { 2: [ok(0)] }, stops: (n) => (n >= 3 ? 'latched' : undefined) });
    await u.mover.forOrder(order());
    expect(u.mayStill()!()).toBe(false);
  });
  it('a stopped() that throws is a stop', async () => {
    const t = setup({ cash: { 2: [ok(0)] } });
    const mover = (await import('./mover')).createMover({ ...t.deps, stopped: () => { throw new Error('x'); } });
    expect(await mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.events).not.toContain('move');
  });
  it('a blocked journal is a stop: funding-off, no move', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, blocked: true });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.events).not.toContain('append');
    expect(t.events).not.toContain('move');
  });
  it('a shard that is not funded is funding-off', async () => {
    const t = setup({ cash: { 1: [ok(0)] } });
    expect(await t.mover.forOrder(order(1))).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.events).not.toContain('move');
  });
});

describe('forOrder: the wait', () => {
  it('re-reads the cash fresh until it shows the need', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(0), ok(1_000_000), ok(5_000_000)] } });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'moved' });
    expect(t.events.filter((e) => e === 'read:2')).toHaveLength(4);
  });
  it('is funding-short when the cash never shows by the deadline, never moved', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(100)] } });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'refused', reason: 'funding-short' });
  });
  it('is funding-timeout when a move is still pending at the deadline, and the watch goes on (nothing abandoned)', async () => {
    let askedDeadline: unknown;
    const t = setup({ cash: { 2: [ok(0)] }, settled: () => 'timeout' });
    const spy = t.deps.watch.settled;
    t.deps.watch.settled = async (id, d) => {
      askedDeadline = d;
      return spy(id, d);
    };
    const mover = (await import('./mover')).createMover(t.deps);
    expect(await mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-timeout' });
    expect(askedDeadline).toBe(1000 + ORDER_WAIT_MS);
    expect(t.entries[0]!.state).toBe('accepted'); // not refused, not abandoned
    expect(t.followed).toEqual(['id-1']);
  });
  it('is funding-unknown when a move is lost', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, settled: () => 'lost' });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unknown' });
  });
  it('is funding-refused when Kalshi failed the move (decision 28), even if the cash then shows', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(9_000_000)] }, settled: () => 'failed' });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-refused' });
  });
  it('never answers moved when any move is not complete (no path from pending to moved)', async () => {
    for (const s of ['timeout', 'lost', 'failed'] as const) {
      const t = setup({ cash: { 2: [ok(0), ok(9_000_000)] }, settled: () => s });
      expect((await t.mover.forOrder(order())).kind).toBe('refused');
    }
    // and with two moves, the first complete and the second not
    const t = setup({
      cash: { 2: [ok(0), ok(9_000_000)] },
      plan: { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 1_000_000 }, { from: 3, to: 2, amountMicro: 1_000_000 }] },
      settled: (_id, n) => (n === 1 ? 'complete' : 'timeout'),
    });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-timeout' });
  });
  it('counts the deadline from the order\'s start for all its moves: refuses at once when it has passed', async () => {
    const t = setup({ cash: { 2: [ok(0)] } });
    t.advance(ORDER_WAIT_MS + 1);
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-timeout' });
    expect(t.events).not.toContain('move');
  });
  it('gives every move of one order the same deadline', async () => {
    const deadlines: unknown[] = [];
    const t = setup({
      cash: { 2: [ok(0), ok(9_000_000)] },
      plan: { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 1_000_000 }, { from: 3, to: 2, amountMicro: 1_000_000 }] },
    });
    t.deps.watch.settled = async (_id, d) => {
      deadlines.push(d);
      return 'complete';
    };
    await (await import('./mover')).createMover(t.deps).forOrder(order());
    expect(deadlines).toEqual([1000 + ORDER_WAIT_MS, 1000 + ORDER_WAIT_MS]);
  });
});

describe('topUp', () => {
  it('does nothing while the caps are lifted: the floors are none then (Kenning\'s decision 61)', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, lifted: true });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'none' });
    expect(t.events).not.toContain('plan');
  });
  it('does nothing for a shard with no floor', async () => {
    const t = setup({ cash: { 0: [ok(0)] } });
    expect(await t.mover.topUp(0)).toEqual({ kind: 'none' });
  });
  it('does nothing when the shard is under its floor by less than $1', async () => {
    const t = setup({ cash: { 2: [ok(9_500_000)] } });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'none' });
    expect(t.events).not.toContain('plan');
  });
  it.each(['intended', 'accepted', 'unknown'] as const)('does nothing while a %s move to the shard exists', async (state) => {
    const seed: MoveEntry = { clientTransferId: 'p1', from: 0, to: 2, amountMicro: 1_000_000, localDate: DATE, requestedAtMs: 1, why: 'floor', state };
    const t = setup({ cash: { 2: [ok(0)] }, seed: [seed] });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'none' });
    expect(t.events).not.toContain('move');
  });
  it('sends the move with why floor, in centicents, without waiting', async () => {
    const t = setup({ cash: { 2: [ok(8_000_000)] } });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'sent' });
    expect(t.planAsked).toEqual([{ to: 2, shortfallMicro: 2_000_000, background: true }]);
    expect(t.sent).toEqual([{ from: 0, to: 2, amountCenticents: 20_000, id: 'id-1' }]);
    expect(t.entries[0]).toMatchObject({ why: 'floor', state: 'accepted' });
    expect(t.events).not.toContain('settled');
    expect(t.followed).toEqual(['id-1']);
  });
  it('is refused with the stop when stopped, and sends nothing', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, stops: () => 'latched' });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'latched' });
    expect(t.events).not.toContain('move');
  });
  it('is refused journal-blocked when the journal is blocked', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, blocked: true });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'journal-blocked' });
    expect(t.events).not.toContain('move');
  });
  it('a stop that appears while queued withdraws it (refused, given back)', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, stops: (n) => (n >= 3 ? 'production-off' : undefined) });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'production-off' });
    expect(t.entries[0]!.state).toBe('refused');
  });
  it('passes the plan\'s refusal on; an unknown outcome is followed and reported', async () => {
    const a = setup({ cash: { 2: [ok(0)] }, plan: { ok: false, reason: 'funding-paused' } });
    expect(await a.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'funding-paused' });
    const b = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'unknown' }] });
    expect(await b.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(b.followed).toEqual(['id-1']);
  });
  it('sends nothing when the journal cannot be written', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, appendFails: true });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(t.events).not.toContain('move');
  });
});

describe("topUp: a move's cash may not show yet", () => {
  it('reads nothing at all while a move to the shard is unresolved', async () => {
    const seed: MoveEntry = { clientTransferId: 'p1', from: 0, to: 2, amountMicro: 1_000_000, localDate: DATE, requestedAtMs: 1, why: 'floor', state: 'accepted' };
    const t = setup({ cash: { 2: [ok(0)] }, seed: [seed] });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'none' });
    expect(t.events).not.toContain('read:2');
  });
  it('sends nothing when a move to the shard appears while its read is in flight', async () => {
    const t = setup({
      cash: { 2: [ok(0)] },
      onRead: (_s, _n, ctl) => {
        ctl.entries.push({ clientTransferId: 'late', from: 0, to: 2, amountMicro: 9_000_000, localDate: DATE, requestedAtMs: 1, why: 'order', state: 'intended' });
      },
    });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'none' });
    expect(t.events).not.toContain('plan');
    expect(t.events).not.toContain('move');
  });
  it('sends nothing when a move to the shard completes while its read is in flight', async () => {
    const t = setup({
      cash: { 2: [ok(0)] },
      onRead: (_s, _n, ctl) => {
        // completes after the read began; the clock then runs past SETTLE_MS, so only "after the read began" holds it off
        ctl.entries.push(completeTo(2, NOW + 1_000));
        ctl.advanceNow(20_000);
      },
    });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'none' });
    expect(t.events).not.toContain('move');
  });
  it('holds the shard off for a move completed 5 s ago, and tops up once SETTLE_MS has passed', async () => {
    const recent = setup({ cash: { 2: [ok(0)] }, seed: [completeTo(2, NOW - 5_000)] });
    expect(await recent.mover.topUp(2)).toEqual({ kind: 'none' });
    expect(recent.events).not.toContain('move');
    const old = setup({ cash: { 2: [ok(0)] }, seed: [completeTo(2, NOW - SETTLE_MS - 1)] });
    expect(await old.mover.topUp(2)).toEqual({ kind: 'sent' });
  });
  it('is not held off by a move completed to another shard', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, seed: [completeTo(3, NOW - 1_000)] });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'sent' });
  });
  it('rejects into funding-unreadable when the journal cannot say when a move completed', async () => {
    const t = setup({ cash: { 2: [ok(0)] } });
    t.deps.store.lastCompleteTo = async () => {
      throw new Error('journal');
    };
    expect(await (await import('./mover')).createMover(t.deps).topUp(2)).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(t.events).not.toContain('move');
  });
  it('reads at background priority; the order path reads without it', async () => {
    const t = setup({ cash: { 2: [ok(8_000_000)] } });
    await t.mover.topUp(2);
    expect(t.readOpts).toEqual([{ shard: 2, fresh: true, background: true }]);
    const u = setup({ cash: { 2: [ok(0), ok(5_000_000)] } });
    await u.mover.forOrder(order());
    expect(u.readOpts.every((r) => r.background === undefined)).toBe(true);
  });
});

describe('forOrder: a move completed a moment ago', () => {
  it('joins it: waits for the cash to show, no plan and no new move', async () => {
    const t = setup({ cash: { 2: [ok(1_000_000), ok(1_000_000), ok(5_000_000)] }, seed: [completeTo(2, NOW - 5_000)] });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'moved' });
    expect(t.planAsked).toEqual([]);
    expect(t.events).not.toContain('move');
    expect(t.events.filter((e) => e === 'read:2')).toHaveLength(3);
  });
  it('is funding-short, never a second move, when the cash does not show by the deadline', async () => {
    const t = setup({ cash: { 2: [ok(1_000_000)] }, seed: [completeTo(2, NOW - 5_000)] });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'refused', reason: 'funding-short' });
    expect(t.events).not.toContain('move');
  });
  it('plans a move when the last completed one is older than SETTLE_MS', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(5_000_000)] }, seed: [completeTo(2, NOW - SETTLE_MS - 1)] });
    expect(await t.mover.forOrder(order(2, 5_000_000))).toEqual({ kind: 'moved' });
    expect(t.planAsked).toEqual([{ to: 2, shortfallMicro: 5_000_000 }]);
  });
});

describe('moves are checked again before they are journaled', () => {
  const planOf = (moves: Array<{ from: number; to: number; amountMicro: number }>): PlanResult => ({ ok: true, localDate: DATE, moves });
  it.each([
    ['from shard 1', { from: 1, to: 2, amountMicro: 1_000_000 }],
    ['to shard 1', { from: 0, to: 1, amountMicro: 1_000_000 }],
    ['to the same shard', { from: 2, to: 2, amountMicro: 1_000_000 }],
    ['over the cap by a centicent', { from: 0, to: 2, amountMicro: 25_000_100 }],
    ['not a whole centicent', { from: 0, to: 2, amountMicro: 1_000_050 }],
    ['not positive', { from: 0, to: 2, amountMicro: 0 }],
  ])('refuses funding-unreadable and writes and sends nothing: %s', async (_name, move) => {
    const a = setup({ cash: { 2: [ok(0)] }, plan: planOf([move]) });
    expect(await a.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(a.events).not.toContain('append');
    expect(a.events).not.toContain('move');
    const b = setup({ cash: { 2: [ok(0)] }, plan: planOf([move]) });
    expect(await b.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(b.events).not.toContain('append');
  });
  it('lets the cap itself through', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(30_000_000)] }, plan: planOf([{ from: 0, to: 2, amountMicro: 25_000_000 }]) });
    expect(await t.mover.forOrder(order(2, 30_000_000))).toEqual({ kind: 'moved' });
    expect(t.sent.map((s) => s.amountCenticents)).toEqual([250_000]);
  });
  it('stops the rest when a later move of the plan is not allowed, keeping the first followed', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, plan: planOf([{ from: 0, to: 2, amountMicro: 1_000_000 }, { from: 1, to: 2, amountMicro: 1_000_000 }]) });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(t.sent).toHaveLength(1);
    expect(t.followed).toEqual(['id-1']);
  });
});

describe('the order\'s deadline is checked again before sending', () => {
  it('refuses funding-timeout, with nothing written or sent, when the plan took it past the deadline', async () => {
    const t = setup({
      cash: { 2: [ok(0)] },
      plan: () => {
        t.advance(ORDER_WAIT_MS + 1);
        return { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 5_000_000 }] };
      },
    });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-timeout' });
    expect(t.events).not.toContain('append');
    expect(t.events).not.toContain('move');
  });
  it('withdraws a queued order move once the deadline has passed: refused, given back, funding-timeout', async () => {
    let advance: (ms: number) => void = () => undefined;
    const t = setup({ cash: { 2: [ok(0)] }, onAppend: () => advance(ORDER_WAIT_MS + 1) });
    advance = t.advance;
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-timeout' });
    expect(t.entries[0]).toMatchObject({ state: 'refused', code: 'withdrawn' });
    expect(t.sent).toEqual([]);
    expect(t.followed).toEqual([]);
  });
  it('does not withdraw the floor\'s move for a deadline (it has none)', async () => {
    let advance: (ms: number) => void = () => undefined;
    const t = setup({ cash: { 2: [ok(0)] }, onAppend: () => advance(ORDER_WAIT_MS + 1) });
    advance = t.advance;
    expect(await t.mover.topUp(2)).toEqual({ kind: 'sent' });
    expect(t.sent).toHaveLength(1);
  });
  it('checks before every move of the plan: the second is not written once the deadline has passed', async () => {
    let advance: (ms: number) => void = () => undefined;
    let appends = 0;
    const t = setup({
      cash: { 2: [ok(0)] },
      plan: { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 1_000_000 }, { from: 3, to: 2, amountMicro: 1_000_000 }] },
      onAppend: () => {
        appends += 1;
        if (appends === 1) advance(ORDER_WAIT_MS + 1);
      },
    });
    advance = t.advance;
    // the first move's mayStillSend is true only before the deadline; it was queued past it, so it is withdrawn and the second never written
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-timeout' });
    expect(appends).toBe(1);
  });
});

describe('journal write failures and other odd answers', () => {
  it('a journal that cannot say whether the day is blocked is a stop: journal-blocked', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, blockedThrows: true });
    expect(await t.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'journal-blocked' });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.events).not.toContain('append');
    expect(t.events).not.toContain('move');
  });
  it('an accepted move whose journal update fails is followed and refuses funding-unknown', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, updateFails: ['accepted'] });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(t.entries[0]!.state).toBe('intended'); // still counted
    expect(t.followed).toEqual(['id-1']);
    expect(t.events.filter((e) => e === 'move')).toHaveLength(1);
  });
  it('a refused move whose journal update fails stays intended, is followed, and refuses funding-refused', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'refused', status: 400, code: 'insufficient_balance' }], updateFails: ['refused'] });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-refused' });
    expect(t.entries[0]!.state).toBe('intended');
    expect(t.followed).toEqual(['id-1']);
  });
  it('an unknown outcome whose journal update fails is still followed', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'unknown' }], updateFails: ['unknown'] });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(t.followed).toEqual(['id-1']);
  });
  it('an amount that is not a whole centicent (toCenticents throws) sends nothing: funding-unreadable', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, plan: { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 150 }] } });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    expect(t.events).not.toContain('append');
  });
  it('a client that answers status 0 no-money-key is a no-money-key stop: funding-off for an order, the stop for the floor', async () => {
    const a = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'refused', status: 0, code: 'no-money-key' }] });
    expect(await a.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(a.entries[0]).toMatchObject({ state: 'refused', code: 'no-money-key' });
    const b = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'refused', status: 0, code: 'no-money-key' }] });
    expect(await b.mover.topUp(2)).toEqual({ kind: 'refused', reason: 'no-money-key' });
  });
  it('a stop on the second move, after the first was accepted, leaves the first accepted and followed and writes no second', async () => {
    // asks: 1 decision, 2 before append 1, 3 mayStillSend 1, 4 before append 2
    const t = setup({
      cash: { 2: [ok(0)] },
      plan: { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 1_000_000 }, { from: 3, to: 2, amountMicro: 1_000_000 }] },
      stops: (n) => (n >= 4 ? 'latched' : undefined),
    });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.entries.map((e) => e.state)).toEqual(['accepted']);
    expect(t.followed).toEqual(['id-1']);
  });
  it('a withdrawal of the second move (the stop came while it was queued) refuses it and keeps the first followed', async () => {
    // ask 5 is the second move's mayStillSend
    const t = setup({
      cash: { 2: [ok(0)] },
      plan: { ok: true, localDate: DATE, moves: [{ from: 0, to: 2, amountMicro: 1_000_000 }, { from: 3, to: 2, amountMicro: 1_000_000 }] },
      stops: (n) => (n >= 5 ? 'locked' : undefined),
    });
    expect(await t.mover.forOrder(order())).toEqual({ kind: 'refused', reason: 'funding-off' });
    expect(t.entries.map((e) => [e.state, e.code])).toEqual([['accepted', undefined], ['refused', 'withdrawn']]);
    expect(t.followed).toEqual(['id-1']);
    expect(t.sent).toHaveLength(1);
  });
  it('a floor top-up and an order at once make one move between them, in either order', async () => {
    const a = setup({ cash: { 2: [ok(0), ok(0), ok(0), ok(20_000_000)] } });
    const [f, o] = await Promise.all([a.mover.topUp(2), a.mover.forOrder(order(2, 5_000_000))]);
    expect(f).toEqual({ kind: 'sent' });
    expect(o).toEqual({ kind: 'moved' });
    expect(a.events.filter((e) => e === 'move')).toHaveLength(1);
    const b = setup({ cash: { 2: [ok(0), ok(0), ok(0), ok(20_000_000)] } });
    const [o2, f2] = await Promise.all([b.mover.forOrder(order(2, 5_000_000)), b.mover.topUp(2)]);
    expect(o2).toEqual({ kind: 'moved' });
    expect(f2).toEqual({ kind: 'none' });
    expect(b.events.filter((e) => e === 'move')).toHaveLength(1);
  });
});

describe('the shards\' views are dropped after a send', () => {
  it('invalidates both shards after an accepted move', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(5_000_000)] } });
    await t.mover.forOrder(order());
    expect(t.invalidated).toEqual([0, 2]);
  });
  it('invalidates both shards after an unknown outcome', async () => {
    const t = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'unknown' }] });
    await t.mover.forOrder(order());
    expect(t.invalidated).toEqual([0, 2]);
  });
  it('does not invalidate for a refused or withdrawn move (nothing left the source)', async () => {
    const a = setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'refused', status: 400, code: 'insufficient_balance' }] });
    await a.mover.forOrder(order());
    const b = setup({ cash: { 2: [ok(0)] }, stops: (n) => (n >= 3 ? 'locked' : undefined) });
    await b.mover.forOrder(order());
    expect(a.invalidated).toEqual([]);
    expect(b.invalidated).toEqual([]);
  });
  it('a view that cannot be dropped does not change the answer', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(5_000_000)] } });
    t.deps.cash.invalidate = () => {
      throw new Error('x');
    };
    expect(await (await import('./mover')).createMover(t.deps).forOrder(order())).toEqual({ kind: 'moved' });
  });
});

describe('promised and unknownTo', () => {
  const e = (state: MoveEntry['state'], to: number, amountMicro: number, id: string): MoveEntry => ({
    clientTransferId: id, from: 0, to, amountMicro, localDate: DATE, requestedAtMs: 1, why: 'order', state,
  });
  it('sums intended and accepted moves to the shard only', async () => {
    const t = setup({ seed: [e('intended', 2, 1_000_000, 'a'), e('accepted', 2, 2_000_000, 'b'), e('unknown', 2, 4_000_000, 'c'), e('complete', 2, 8_000_000, 'd'), e('accepted', 3, 16_000_000, 'f')] });
    expect(await t.mover.promised(2)).toBe(3_000_000);
    expect(await t.mover.promised(3)).toBe(16_000_000);
    expect(await t.mover.unknownTo(2)).toBe(true);
    expect(await t.mover.unknownTo(3)).toBe(false);
  });
});

describe('two asks at once', () => {
  it('the second joins the first\'s move instead of planning the same cash again', async () => {
    const t = setup({ cash: { 2: [ok(0), ok(0), ok(5_000_000)] } });
    const [a, b] = await Promise.all([t.mover.forOrder(order(2, 5_000_000)), t.mover.forOrder(order(2, 5_000_000))]);
    expect(a.kind).toBe('moved');
    expect(b.kind).toBe('moved');
    expect(t.events.filter((x) => x === 'move')).toHaveLength(1);
  });
});

describe('logging', () => {
  it('logs fixed phrases only: no digits, IDs or amounts', async () => {
    const runs = [
      setup({ cash: { 2: [ok(1_234_567), ok(5_000_000)] } }),
      setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'refused', status: 400, code: 'insufficient_balance' }] }),
      setup({ cash: { 2: [ok(0)] }, moves: [{ kind: 'unknown' }] }),
      setup({ cash: { 2: [ok(0)] }, appendFails: true }),
      setup({ cash: { 2: [ok(0)] }, settled: () => 'timeout' }),
      setup({ cash: { 2: [ok(0)] }, stops: (n) => (n >= 3 ? 'locked' : undefined) }),
    ];
    for (const t of runs) await t.mover.forOrder(order(2, 7_777_777));
    const all = runs.flatMap((t) => t.logs);
    expect(all.length).toBeGreaterThan(5);
    for (const line of all) {
      expect(line.startsWith('funding: ')).toBe(true);
      expect(line).not.toMatch(/\d/);
      expect(line).not.toMatch(/id-/);
    }
  });
});
