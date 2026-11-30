import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExchangeStatus } from '../kalshi/client';
import type { FloorDeps } from './floor';
import type { MoverDeps } from './mover';
import type { MoveWatchDeps } from './watch';
import type { CashRead } from './shard-cash';
import type { MoveEntry } from './funding-store';
import {
  CHANGE_DEBOUNCE_MS,
  createFunding,
  FLAG_RETRY_MS,
  LOG_CASH_READABLE,
  LOG_CASH_UNREADABLE,
  LOG_MISMATCH_BLOCK_FAILED,
  LOG_MISMATCH_BLOCKED,
  LOG_RESTART_CHECK_FAILED,
  LOG_START_FAILED,
  type FundingDeps,
} from './funding';
import { DAY_MAX_MICRO, FLOOR_MICRO, ORDER_WAIT_MS } from './limits';

// The parts are faked: what is tested here is how funding assembles and drives them.
const h = vi.hoisted(() => {
  const state = {
    moverDeps: undefined as unknown,
    floorDeps: undefined as unknown,
    watchDeps: undefined as unknown,
    planDeps: undefined as unknown,
    onEnded: undefined as ((e: unknown) => void) | undefined,
    floorState: 'waiting' as 'waiting' | 'stopped' | 'kept' | 'under',
    following: 0,
    stuck: false,
    resolveOnStart: (() => Promise.resolve()) as () => Promise<void>,
    forOrder: (async () => ({ kind: 'moved' })) as (q: unknown) => Promise<unknown>,
    calls: [] as string[],
    startThrows: false,
    kickThrows: false,
    planCalls: [] as unknown[],
  };
  return state;
});
vi.mock('./watch', () => ({
  createMoveWatch: (d: unknown) => {
    h.watchDeps = d;
    return {
      follow: (id: string) => void h.calls.push(`follow:${id}`),
      settled: async () => 'complete',
      resolveOnStart: () => h.resolveOnStart(),
      onEnded: (fn: (e: unknown) => void) => void (h.onEnded = fn),
      following: () => h.following,
      stuck: () => h.stuck,
      stop: () => void h.calls.push('watch.stop'),
    };
  },
}));
vi.mock('./mover', () => ({
  createMover: (d: unknown) => {
    h.moverDeps = d;
    return { forOrder: (q: unknown) => h.forOrder(q), topUp: async () => ({ kind: 'none' }), promised: async () => 0, unknownTo: async () => false };
  },
}));
vi.mock('./floor', () => ({
  createFloor: (d: unknown) => {
    h.floorDeps = d;
    return {
      start: () => {
        h.calls.push('floor.start');
        if (h.startThrows) throw new Error('boom');
      },
      onFill: () => void h.calls.push('floor.onFill'),
      onMoveEnded: () => void h.calls.push('floor.onMoveEnded'),
      onMoveFailed: () => void h.calls.push('floor.onMoveFailed'),
      kick: () => {
        h.calls.push('floor.kick');
        if (h.kickThrows) throw new Error('boom');
      },
      stop: () => void h.calls.push('floor.stop'),
      state: () => h.floorState,
    };
  },
}));
vi.mock('./plan', () => ({
  planMoves: async (d: unknown, q: unknown) => {
    h.planDeps = d;
    h.planCalls.push(q);
    return { ok: false, reason: 'funding-limit' };
  },
}));

const flush = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const ok = (availableMicro: number): CashRead => ({ kind: 'ok', cashMicro: availableMicro, holdsMicro: 0, availableMicro, readAtMs: 0 });
const mover = (): MoverDeps => h.moverDeps as MoverDeps;
const floorDeps = (): FloorDeps => h.floorDeps as FloorDeps;

const flagStatus = (top: boolean | undefined, shards: Array<[number, boolean | undefined]>): ExchangeStatus => ({
  exchangeActive: true,
  tradingActive: true,
  ...(top === undefined ? {} : { transfersActive: top }),
  shards: shards.map(([index, t]) => ({ index, exchangeActive: true, tradingActive: true, ...(t === undefined ? {} : { transfersActive: t }) })),
});
const ALL_ON = flagStatus(true, [[0, true], [1, true], [2, true], [3, true]]);

function setup(o: { floors?: Record<number, number>; lifted?: () => boolean } = {}) {
  let now = 1_000_000;
  let mono = 5_000;
  let nextTimer = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const logs: string[] = [];
  const invalidated: Array<number | undefined> = [];
  const sleeps: number[] = [];
  const cashAsked: Array<{ shard: number; opts: unknown }> = [];
  const blocked: string[] = [];
  const s = {
    canMove: true as boolean | 'throw',
    account: 0 as number | undefined | 'throw',
    latched: false as boolean | 'throw' | undefined,
    locked: false as boolean | 'throw' | undefined,
    startUpSettled: true as unknown,
    groupTripped: false as boolean | 'throw' | undefined,
    production: true as boolean | 'throw' | undefined,
    shuttingDown: false as boolean | 'throw',
    status: [ALL_ON] as Array<ExchangeStatus | Error>,
    statusCalls: 0,
    cash: {} as Record<number, CashRead | Error>,
    killed: false,
    clientStops: 0,
    notice: undefined as 'restored-from-backup' | 'started-empty' | undefined | Error,
    moved: 0 as number | Error,
    blockFails: false,
    /** When set, a cash read waits for it before it answers. */
    cashGate: undefined as Promise<void> | undefined,
  };
  const pick = <T>(v: T | 'throw'): T => {
    if (v === 'throw') throw new Error('boom');
    return v;
  };
  const deps: FundingDeps = {
    client: { move: async () => ({ kind: 'refused', status: 0, code: 'x' }), status: async () => ({ kind: 'failed-read', code: 'x' }), findByClientId: async () => ({ kind: 'failed-read', code: 'x' }), stop: () => void s.clientStops++ } as unknown as FundingDeps['client'],
    store: {
      todayMovedMicro: async () => {
        if (s.moved instanceof Error) throw s.moved;
        return s.moved;
      },
      dateFor: async () => '2026-11-23',
      blockDate: async (d: string) => {
        if (s.blockFails) throw new Error('disk');
        blocked.push(d);
      },
      restoreNotice: async () => {
        if (s.notice instanceof Error) throw s.notice;
        return s.notice;
      },
    } as unknown as FundingDeps['store'],
    cash: {
      available: async (shard: number, opts?: unknown) => {
        cashAsked.push({ shard, opts });
        if (s.cashGate !== undefined) await s.cashGate;
        const r = s.cash[shard] ?? { kind: 'unreadable' };
        if (r instanceof Error) throw r;
        return r;
      },
      invalidate: (shard?: number) => void invalidated.push(shard),
    },
    limits: { floorMicro: o.floors ?? { ...FLOOR_MICRO }, orderWaitMs: ORDER_WAIT_MS },
    ...(o.lifted ? { capsLifted: o.lifted } : {}),
    canMove: () => pick(s.canMove),
    account: () => pick(s.account),
    latched: () => pick(s.latched) as boolean,
    locked: () => pick(s.locked) as boolean,
    startUpSettled: () => pick(s.startUpSettled) as boolean,
    groupTripped: () => pick(s.groupTripped) as boolean,
    productionOn: () => pick(s.production) as boolean,
    shuttingDown: () => pick(s.shuttingDown),
    exchangeStatus: async () => {
      const r = s.status[Math.min(s.statusCalls, s.status.length - 1)]!;
      s.statusCalls++;
      if (r instanceof Error) throw r;
      return r;
    },
    now: () => now,
    monoNow: () => mono,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (t) => void timers.delete(t as number),
    sleep: async (ms) => void sleeps.push(ms),
    newId: () => 'id',
    log: (line) => void logs.push(line),
  };
  const advance = (ms: number): void => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = target;
  };
  const funding = createFunding(deps);
  return { funding, s, logs, invalidated, sleeps, cashAsked, blocked, timers, advance, tick: (ms: number) => void (mono += ms) };
}

beforeEach(() => {
  h.moverDeps = h.floorDeps = h.watchDeps = h.planDeps = h.onEnded = undefined;
  h.floorState = 'waiting';
  h.following = 0;
  h.stuck = false;
  h.resolveOnStart = () => Promise.resolve();
  h.forOrder = async () => ({ kind: 'moved' });
  h.calls.length = 0;
  h.planCalls.length = 0;
  h.kickThrows = false;
});

describe('the stops, in order', () => {
  it('names the first stop it sees, in the contract order', () => {
    const t = setup();
    expect(mover().stopped()).toBeUndefined();
    t.s.groupTripped = true;
    t.s.startUpSettled = false;
    t.s.production = false;
    t.s.locked = true;
    t.s.latched = true;
    t.s.shuttingDown = true;
    expect(mover().stopped()).toBe('shutdown');
    t.s.shuttingDown = false;
    expect(mover().stopped()).toBe('latched');
    t.s.latched = false;
    expect(mover().stopped()).toBe('locked');
    t.s.locked = false;
    expect(mover().stopped()).toBe('production-off');
    t.s.production = true;
    expect(mover().stopped()).toBe('group-tripped');
    t.s.groupTripped = false;
    expect(mover().stopped()).toBe('start-up-check');
    t.s.startUpSettled = true;
    t.s.canMove = false;
    expect(mover().stopped()).toBe('no-money-key');
    t.s.canMove = true;
    t.s.account = 2;
    expect(mover().stopped()).toBe('no-money-key');
    t.s.account = undefined;
    expect(mover().stopped()).toBe('no-money-key');
    t.s.account = 0;
    expect(mover().stopped()).toBeUndefined();
    expect(floorDeps().stopped()).toBeUndefined();
  });

  it('counts anything but a plain "not set" as set: not told yet is stopped', () => {
    const t = setup();
    t.s.latched = undefined;
    expect(mover().stopped()).toBe('latched');
    t.s.latched = false;
    t.s.locked = undefined;
    expect(mover().stopped()).toBe('locked');
    t.s.locked = false;
    t.s.production = undefined;
    expect(mover().stopped()).toBe('production-off');
    t.s.production = true;
    t.s.groupTripped = undefined;
    expect(mover().stopped()).toBe('group-tripped');
  });

  it('waits for the start-up check (fluffyfiesta\'s decision 28 point 6): anything but a plain true is not settled, and settled goes on', () => {
    const t = setup();
    for (const v of [false, undefined, 'yes', 1, null]) {
      t.s.startUpSettled = v;
      expect(mover().stopped(), String(v)).toBe('start-up-check');
      expect(floorDeps().stopped(), String(v)).toBe('start-up-check');
    }
    t.s.startUpSettled = true;
    expect(mover().stopped()).toBeUndefined();
    expect(floorDeps().stopped()).toBeUndefined();
    t.s.groupTripped = true;
    expect(mover().stopped()).toBe('group-tripped');
  });

  it('names a trip already seen before the start-up wait: tripped and not settled is group-tripped (fluffyfiesta\'s decision 28 point 6)', () => {
    const t = setup();
    t.s.startUpSettled = false;
    for (const v of [true, undefined]) {
      t.s.groupTripped = v;
      expect(mover().stopped(), String(v)).toBe('group-tripped');
      expect(floorDeps().stopped(), String(v)).toBe('group-tripped');
    }
    t.s.groupTripped = false;
    expect(mover().stopped()).toBe('start-up-check');
  });

  it('counts a throw anywhere as latched (a money key that throws is no key)', () => {
    const t = setup();
    for (const k of ['shuttingDown', 'latched', 'locked', 'production', 'startUpSettled', 'groupTripped', 'account'] as const) {
      (t.s as Record<string, unknown>)[k] = 'throw';
      expect(mover().stopped(), k).toBe('latched');
      expect(floorDeps().stopped(), k).toBe('latched');
      (t.s as Record<string, unknown>)[k] = k === 'account' ? 0 : k === 'production' || k === 'startUpSettled' ? true : false;
    }
    t.s.canMove = 'throw';
    expect(mover().stopped()).toBe('no-money-key');
  });
});

describe('assess', () => {
  it('skips when there is no money key, the account is not 0, the shard is not funded, or funding has not started', async () => {
    const t = setup();
    t.s.cash = { 0: ok(1), 2: ok(1), 1: ok(1) };
    const q = { exchangeIndex: 2, account: 0, needMicro: 5 };
    expect(await t.funding.assess(q)).toEqual({ kind: 'skip' }); // before start
    t.funding.start();
    expect(await t.funding.assess({ ...q, exchangeIndex: 1 })).toEqual({ kind: 'skip' });
    expect(await t.funding.assess({ ...q, exchangeIndex: 5 })).toEqual({ kind: 'skip' });
    expect(await t.funding.assess({ ...q, account: 3 })).toEqual({ kind: 'skip' });
    t.s.canMove = false;
    expect(await t.funding.assess(q)).toEqual({ kind: 'skip' });
    t.s.canMove = 'throw';
    expect(await t.funding.assess(q)).toEqual({ kind: 'skip' });
    expect(t.cashAsked).toEqual([]);
  });

  it("answers enough, short or refused from the shard's cash view, and never forces a read", async () => {
    const t = setup();
    t.funding.start();
    t.s.cash = { 2: ok(500), 3: { kind: 'unreadable' }, 0: new Error('boom') };
    expect(await t.funding.assess({ exchangeIndex: 2, account: 0, needMicro: 500 })).toEqual({ kind: 'enough' });
    expect(await t.funding.assess({ exchangeIndex: 2, account: 0, needMicro: 501 })).toEqual({ kind: 'short' });
    expect(await t.funding.assess({ exchangeIndex: 3, account: 0, needMicro: 1 })).toEqual({ kind: 'skip' });
    expect(await t.funding.assess({ exchangeIndex: 0, account: 0, needMicro: 1 })).toEqual({ kind: 'skip' });
    expect(t.cashAsked.every((c) => c.opts === undefined)).toBe(true);
  });

  it('skips when the cash view is unreadable or throws, and logs it once per change of state', async () => {
    const t = setup();
    t.funding.start();
    await flush();
    const q = { exchangeIndex: 2, account: 0, needMicro: 1 };
    t.s.cash = { 2: { kind: 'unreadable' } };
    expect(await t.funding.assess(q)).toEqual({ kind: 'skip' });
    expect(await t.funding.assess(q)).toEqual({ kind: 'skip' });
    t.s.cash = { 2: new Error('boom') };
    expect(await t.funding.assess(q)).toEqual({ kind: 'skip' });
    expect(t.logs.filter((l) => l === LOG_CASH_UNREADABLE)).toHaveLength(1);
    t.s.cash = { 2: ok(500) };
    expect(await t.funding.assess(q)).toEqual({ kind: 'enough' });
    expect(t.logs).toContain(LOG_CASH_READABLE);
    t.s.cash = { 2: { kind: 'unreadable' } };
    expect(await t.funding.assess(q)).toEqual({ kind: 'skip' });
    expect(t.logs.filter((l) => l === LOG_CASH_UNREADABLE)).toHaveLength(2);
    expect(t.logs.every((l) => l.startsWith('funding: '))).toBe(true);
  });

  it('kicks the floor only on a short that follows cash moved for an order on that shard (the second pass)', async () => {
    const t = setup();
    t.funding.start();
    await flush();
    h.calls.length = 0;
    t.s.cash = { 2: ok(10) };
    expect(await t.funding.assess({ exchangeIndex: 2, account: 0, needMicro: 100 })).toEqual({ kind: 'short' });
    expect(h.calls).not.toContain('floor.kick');
    await t.funding.moveFor({ exchangeIndex: 2, account: 0, needMicro: 100, startedMono: 0 });
    expect(await t.funding.assess({ exchangeIndex: 2, account: 0, needMicro: 100 })).toEqual({ kind: 'short' });
    expect(h.calls).toContain('floor.kick');
  });
});

describe('after stop, funding logs nothing more', () => {
  it("a cash read that fails once the shutdown stopped funding says nothing, and one before it does", async () => {
    const t = setup();
    t.funding.start();
    await flush();
    let release!: () => void;
    t.s.cashGate = new Promise<void>((r) => (release = r));
    t.s.cash = { 2: { kind: 'unreadable' } };
    const q = { exchangeIndex: 2, account: 0, needMicro: 1 };
    const before = t.funding.assess(q);
    t.funding.stop();
    release();
    expect(await before).toEqual({ kind: 'skip' });
    t.s.cash = { 2: new Error('cut off by the shutdown') };
    await t.funding.assess(q);
    expect(t.logs).toEqual([]);
    // the floor's own state lines go no more either
    floorDeps().log('funding: the floor is kept');
    expect(t.logs).toEqual([]);
  });

  it('a cash read that fails with funding running still says so (the guard is the stop, not the line)', async () => {
    const t = setup();
    t.funding.start();
    await flush();
    t.s.cash = { 2: { kind: 'unreadable' } };
    await t.funding.assess({ exchangeIndex: 2, account: 0, needMicro: 1 });
    expect(t.logs).toEqual([LOG_CASH_UNREADABLE]);
  });
});

describe('moveFor', () => {
  it("passes the order to the mover and counts it as waiting until it ends, even when the mover rejects", async () => {
    const t = setup();
    t.funding.start();
    const asked: unknown[] = [];
    let release!: (v: unknown) => void;
    h.forOrder = (q) => {
      asked.push(q);
      return new Promise((r) => (release = r));
    };
    const p = t.funding.moveFor({ exchangeIndex: 3, account: 0, needMicro: 42, startedMono: 77 });
    await flush();
    expect(asked).toEqual([{ shard: 3, needMicro: 42, startedMono: 77 }]);
    expect(t.funding.status().orderWaiting).toBe(true);
    release({ kind: 'refused', reason: 'funding-timeout' });
    expect(await p).toEqual({ kind: 'refused', reason: 'funding-timeout' });
    expect(t.funding.status().orderWaiting).toBe(false);

    h.forOrder = async () => {
      throw new Error('it must not');
    };
    expect(await t.funding.moveFor({ exchangeIndex: 3, account: 0, needMicro: 1, startedMono: 1 })).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(t.funding.status().orderWaiting).toBe(false);
    h.forOrder = () => {
      throw new Error('sync');
    };
    expect(await t.funding.moveFor({ exchangeIndex: 3, account: 0, needMicro: 1, startedMono: 1 })).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(t.funding.status().orderWaiting).toBe(false);
  });

  it('keeps waiting true while any of two orders waits', async () => {
    const t = setup();
    t.funding.start();
    const rel: Array<(v: unknown) => void> = [];
    h.forOrder = () => new Promise((r) => void rel.push(r));
    const a = t.funding.moveFor({ exchangeIndex: 2, account: 0, needMicro: 1, startedMono: 1 });
    const b = t.funding.moveFor({ exchangeIndex: 3, account: 0, needMicro: 1, startedMono: 1 });
    await flush();
    rel[0]!({ kind: 'moved' });
    await a;
    expect(t.funding.status().orderWaiting).toBe(true);
    rel[1]!({ kind: 'moved' });
    await b;
    expect(t.funding.status().orderWaiting).toBe(false);
  });
});

describe("Kalshi's transfer flags", () => {
  const ask = async (t: ReturnType<typeof setup>, from = 0, to = 2): Promise<boolean> => {
    void t;
    if (h.planDeps === undefined) await mover().plan({ to: 2, shortfallMicro: 1 }); // the flags go to the plan only (the mover no longer asks)
    return (h.planDeps as { transfersActive(a: number, b: number): Promise<boolean> }).transfersActive(from, to);
  };

  it('is true only when the top level and both entries are exactly true, and reads fresh each time', async () => {
    const t = setup();
    expect(await ask(t)).toBe(true);
    expect(await ask(t, 3, 2)).toBe(true);
    expect(t.s.statusCalls).toBe(2);
  });

  it('is false for a top-level false or absent flag, with no second look', async () => {
    const t = setup();
    t.s.status = [flagStatus(false, [[0, true], [2, true]])];
    expect(await ask(t)).toBe(false);
    t.s.status = [flagStatus(undefined, [[0, true], [2, true]])];
    expect(await ask(t)).toBe(false);
    expect(t.sleeps).toEqual([]);
  });

  it('is false for shard 0 false, with no second look, and for an absent flag or entry', async () => {
    const t = setup();
    t.s.status = [flagStatus(true, [[0, false], [2, true]])];
    expect(await ask(t)).toBe(false);
    t.s.status = [flagStatus(true, [[0, true], [2, undefined]])];
    expect(await ask(t)).toBe(false);
    t.s.status = [flagStatus(true, [[0, true]])];
    expect(await ask(t)).toBe(false);
    expect(t.sleeps).toEqual([]);
  });

  it('reads a false for a shard other than 0 once more after 1 s, and goes by the second read', async () => {
    const t = setup();
    t.s.status = [flagStatus(true, [[0, true], [2, false]]), ALL_ON];
    expect(await ask(t)).toBe(true);
    expect(t.sleeps).toEqual([FLAG_RETRY_MS]);
    expect(t.s.statusCalls).toBe(2);

    t.s.statusCalls = 0;
    t.sleeps.length = 0;
    t.s.status = [flagStatus(true, [[0, true], [3, false]]), flagStatus(true, [[0, true], [3, false]]), ALL_ON];
    expect(await ask(t, 0, 3)).toBe(false);
    expect(t.s.statusCalls).toBe(2); // once more only, never a third look
  });

  it('is false when the second read is unreadable or turns bad', async () => {
    const t = setup();
    t.s.status = [flagStatus(true, [[0, true], [2, false]]), new Error('down')];
    expect(await ask(t)).toBe(false);
    t.s.statusCalls = 0;
    t.s.status = [flagStatus(true, [[0, true], [2, false]]), flagStatus(false, [[0, true], [2, true]])];
    expect(await ask(t)).toBe(false);
  });

  it('is false for an index listed twice, even when both say true', async () => {
    const t = setup();
    t.s.status = [flagStatus(true, [[0, true], [2, true], [2, true]])];
    expect(await ask(t)).toBe(false);
    t.s.status = [flagStatus(true, [[0, true], [0, true], [2, true]])];
    expect(await ask(t)).toBe(false);
  });

  it('is false when the status is unreadable', async () => {
    const t = setup();
    t.s.status = [new Error('down')];
    expect(await ask(t)).toBe(false);
  });

  it('is what the plan is given, and the mover is not given it', async () => {
    const t = setup();
    await (mover() as MoverDeps).plan({ to: 2, shortfallMicro: 5, background: true });
    expect(h.planCalls).toEqual([{ to: 2, shortfallMicro: 5, background: true }]); // the whole question passes through
    const pd = h.planDeps as { transfersActive(a: number, b: number): Promise<boolean> };
    expect(await pd.transfersActive(0, 2)).toBe(true);
    expect('transfersActive' in (mover() as object)).toBe(false);
  });
});

describe('the floor is ready only when it has all four', () => {
  it('needs the money key, account 0, the production setting told (either way), and one status read', async () => {
    const t = setup();
    t.funding.start();
    expect(floorDeps().ready()).toBe(false); // the status read hasn't come back yet
    await flush();
    expect(floorDeps().ready()).toBe(true);
    t.s.production = false;
    expect(floorDeps().ready()).toBe(true); // told, even though off: the floor then shows 'stopped'
    t.s.production = undefined;
    expect(floorDeps().ready()).toBe(false);
    t.s.production = 'throw';
    expect(floorDeps().ready()).toBe(false);
    t.s.production = true;
    t.s.canMove = false;
    expect(floorDeps().ready()).toBe(false);
    t.s.canMove = true;
    t.s.account = 2;
    expect(floorDeps().ready()).toBe(false);
    t.s.account = undefined;
    expect(floorDeps().ready()).toBe(false);
    t.s.account = 0;
    expect(floorDeps().ready()).toBe(true);
  });

  it("is not ready while Kalshi's status can't be read, and asks again at each poll", async () => {
    const t = setup();
    t.s.status = [new Error('down'), new Error('down'), ALL_ON];
    t.funding.start();
    await flush();
    expect(floorDeps().ready()).toBe(false);
    await flush();
    expect(floorDeps().ready()).toBe(false);
    await flush();
    expect(floorDeps().ready()).toBe(true);
    expect(t.s.statusCalls).toBe(3);
  });

  it('never reads the status for a core with no money key', async () => {
    const t = setup();
    t.s.canMove = false;
    t.funding.start();
    await flush();
    expect(floorDeps().ready()).toBe(false);
    expect(t.s.statusCalls).toBe(0); // no read at all without the money key: not at start, not from the floor's poll
    expect(floorDeps().ready()).toBe(false);
    expect(t.s.statusCalls).toBe(0);
  });

  it('never reads the status or any cash for an account that is not 0, nor for one not yet known', async () => {
    for (const account of [2, undefined]) {
      const t = setup();
      t.s.account = account;
      t.s.cash = { 0: ok(1), 2: ok(1), 3: ok(1) };
      t.funding.start();
      await flush();
      expect(floorDeps().ready()).toBe(false);
      t.funding.status();
      await flush();
      expect(await t.funding.assess({ exchangeIndex: 2, account: account ?? 0, needMicro: 1 })).toEqual({ kind: 'skip' });
      expect(floorDeps().ready()).toBe(false);
      expect(t.s.statusCalls).toBe(0);
      expect(t.cashAsked).toEqual([]);
    }
  });
});

describe('start', () => {
  it('never blocks: the floor starts only after the restart resolution, and still when it fails', async () => {
    const t = setup();
    let done!: () => void;
    h.resolveOnStart = () => new Promise<void>((r) => (done = r));
    t.funding.start();
    await flush();
    expect(h.calls).not.toContain('floor.start');
    done();
    await flush();
    expect(h.calls).toContain('floor.start');

    const u = setup();
    h.calls.length = 0;
    h.resolveOnStart = async () => {
      throw new Error('x');
    };
    u.funding.start();
    await flush();
    expect(h.calls).toContain('floor.start');
    expect(u.logs).toContain(LOG_RESTART_CHECK_FAILED);
  });

  it('logs a fixed phrase, and does not reject, when the floor itself throws on start', async () => {
    const t = setup();
    h.startThrows = true;
    t.funding.start();
    await flush();
    expect(t.logs).toContain(LOG_START_FAILED);
    h.startThrows = false;
  });

  it('starts once, and not after stop', async () => {
    const t = setup();
    t.funding.start();
    t.funding.start();
    await flush();
    expect(h.calls.filter((c) => c === 'floor.start')).toHaveLength(1);
    const u = setup();
    h.calls.length = 0;
    u.funding.stop();
    u.funding.start();
    await flush();
    expect(h.calls).not.toContain('floor.start');
  });
});

describe('a move ending, and a fill', () => {
  it.each(['complete', 'lost'] as const)("a move ending %s kicks the floor and drops both shards' views", (state) => {
    const t = setup();
    h.onEnded!({ clientTransferId: 'a', from: 2, to: 0, state } as MoveEntry);
    expect(t.invalidated).toEqual([2, 0]);
    expect(h.calls).toContain('floor.onMoveEnded');
    expect(h.calls).not.toContain('floor.onMoveFailed');
  });

  it("a move Kalshi failed holds the floor instead of kicking it, and drops both shards' views (decision 28, the owner's 18a)", () => {
    const t = setup();
    h.onEnded!({ clientTransferId: 'a', from: 0, to: 2, state: 'failed' } as MoveEntry);
    expect(t.invalidated).toEqual([0, 2]);
    expect(h.calls).toContain('floor.onMoveFailed');
    expect(h.calls).not.toContain('floor.onMoveEnded');
  });

  it('a fill drops every view and tells the floor', () => {
    const t = setup();
    t.funding.onFill();
    expect(t.invalidated).toEqual([undefined]);
    expect(h.calls).toEqual(['floor.onFill']);
  });
});

describe('onStopsChanged', () => {
  it('asks the floor for a check now, each time, once started', async () => {
    const t = setup();
    t.funding.start();
    await flush();
    h.calls.length = 0;
    t.funding.onStopsChanged();
    t.funding.onStopsChanged();
    expect(h.calls).toEqual(['floor.kick', 'floor.kick']);
  });

  it('does nothing before start or after stop', async () => {
    const t = setup();
    t.funding.onStopsChanged();
    expect(h.calls).not.toContain('floor.kick');
    t.funding.start();
    await flush();
    t.funding.stop();
    h.calls.length = 0;
    t.funding.onStopsChanged();
    expect(h.calls).toEqual([]);
  });

  it('never throws, even when the floor does', async () => {
    const t = setup();
    t.funding.start();
    await flush();
    h.kickThrows = true;
    expect(() => t.funding.onStopsChanged()).not.toThrow();
  });
});

describe('status', () => {
  it("is 'off' without a money key or on another account, and 'waiting' before start or an account is known", () => {
    const t = setup();
    t.s.canMove = false;
    expect(t.funding.status()).toMatchObject({ state: 'off', stopReason: null });
    t.s.canMove = 'throw';
    expect(t.funding.status().state).toBe('off');
    t.s.canMove = true;
    t.s.account = 4;
    expect(t.funding.status().state).toBe('off');
    t.s.account = undefined;
    expect(t.funding.status().state).toBe('waiting');
    t.s.account = 0;
    expect(t.funding.status().state).toBe('waiting'); // not started
  });

  it("is 'waiting' until Kalshi's status was read and the production setting was told", async () => {
    const t = setup();
    t.s.production = undefined;
    t.funding.start();
    await flush();
    expect(t.funding.status().state).toBe('waiting');
    t.s.production = true;
    h.floorState = 'waiting';
    expect(t.funding.status().state).toBe('waiting');
    h.floorState = 'kept';
    expect(t.funding.status().state).toBe('kept');
  });

  it('is stopped with the reason for each of our stops, and journal-blocked when only the floor is stopped', async () => {
    const t = setup();
    t.funding.start();
    await flush();
    h.floorState = 'kept';
    t.s.locked = true;
    expect(t.funding.status()).toMatchObject({ state: 'stopped', stopReason: 'locked' });
    t.s.locked = false;
    t.s.production = false;
    expect(t.funding.status()).toMatchObject({ state: 'stopped', stopReason: 'production-off' });
    t.s.production = true;
    t.s.latched = undefined;
    expect(t.funding.status()).toMatchObject({ state: 'stopped', stopReason: 'latched' });
    t.s.latched = false;
    t.s.startUpSettled = false;
    expect(t.funding.status()).toMatchObject({ state: 'stopped', stopReason: 'start-up-check' });
    t.s.startUpSettled = true;
    t.s.groupTripped = true;
    expect(t.funding.status()).toMatchObject({ state: 'stopped', stopReason: 'group-tripped' });
    t.s.groupTripped = false;
    h.floorState = 'stopped';
    expect(t.funding.status()).toMatchObject({ state: 'stopped', stopReason: 'journal-blocked' });
  });

  it("shows 'kept' and 'under' with the shards' last ok reads, floors, the day and the in-flight facts", async () => {
    const t = setup();
    t.s.cash = { 0: ok(50_000_000), 2: ok(12_000_000), 3: { kind: 'unreadable' } };
    t.s.moved = 30_000_000;
    t.s.notice = 'restored-from-backup';
    t.funding.start();
    await flush();
    h.floorState = 'under';
    h.following = 2;
    h.stuck = true;
    t.funding.status(); // starts the non-forcing reads
    await flush();
    expect(t.funding.status()).toEqual({
      state: 'under',
      stopReason: null,
      inFlight: 2,
      stuck: true,
      orderWaiting: false,
      shards: [
        { exchangeIndex: 0, availableMicro: 50_000_000, floorMicro: 0 },
        { exchangeIndex: 2, availableMicro: 12_000_000, floorMicro: 10_000_000 },
        { exchangeIndex: 3, availableMicro: null, floorMicro: 10_000_000 },
      ],
      movedTodayMicro: 30_000_000,
      dayMaxMicro: DAY_MAX_MICRO,
      notice: 'restored-from-backup',
    });
    expect(t.cashAsked.every((c) => (c.opts as { background?: boolean }).background === true)).toBe(true);
    h.floorState = 'kept';
    expect(t.funding.status().state).toBe('kept');
  });

  it("shows a shard's figure as null once a later read fails, and has no moved-today or notice when the journal can't be read", async () => {
    const t = setup();
    t.s.cash = { 2: ok(7_000_000) };
    t.s.moved = new Error('journal');
    t.s.notice = new Error('journal');
    t.funding.start();
    await flush();
    t.funding.status();
    await flush();
    t.s.cash = { 2: { kind: 'unreadable' } };
    t.tick(20_000);
    t.funding.status();
    await flush();
    const st = t.funding.status();
    expect(st.shards.find((x) => x.exchangeIndex === 2)!.availableMicro).toBeNull();
    expect(st.movedTodayMicro).toBeNull();
    expect(st.notice).toBeNull();
  });

  it("reads a shard's cash for the line at most once in 15 s, and not at all when funding is off", async () => {
    const t = setup();
    t.funding.start();
    await flush();
    t.funding.status();
    t.funding.status();
    await flush();
    t.funding.status();
    expect(t.cashAsked.filter((c) => c.shard === 2)).toHaveLength(1);
    t.tick(16_000);
    t.funding.status();
    expect(t.cashAsked.filter((c) => c.shard === 2)).toHaveLength(2);

    const u = setup();
    u.s.canMove = false;
    u.funding.start();
    u.funding.status();
    await flush();
    expect(u.cashAsked).toEqual([]);
  });

  it("also nulls a shard's figure when the line's read rejects", async () => {
    const t = setup();
    t.s.cash = { 2: ok(7_000_000) };
    t.funding.start();
    await flush();
    t.funding.status();
    await flush();
    expect(t.funding.status().shards.find((x) => x.exchangeIndex === 2)!.availableMicro).toBe(7_000_000);
    t.s.cash = { 2: new Error('boom') };
    t.tick(20_000);
    t.funding.status();
    await flush();
    expect(t.funding.status().shards.find((x) => x.exchangeIndex === 2)!.availableMicro).toBeNull();
  });

  it('shows the floors as none while the caps are lifted, read live (Kenning\'s decision 61)', () => {
    let lifted = true;
    const t = setup({ lifted: () => lifted });
    expect(t.funding.status().shards.map((x) => x.floorMicro)).toEqual([0, 0, 0]);
    lifted = false;
    expect(t.funding.status().shards.map((x) => x.floorMicro)).toEqual([0, 10_000_000, 10_000_000]);
  });

  it('has dayMax and floors from the limits, with a lowered floor shown as lowered', () => {
    const t = setup({ floors: { 0: 0, 2: 5_000_000, 3: 0 } });
    expect(t.funding.status().shards.map((x) => x.floorMicro)).toEqual([0, 5_000_000, 0]);
  });
});

describe('onChange', () => {
  it('is called at most once per 250 ms, however many things changed, and not after unsubscribe', async () => {
    const t = setup();
    let n = 0;
    const off = t.funding.onChange(() => void n++);
    t.funding.start();
    await flush();
    n = 0;
    for (let i = 0; i < 5; i++) floorDeps().log('funding: the floor is kept');
    expect(n).toBe(0);
    t.advance(CHANGE_DEBOUNCE_MS - 1);
    expect(n).toBe(0);
    t.advance(1);
    expect(n).toBe(1);
    t.advance(1000);
    expect(n).toBe(1);
    floorDeps().log('funding: a shard is under the floor');
    t.advance(CHANGE_DEBOUNCE_MS);
    expect(n).toBe(2);
    off();
    floorDeps().log('funding: the floor is kept');
    t.advance(1000);
    expect(n).toBe(2);
  });

  it('fires on a floor state change, a move ending, an order starting and ending its wait, and a move followed', async () => {
    const t = setup();
    let n = 0;
    t.funding.onChange(() => void n++);
    t.funding.start();
    await flush();
    t.advance(1000);
    const bump = (what: () => void | Promise<unknown>): Promise<number> =>
      (async () => {
        n = 0;
        await what();
        await flush();
        t.advance(CHANGE_DEBOUNCE_MS);
        return n;
      })();
    expect(await bump(() => floorDeps().log(`funding: moves are stopped (locked)`))).toBe(1);
    expect(await bump(() => h.onEnded!({ from: 2, to: 0 }))).toBe(1);
    let release!: (v: unknown) => void;
    h.forOrder = () => new Promise((r) => (release = r));
    let p!: Promise<unknown>;
    expect(await bump(() => void (p = t.funding.moveFor({ exchangeIndex: 2, account: 0, needMicro: 1, startedMono: 1 })))).toBe(1);
    expect(await bump(() => release({ kind: 'moved' }))).toBe(1);
    await p;
    expect(await bump(() => (mover().watch as { follow(id: string): void }).follow('x'))).toBe(1);
  });

  it('survives a throwing listener', () => {
    const t = setup();
    const seen: number[] = [];
    t.funding.onChange(() => {
      throw new Error('x');
    });
    t.funding.onChange(() => void seen.push(1));
    floorDeps().log('funding: the floor is kept');
    t.advance(CHANGE_DEBOUNCE_MS);
    expect(seen).toEqual([1]);
  });
});

describe('a transfer that differs from the journal', () => {
  const mismatch = (): void => (h.watchDeps as MoveWatchDeps).onMismatch!({ clientTransferId: 'a', from: 0, to: 2 } as MoveEntry);

  it("blocks today's date in the store, once the date is read, and logs a fixed phrase", async () => {
    const t = setup();
    mismatch();
    await flush();
    expect(t.blocked).toEqual(['2026-11-23']);
    expect(t.logs).toContain(LOG_MISMATCH_BLOCKED);
  });

  it('logs a fixed phrase, and never rejects, when the block can not be written', async () => {
    const t = setup();
    t.s.blockFails = true;
    expect(mismatch()).toBeUndefined();
    await flush();
    expect(t.blocked).toEqual([]);
    expect(t.logs).toContain(LOG_MISMATCH_BLOCK_FAILED);
    expect(t.logs).not.toContain(LOG_MISMATCH_BLOCKED);
  });
});

describe('the parts are built from the deps', () => {
  it('gives the watch the client, the store and the clocks', () => {
    setup();
    const w = h.watchDeps as MoveWatchDeps;
    expect(Object.keys(w).sort()).toEqual(['clearTimer', 'client', 'log', 'monoNow', 'now', 'onMismatch', 'setTimer', 'store']);
    expect(w.now()).toBe(1_000_000);
    expect(w.monoNow()).toBe(5_000);
  });

  it('follows through to the mover: a follow reaches the real watch', () => {
    setup();
    (mover().watch as { follow(id: string): void }).follow('abc');
    expect(h.calls).toContain('follow:abc');
  });
});

describe('stop', () => {
  it('stops the floor, the watch and the client, once, and ends the change notices', async () => {
    const t = setup();
    let n = 0;
    t.funding.onChange(() => void n++);
    t.funding.start();
    await flush();
    floorDeps().log('funding: the floor is kept');
    h.calls.length = 0;
    t.funding.stop();
    t.funding.stop();
    expect(h.calls).toEqual(['floor.stop', 'watch.stop']);
    expect(t.s.clientStops).toBe(1);
    n = 0;
    t.advance(1000);
    expect(n).toBe(0);
    expect(await t.funding.assess({ exchangeIndex: 2, account: 0, needMicro: 1 })).toEqual({ kind: 'skip' });
  });

  it("answers 'shutdown' to the mover and the floor from then on, even when the core's own flag says no", async () => {
    const t = setup();
    t.funding.start();
    await flush();
    expect(mover().stopped()).toBeUndefined();
    expect(floorDeps().stopped()).toBeUndefined();
    t.funding.stop();
    expect(t.s.shuttingDown).toBe(false);
    expect(mover().stopped()).toBe('shutdown');
    expect(floorDeps().stopped()).toBe('shutdown');
  });

  it('moveFor after stop still never rejects, and the order is no longer counted as waiting once it ends', async () => {
    const t = setup();
    t.funding.start();
    await flush();
    t.funding.stop();
    h.forOrder = async () => ({ kind: 'refused', reason: 'funding-paused' });
    expect(await t.funding.moveFor({ exchangeIndex: 2, account: 0, needMicro: 1, startedMono: 1 })).toEqual({ kind: 'refused', reason: 'funding-paused' });
    h.forOrder = async () => {
      throw new Error('x');
    };
    expect(await t.funding.moveFor({ exchangeIndex: 2, account: 0, needMicro: 1, startedMono: 1 })).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    expect(t.funding.status().orderWaiting).toBe(false);
  });
});
